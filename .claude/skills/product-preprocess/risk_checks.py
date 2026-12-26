"""Deterministic compliance and pricing risk checks shared by preprocessing and review.

One rule definition lives here so `build_canonical.py` (first pass) and
`review_pipeline.py` (revalidation after a human edit) cannot drift apart.
Only deterministic checks whose inputs a reviewer can change belong here:
title text/length and SKU prices. LLM/vision findings stay in the original
qualityReport.
"""
from __future__ import annotations

import re

from preprocess import check_brand_risk

# Absolute superlatives banned by Article 9 of the PRC Advertising Law
# (《广告法》第九条：不得使用"国家级""最高级""最佳"等用语).
#
# THIS IS A MINIMAL SEED SET, NOT A COMPLIANCE WORD LIST. It covers the terms
# named in the statute plus their most common variants. Real platform review
# uses lists running to hundreds of entries that also shift over time. Treat a
# clean result here as "no obvious violation", never as "cleared for listing" —
# extend SUPERLATIVE_TERMS from your own compliance source.
SUPERLATIVE_TERMS = [
    "国家级", "最高级", "最佳", "最好", "最优", "最强", "最大", "最小",
    "最新", "最先进", "最低价", "最便宜", "最热", "最流行", "最受欢迎",
    "第一品牌", "全国第一", "世界第一", "全球第一", "销量第一", "排名第一",
    "独一无二", "绝无仅有", "史上最", "顶级", "极品", "无敌",
    "百分百", "100%正品", "永久", "绝对",
]

CONTACT_PATTERNS = [
    (re.compile(r"(?<!\d)1[3-9]\d{9}(?!\d)"), "疑似手机号"),
    (re.compile(r"(微信|weixin|wechat|vx|薇信)\s*[:：]?\s*[a-zA-Z0-9_-]{5,}", re.I), "疑似微信号"),
    (re.compile(r"(?<!\d)[1-9]\d{5,10}(?!\d)\s*(qq|QQ)"), "疑似 QQ 号"),
]

DETERMINISTIC_RISK_CODES = frozenset({
    "title_truncated",
    "title_superlative",
    "title_contact_info",
    "title_brand_ip",
    "margin_below_floor",
    "price_not_marked_up",
})


def finding(code, message, field=None, evidence=None):
    out = {"code": code, "message": message}
    if field:
        out["field"] = field
    if evidence:
        out["evidence"] = evidence
    return out


def doudian_char_len(text):
    """Doudian counts a CJK character as 2 and an ASCII character as 1."""
    return sum(2 if ord(c) > 0x7F else 1 for c in str(text or ""))


def title_truncated_risk(source_title, limits, *, truncated_to=None):
    length = doudian_char_len(source_title)
    title_max = limits.get("title_max")
    if not isinstance(title_max, int) or length <= title_max:
        return None
    if truncated_to is not None:
        message = (
            f"标题按抖店口径为 {length} 字符，超出上限 {title_max}，"
            f"已截断至 {truncated_to} 字符，建议人工改写"
        )
        evidence = f"原标题: {source_title}"
    else:
        message = f"标题按抖店口径为 {length} 字符，超出上限 {title_max}，需人工改写"
        evidence = f"长度 {length} > {title_max}"
    return finding("title_truncated", message, "/title/text", evidence)


def title_content_risks(text):
    """Superlative / contact / brand-IP findings for one title string."""
    risks = []
    if not text:
        return risks
    hits = [term for term in SUPERLATIVE_TERMS if term in text]
    if hits:
        risks.append(finding(
            "title_superlative",
            f"标题含广告法绝对化用语 {hits}，需改写后才能上架",
            "/title/text",
            "、".join(hits),
        ))
    for pattern, desc in CONTACT_PATTERNS:
        match = pattern.search(text)
        if match:
            risks.append(finding(
                "title_contact_info", f"标题含{desc}", "/title/text", match.group(0)))
    brand_hits = check_brand_risk(text)
    if brand_hits:
        risks.append(finding(
            "title_brand_ip",
            f"标题含品牌/IP 词 {brand_hits}，需确认授权",
            "/title/text",
            "、".join(brand_hits),
        ))
    return risks


def margin_below_floor_risk(skus, min_margin):
    if not isinstance(min_margin, (int, float)) or isinstance(min_margin, bool):
        return None
    thin_indexes = []
    for index, sku in enumerate(skus):
        if not isinstance(sku, dict):
            continue
        price = sku.get("price")
        source = sku.get("sourcePrice")
        if isinstance(price, (int, float)) and isinstance(source, (int, float)) and price - source < min_margin:
            thin_indexes.append(index)
    if not thin_indexes:
        return None
    return finding(
        "margin_below_floor",
        f"{len(thin_indexes)} 个 SKU 加价后毛利低于下限 {min_margin:g} 元",
        "/pricing",
        f"skus={thin_indexes}",
    )


def price_not_marked_up_risk(skus):
    dict_skus = [sku for sku in skus if isinstance(sku, dict)]
    if not dict_skus:
        return None
    if not all(
        isinstance(sku.get("price"), (int, float))
        and isinstance(sku.get("sourcePrice"), (int, float))
        and sku["price"] <= sku["sourcePrice"]
        for sku in dict_skus
    ):
        return None
    return finding(
        "price_not_marked_up",
        f"{len(dict_skus)} 个 SKU 的售价未高于来源采购价（未应用有效加价），按此上架即零毛利或亏损",
        "/pricing",
        "all_skus",
    )


def deterministic_risks(canonical, limits):
    """All current deterministic risks for an edited canonical."""
    risks = []
    title_obj = canonical.get("title") or {}
    title = (title_obj.get("text") or "").strip() if isinstance(title_obj, dict) else ""
    if title:
        truncated = title_truncated_risk(title, limits)
        if truncated:
            risks.append(truncated)
        risks.extend(title_content_risks(title))
    skus = [sku for sku in (canonical.get("skus") or []) if isinstance(sku, dict)]
    pricing_cfg = (((canonical.get("preprocessConfig") or {}).get("effective") or {}).get("pricing") or {})
    margin = margin_below_floor_risk(skus, pricing_cfg.get("minMarginYuan"))
    if margin:
        risks.append(margin)
    unpriced = price_not_marked_up_risk(skus)
    if unpriced:
        risks.append(unpriced)
    return risks


def _risk_key(item):
    return (item.get("code"), str(item.get("evidence") or ""))


def recompute_quality_risks(canonical, limits):
    """Replace deterministic findings in qualityReport; return newly introduced ones."""
    report = canonical.get("qualityReport")
    if not isinstance(report, dict):
        raise ValueError("canonical.qualityReport 必须是对象")
    old_risks = list(report.get("risks") or [])
    old_deterministic = [
        item for item in old_risks
        if isinstance(item, dict) and item.get("code") in DETERMINISTIC_RISK_CODES
    ]
    old_keys = {_risk_key(item) for item in old_deterministic}
    kept = [
        item for item in old_risks
        if not (isinstance(item, dict) and item.get("code") in DETERMINISTIC_RISK_CODES)
    ]
    current = []
    seen_current = set()
    for item in deterministic_risks(canonical, limits):
        key = _risk_key(item)
        if key in seen_current:
            continue
        seen_current.add(key)
        current.append(item)
    report["risks"] = kept + current
    canonical["qualityReport"] = report
    return [item for item in current if _risk_key(item) not in old_keys]
