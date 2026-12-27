"""raw.json (+ shop-profile.json) → canonical.json

The mapper between what a source platform gives us and what Doudian will
actually accept. It is deliberately the ONLY place that knows both shapes.

Two rules this file exists to enforce:

1. Every numeric constraint is READ FROM the canonical schema, never restated
   here. A threshold copied into code is a threshold that will silently drift
   from the contract it is supposed to enforce. If the schema can't be read, we
   exit 2 rather than fall back to a guess.

   The schema now comes from the console registry over HTTP
   (GET /api/schemas/by-name/canonical-product), not from a file beside this
   script. The registry is the source of truth; a bundled copy would be a
   second version of the contract, which is the drift this rule exists to
   prevent. `--console-url` / $CONSOLE_URL point it elsewhere.

2. Nothing is silently dropped or trimmed. When the source has 22 main images
   and Doudian takes 5, the 17 that don't make it are recorded in
   images.removed with a reason. A caller must be able to see what happened.
"""
from __future__ import annotations

import argparse
import copy
import io
import json
import os
import re
import sys
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import Request, urlopen

from preprocess import load_json, save_json
from preprocess_config import apply_regex_rules, audit_config, normalize_config, resolve_stock, select_image_urls
from execution_budget import announce_work
from runtime_env import auth_headers, console_url
# Re-exported for existing importers (validate_doudian_rules, build_doudian_product,
# tests). The single rule definition lives in risk_checks so review revalidation
# and the first preprocessing pass cannot drift.
from risk_checks import (
    doudian_char_len,
    finding,
    margin_below_floor_risk,
    price_not_marked_up_risk,
    title_content_risks,
    title_truncated_risk,
)

CONSOLE_URL = console_url()
CANONICAL_SCHEMA_NAME = "canonical-product"


# --------------------------------------------------------------------------
# Constraints, read from the schema — see rule 1 in the module docstring.
# --------------------------------------------------------------------------

def fetch_schema(name=CANONICAL_SCHEMA_NAME, base_url=None, version=None):
    """Fetch a registered schema document from the console registry.

    Omitting `version` yields whichever version is active — the registry's own
    default, so a pinned pipeline and an unpinned one disagree visibly rather
    than silently.

    Fails loudly (exit 2) rather than falling back to any bundled copy: a
    fallback would BE a second version of the contract, which is exactly the
    drift this module refuses to allow.
    """
    base = (base_url or CONSOLE_URL).rstrip("/")
    url = f"{base}/api/schemas/by-name/{quote(name)}"
    if version is not None:
        url += f"?version={version}"
    try:
        request = Request(url, headers=auth_headers({"Accept": "application/json"}))
        with urlopen(request, timeout=10) as res:
            row = json.loads(res.read().decode("utf-8"))
        # The registry stores the document verbatim as text, so it needs a
        # second parse — `row` is the registration, `row["jsonSchema"]` is the
        # contract.
        return json.loads(row["jsonSchema"])
    except (HTTPError, URLError, OSError, KeyError, ValueError) as e:
        print(f"FATAL: cannot fetch schema '{name}' from {base}: {e}", file=sys.stderr)
        print("The mapper refuses to run on guessed limits. Is the console running?", file=sys.stderr)
        raise SystemExit(2)


def load_constraints(schema):
    """Pull every threshold the mapper enforces out of the canonical schema.

    Takes an already-parsed document: where it came from (the registry, a test
    fixture) is the caller's business, which keeps this pure and directly
    testable without a running console.

    Fails loudly (exit 2) rather than defaulting: a mapper running on guessed
    limits would produce data that passes our checks and fails Doudian's, which
    is worse than not running.
    """
    try:
        props = schema["properties"]
        images = props["images"]["properties"]
        title = props["title"]["properties"]["text"]
        return {
            "title_min": title["minLength"],
            "title_max": title["maxLength"],
            "main_max": images["main"]["maxItems"],
            "detail_max": images["detail"]["maxItems"],
            "total_max": props["images"]["x-doudian-total-max"],
            "video_max_duration_seconds": props["images"]["x-doudian-video-max-duration-seconds"],
            "no_brand_id": props["brand"]["properties"]["doudianBrandId"]["default"],
        }
    except (KeyError, TypeError) as e:
        print(f"FATAL: the canonical schema is missing a constraint the mapper needs: {e}", file=sys.stderr)
        print("The mapper refuses to run on guessed limits.", file=sys.stderr)
        raise SystemExit(2)


# --------------------------------------------------------------------------
# Findings
# --------------------------------------------------------------------------

# --------------------------------------------------------------------------
# 文案统一清洗
# --------------------------------------------------------------------------

# 所有对外文案(标题/规格名/规格值)走同一条清洗链。加规则只动这张表,不要在各处
# 散落 .replace() —— 散落的清洗会出现「标题去了空格、规格值没去」这种半边现象,
# 而规格值两侧(specs 与 skus.specs)一旦不一致,SKU 数就对不上笛卡尔积。
#
# 每条规则写清楚【为什么】,否则后人只能看到一个正则,不敢删也不敢改。
_TEXT_RULES: list[tuple[re.Pattern, str, str]] = [
    (
        re.compile(r"\s+"),
        "",
        "空格(含连续空格、制表符、换行、全角空格 U+3000)。1688 卖家手填规格值时"
        "经常多敲空格 —— 实测面膜那件商品十个规格值里有一个是"
        "「2号 肌源植萃舒缓面膜500g…」,其余九个没有空格,纯属手滑。"
        "空格还会让字面匹配失效:抖店那侧按值名逐字匹配规格图,多一个空格就对不上。",
    ),
    (
        re.compile(r"[^\w]+"),
        "-",
        "特殊符号统一换成连字符。关键是【不能删】—— 实测「噜噜豚豚-表情款-微笑【欧貂绒】」"
        "与「噜噜豚豚-表情款-微笑【水晶四面弹】」删掉方括号后会变成同一个值,而本文件生成"
        "specs 时不去重(只过滤空值),重复的规格值会直接发给抖店:同名规格值 + SKU 笛卡尔积"
        "错乱,规格图匹配还会因「平局无法分辨」整体退化成不配图。换成 `-` 保住了区分度,"
        "「…微笑-欧貂绒」与「…微笑-水晶四面弹」仍然互不相同。"
        "\\w 在 Python 3 默认按 Unicode 匹配,所以汉字/字母/数字/下划线都保留,"
        "被换成 `-` 的是标点与括号类;连续的多个符号合并成一个 `-`。"
        "注意这条同样作用于标题与规格名 —— 标题里的逗号、句号也会变成 `-`。",
    ),
    (
        re.compile(r"^-+|-+$"),
        "",
        "去掉替换后落在首尾的连字符:「【纯前缀】值」应得「纯前缀-值」,"
        "而不是「-纯前缀-值」。",
    ),
]


def sanitize_text(value) -> str:
    """把一段对外文案过一遍清洗链。非字符串原样转字符串再处理。"""
    out = str(value or "")
    for pattern, repl, _ in _TEXT_RULES:
        out = pattern.sub(repl, out)
    return out


def outward_text(value, preprocess_config, target: str) -> str:
    """Apply the configured outward-copy policy for one field target.

    Defaults keep the historical behavior: built-in sanitize chain on, then
    configured replaceRules in order. `text.normalize=false` leaves the source
    text untouched (except replaceRules) so callers can own normalization.
    """
    raw = str(value or "")
    text_config = (preprocess_config or {}).get("text") or {}
    if text_config.get("normalize", True):
        raw = sanitize_text(raw)
    return apply_regex_rules(raw, text_config.get("compiledReplaceRules", []), target=target)


class Report:
    """Collects findings into the four buckets canonical.schema.json defines.

    `pending` is distinct from `risk` on purpose: a risk is something we looked
    at and judged, a pending is something we could not compute at all. Merging
    them would let "we never checked the category" read as "the category is
    fine".
    """

    def __init__(self):
        self.errors, self.risks, self.warnings, self.pending = [], [], [], []

    def as_dict(self):
        return {
            "errors": self.errors,
            "risks": self.risks,
            "warnings": self.warnings,
            "pending": self.pending,
        }



# --------------------------------------------------------------------------
# 1688 采集增强字段（raw-1688-offer@4）：视频 / 资质 / 公司 / 件重尺
# --------------------------------------------------------------------------

_COMPANY_STRING_FIELDS = (
    "memberId", "name", "address", "socialCreditCode", "legalRepresentative",
    "registeredCapital", "registrationNumber", "registrationAuthority",
    "establishedDate", "enterpriseType", "businessScope", "businessLine",
    "productionService", "yearsOnPlatform", "customerStar", "province", "city",
    "authProviderName", "authPassDate", "checkYear", "summary",
)

_PACK_METRIC_KEYS = {
    "length": "length_cm",
    "width": "width_cm",
    "height": "height_cm",
    "weight": "weight_g",
    "volume": None,
}


def _is_http_url(value) -> bool:
    return bool(re.match(r"^https?://", str(value or "").strip(), re.I))


def extract_video(raw: dict):
    """保留来源视频原始链接；不下载、不转存图床。"""
    video = raw.get("video")
    if not isinstance(video, dict):
        return None
    url = str(video.get("url") or video.get("videoUrl") or "").strip()
    if not _is_http_url(url):
        return None
    out = {"url": url}
    cover = str(video.get("coverUrl") or "").strip()
    if _is_http_url(cover):
        out["coverUrl"] = cover
    for key in ("videoId", "title"):
        val = str(video.get(key) or "").strip()
        if val:
            out[key] = val
    try:
        duration = float(video.get("durationSeconds"))
    except (TypeError, ValueError):
        duration = None
    if duration is not None and duration > 0:
        out["durationSeconds"] = round(duration, 3)
    return out


def extract_qualifications(raw: dict) -> list[dict]:
    """把采集到的官方资质/证书文本原样写入 canonical.qualifications。"""
    docs = raw.get("qualifications")
    if not isinstance(docs, list):
        return []
    out: list[dict] = []
    for doc in docs:
        if not isinstance(doc, dict):
            continue
        name = str(doc.get("name") or doc.get("title") or "").strip()
        value = str(doc.get("value") or doc.get("content") or "").strip()
        if not name or not value:
            continue
        item: dict = {"name": name, "value": value}
        for key in ("content", "iconUrl", "baikeUrl"):
            val = str(doc.get(key) or "").strip()
            if val:
                item[key] = val
        for key in ("baikeId", "fid"):
            try:
                num = int(doc.get(key))
            except (TypeError, ValueError):
                continue
            if num >= 0:
                item[key] = num
        image_urls = doc.get("imageUrls")
        if isinstance(image_urls, list):
            urls = [str(u).strip() for u in image_urls if _is_http_url(u)]
            if urls:
                item["imageUrls"] = urls
        out.append(item)
    return out


def extract_company(raw: dict):
    """供应商工商信息留档（canonical.source.company）。"""
    company = raw.get("company")
    if not isinstance(company, dict) or not company:
        return None
    out = {}
    for key in _COMPANY_STRING_FIELDS:
        if key in company and company[key] is not None:
            out[key] = str(company[key])
    certs = company.get("certifications")
    if isinstance(certs, list):
        out["certifications"] = [dict(item) for item in certs if isinstance(item, dict)]
    elif "certifications" in out:
        out.pop("certifications", None)
    if not out:
        return None
    for key in ("memberId", "name", "address", "socialCreditCode"):
        out.setdefault(key, "")
    return out


def _unit_from_label(label: str, default: str) -> str:
    text = str(label or "").lower()
    m = re.search(r"[\(（]([^\)）]+)[\)）]", text)
    if m:
        token = m.group(1).strip()
        if token:
            return token
    for unit in ("kg", "千克", "公斤", "g", "克", "cm", "厘米", "mm", "毫米", "m"):
        if unit in text:
            return unit
    return default


def _pack_metric_for_column(name: str, label: str):
    n = str(name or "").strip().lower()
    lab = str(label or "")
    if n == "weight" or "重量" in lab:
        return "weight_g", _unit_from_label(lab, "g")
    if n == "length" or "长" in lab:
        return "length_cm", _unit_from_label(lab, "cm")
    if n == "width" or "宽" in lab:
        return "width_cm", _unit_from_label(lab, "cm")
    if n == "height" or "高" in lab:
        return "height_cm", _unit_from_label(lab, "cm")
    if n in _PACK_METRIC_KEYS and _PACK_METRIC_KEYS[n] is None:
        return "ignore"
    if "体积" in lab:
        return "ignore"
    return None


def _convert_metric(value, metric: str, unit: str):
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if num <= 0:
        return None
    u = str(unit or "").strip().lower()
    if metric == "weight_g":
        if u in ("kg", "千克", "公斤"):
            return num * 1000.0
        if u in ("斤",):
            return num * 500.0
        return num
    if metric in ("length_cm", "width_cm", "height_cm"):
        if u in ("mm", "毫米"):
            return num / 10.0
        if u == "m":
            return num * 100.0
        return num
    return num


def _round_metric(value):
    rounded = round(float(value), 4)
    return int(rounded) if rounded.is_integer() else rounded


def extract_pack_metrics(pack_info) -> dict:
    """把 raw.packInfo 解析成 [{specs, metrics}] 与最大值汇总。

    metrics 键统一为 length_cm / width_cm / height_cm / weight_g；specs 是用于
    与 SKU 规格值匹配的文本列表。
    """
    if not isinstance(pack_info, dict):
        return {"rows": [], "max": {}}
    columns = {}
    for col in pack_info.get("columns") or []:
        if isinstance(col, dict):
            columns[str(col.get("name") or "")] = col
    rows = []
    for raw_row in pack_info.get("rows") or []:
        if not isinstance(raw_row, dict):
            continue
        values = raw_row.get("values") if isinstance(raw_row.get("values"), dict) else {}
        specs = []
        metrics = {}
        for key, value in values.items():
            col = columns.get(str(key), {})
            metric = _pack_metric_for_column(str(key), str(col.get("label") or ""))
            if metric == "ignore":
                continue
            if metric is None:
                text = str(value).strip()
                if text:
                    specs.append(text)
                continue
            metric_name, unit = metric
            converted = _convert_metric(value, metric_name, unit)
            if converted is not None:
                metrics[metric_name] = _round_metric(converted)
        if metrics or specs:
            rows.append({"specs": specs, "metrics": metrics})
    summary = {}
    for row in rows:
        for key, value in row["metrics"].items():
            if key not in summary or value > summary[key]:
                summary[key] = value
    return {"rows": rows, "max": summary}


def _match_pack_row_to_sku(row: dict, skus: list[dict]):
    row_specs = [sanitize_text(v).strip() for v in (row.get("specs") or []) if str(v).strip()]
    if not row_specs:
        return skus[0] if len(skus) == 1 else None
    row_set = set(row_specs)
    exact = []
    subset = []
    for sku in skus:
        vals = [sanitize_text(sp.get("value")).strip() for sp in (sku.get("specs") or []) if sp.get("value")]
        if not vals:
            continue
        if set(vals) == row_set:
            exact.append(sku)
        elif all(v in vals for v in row_specs):
            subset.append(sku)
    if len(exact) == 1:
        return exact[0]
    if not exact and len(subset) == 1:
        return subset[0]
    return None


def apply_pack_info(canonical: dict, raw: dict, report: Report):
    """packInfo → 每个 SKU 的 weightGram + shipping 重量/含包装最大尺寸。"""
    pack_info = raw.get("packInfo")
    if not isinstance(pack_info, dict):
        return
    parsed = extract_pack_metrics(pack_info)
    rows = parsed["rows"]
    if not rows:
        return
    skus = canonical.get("skus") or []
    matched = 0
    for row in rows:
        sku = _match_pack_row_to_sku(row, skus)
        if sku is None:
            continue
        weight = (row.get("metrics") or {}).get("weight_g")
        if weight:
            sku["weightGram"] = _round_metric(weight)
            matched += 1
    if matched == 0 and any((row.get("metrics") or {}).get("weight_g") for row in rows):
        report.warnings.append(finding(
            "pack_info_unmatched",
            f"packInfo 有 {len(rows)} 行件重尺，但没有任何规格值能与 SKU 匹配，未写入 SKU 重量",
            "/skus",
        ))
    elif matched < len(rows):
        report.warnings.append(finding(
            "pack_info_partial_match",
            f"packInfo {len(rows)} 行中有 {matched} 行匹配到 SKU 重量，其余未匹配",
            "/skus",
        ))
    summary = parsed["max"]
    shipping = canonical.setdefault("shipping", {})
    if not isinstance(shipping, dict):
        shipping = {}
        canonical["shipping"] = shipping
    weight = summary.get("weight_g")
    if weight:
        shipping["weightGram"] = _round_metric(weight)
    dims = [summary.get(k) for k in ("length_cm", "width_cm", "height_cm")]
    if all(isinstance(v, (int, float)) and v > 0 for v in dims):
        shipping["packageDimensionsCm"] = {
            "length": _round_metric(dims[0]),
            "width": _round_metric(dims[1]),
            "height": _round_metric(dims[2]),
        }

# --------------------------------------------------------------------------
# Field extraction
# --------------------------------------------------------------------------

# 1688 详情图里混着平台自己生成的图，它们不是商品内容:
#   ma.m.1688.com/touch/code/sCode?...  —— 指回 1688 商品页的二维码
# 实测一个火锅勺商品 37 张详情图里有 9 张是这个。把它们上传到抖店等于在商品详情页
# 里放【平台外引流】入口 —— 那是实打实的违规,不是美观问题。
# 判据放在 URL 上而不是内容上:这些端点是动态生成器(路径里带 code/sCode),
# 与 CDN 上的静态商品图在 URL 形态上就不同,不需要下载就能分辨。
_PLATFORM_ARTIFACT_PATTERNS = (
    "/touch/code/scode",   # 1688 商品二维码
    "/code/qrcode",
)


def _is_platform_artifact(url: str) -> bool:
    """URL 是否是平台生成物(二维码等)而非商品图片。"""
    return any(p in (url or "").lower() for p in _PLATFORM_ARTIFACT_PATTERNS)


def _collect_image_urls(raw, key):
    out = []
    sources = [raw.get(key) or {}, (raw.get("BaseInfo") or {}).get(key) or {}]
    for container in sources:
        for config in container.get("ConfigList") or []:
            for url in config.get("List") or []:
                if url and url not in out:
                    out.append(url)
    return out


def extract_images(raw, key, label, drop_platform_artifacts: bool = True):
    """Flatten CommodityImage/DetailImage's ConfigList-of-lists into URLs.

    Reads from BOTH the legacy top-level `raw[key]` and the 1688-shape
    `raw["BaseInfo"][key]`, because the two callers have used both over the
    history of this file: the canonical 1688 raw shape keeps these under
    BaseInfo, while a number of mid-pipeline docs (and the
    `_normalize_raw_input` adapter that flattens the snatcher output) put
    them at the top. Pick whichever is populated.
    """
    urls = _collect_image_urls(raw, key)
    if drop_platform_artifacts:
        return [url for url in urls if not _is_platform_artifact(url)]
    return urls


def extract_spec_images(raw):
    """Return every first-dimension spec image in source order.

    `spec_pic` is projected from the first SKU dimension and shares Doudian's
    50-image aggregate limit with `pic` and `description`. Unlike detail images,
    spec images must stay aligned with their spec values, so this function does
    not deduplicate or truncate them.
    """
    sku_properties = (raw.get("PriceAndStock") or {}).get("SkuProperties") or []
    if not sku_properties:
        return []
    return [
        value.get("ImgUrl") or value.get("imageUrl")
        for value in (sku_properties[0].get("Values") or [])
        if value.get("ImgUrl") or value.get("imageUrl")
    ]


def build_title(raw, limits, report, preprocess_config=None):
    original_title = str((raw.get("BaseInfo") or {}).get("Title") or "")
    source_title = outward_text(original_title, preprocess_config, "title")
    length = doudian_char_len(source_title)

    if not source_title:
        report.errors.append(finding("title_missing", "来源标题为空，无法生成商品", "/title/text"))
        return {"text": "", "sourceText": original_title}

    text = source_title
    if length > limits["title_max"]:
        # Trim on Doudian's counting rule, not len(). Recorded as a risk, not a
        # silent fix — a machine-truncated title usually needs a human rewrite.
        kept, used = [], 0
        for ch in source_title:
            w = 2 if ord(ch) > 0x7F else 1
            if used + w > limits["title_max"]:
                break
            kept.append(ch)
            used += w
        text = "".join(kept)
        truncated_risk = title_truncated_risk(source_title, limits, truncated_to=used)
        if truncated_risk:
            report.risks.append(truncated_risk)
    elif length < limits["title_min"]:
        report.errors.append(finding(
            "title_too_short",
            f"标题按抖店口径仅 {length} 字符，低于下限 {limits['title_min']}",
            "/title/text",
            source_title,
        ))

    report.risks.extend(title_content_risks(text))

    return {"text": text, "sourceText": original_title}


# PIPE-5 image download — see build_images() below. Keep the limit aligned with
# `browser_upload_file` (25MB) so projection's per-image opencode call is never
# given a giant blob it can't fit through its own model.
_MAX_IMG_BYTES = 25 * 1024 * 1024
_DL_TIMEOUT_S = 30
_IMG_EXTS = ("jpg", "jpeg", "png", "webp")


def _download_image_bytes(url: str, timeout: int = _DL_TIMEOUT_S) -> tuple[bytes | None, str | None]:
    """Fetch an image into memory. Product preprocessing never materializes image files."""
    announce_work('image-download', timeout * 3 + 2)
    last_err: str | None = None
    req = Request(url, headers={
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
        "Referer": "https://detail.1688.com/",
        "Accept": "image/*",
    })
    for delay in (0.0, 0.5, 1.5):
        if delay:
            time.sleep(delay)
        try:
            with urlopen(req, timeout=timeout) as res:
                cl = res.headers.get("Content-Length")
                if cl and cl.isdigit() and int(cl) > _MAX_IMG_BYTES:
                    return None, f"图片过大({cl} bytes>{_MAX_IMG_BYTES})"
                chunks: list[bytes] = []
                total = 0
                while chunk := res.read(64 * 1024):
                    total += len(chunk)
                    if total > _MAX_IMG_BYTES:
                        return None, f"图片过大(>{_MAX_IMG_BYTES} bytes)"
                    chunks.append(chunk)
                return b"".join(chunks), None
        except (HTTPError, URLError, OSError, TimeoutError) as exc:
            last_err = f"{type(exc).__name__}: {exc}"
    return None, last_err


# Doudian 图片硬约束(按角色)。schema 未明示的字节/像素上限,**不编**:
# - detail 图(描述图)单张上限:canonical.schema.json 没规定。保守估计沿用
#   main 的 5M,但代码不强制 —— 这一行注释就是给后来人看的警告,
#   schema 扩了 x-doudian-detail-max-bytes 之后再来这里补。
# - whiteBackground / longPic / mainThreeToFour 的具体像素下限:
#   schema 没说,只说了比例(1:1 / 3:4)。像素下限保守沿用 main 的 ≥600x600,
#   待官方文档/真实 addV2 调用证伪再调整。
MIN_IMG_DIM = 600
MAX_IMG_BYTES_PER_IMAGE = 5 * 1024 * 1024
ASPECT_TOLERANCE = 0.01  # 比例校验的相对容差(1%)


def _inspect_image(role: str, idx: int, img: dict, dest: Path, report):
    """读取本地图片文件,把 width/height/bytes 落进 img dict,并按 role 校验
    抖店硬约束。失败/缺 PIL 走 warning,不阻断主流程。

    校验规则(以 canonical.schema.json / doudian-addv2.schema.json 为准):

    | role              | 像素        | 字节     | 比例 |
    |-------------------|-------------|----------|------|
    | main              | ≥600x600    | ≤5M      | -    |
    | mainThreeToFour   | ≥600x600*   | ≤5M      | -    |
    | whiteBackground   | -           | -        | 1:1  |
    | longPic           | -           | -        | 3:4  |
    | detail            | schema 未明 | schema 未明 | -    |

    * 保守沿用,未证实
    detail 不做硬检查 —— schema 没写,check 比不 check 危险。
    """
    try:
        from PIL import Image  # 运行时按需引入;不在 requirements.txt 硬绑
    except ImportError:
        report.warnings.append(finding(
            "image_inspect_unavailable",
            "Pillow 未安装,跳过图片尺寸/比例校验 —— 至少需要 `pip install Pillow`",
            f"/images/{role}/{idx}",
        ))
        return

    try:
        with Image.open(dest) as im:
            im.verify()  # 校验文件能解码(捕捉损坏图)
        with Image.open(dest) as im:
            w, h = im.size
    except Exception as e:
        report.warnings.append(finding(
            "image_inspect_failed",
            f"{role} 图 {idx} 读图失败:{type(e).__name__}: {e}",
            f"/images/{role}/{idx}",
        ))
        return

    sz = dest.stat().st_size
    img["width"] = w
    img["height"] = h
    img["bytes"] = sz

    field = f"/images/{role}/{idx}"

    # 体积 —— main / mainThreeToFour 显式 ≤5M;其他角色 schema 未写,不报
    if role in ("main", "mainThreeToFour") and sz > MAX_IMG_BYTES_PER_IMAGE:
        report.errors.append(finding(
            "image_too_large",
            f"{role} 图 {idx} {sz/1024/1024:.1f}M 超过 5M 上限",
            field,
        ))

    # 像素下限 —— main 显式 ≥600;mainThreeToFour 保守沿用
    if role in ("main", "mainThreeToFour"):
        if w < MIN_IMG_DIM or h < MIN_IMG_DIM:
            report.errors.append(finding(
                "image_too_small",
                f"{role} 图 {idx} {w}×{h} 不足 {MIN_IMG_DIM}×{MIN_IMG_DIM}",
                field,
            ))

    if role == "whiteBackground" and w != h:
        report.errors.append(finding("image_aspect_wrong", f"白底图必须 1:1,实际 {w}×{h}", field))
    elif role == "longPic" and (h == 0 or abs(h * 3 - w * 4) > w * ASPECT_TOLERANCE):
        report.errors.append(finding("image_aspect_wrong", f"3:4 长图比例不符,实际 {w}×{h}(要求 3:4)", field))


def _inspect_image_bytes(role: str, idx: int, img: dict, data: bytes, report) -> None:
    """Inspect decoded image bytes without allocating a local asset path."""
    try:
        from PIL import Image
    except ImportError:
        report.warnings.append(finding(
            "image_inspect_unavailable",
            "Pillow 未安装,跳过图片尺寸/比例校验 —— 至少需要 `pip install Pillow`",
            f"/images/{role}/{idx}",
        ))
        return
    try:
        with Image.open(io.BytesIO(data)) as im:
            w, h = im.size
            im.verify()
    except Exception as exc:
        report.warnings.append(finding(
            "image_inspect_failed",
            f"{role} 图 {idx} 读图失败:{type(exc).__name__}: {exc}",
            f"/images/{role}/{idx}",
        ))
        return

    img["width"] = w
    img["height"] = h
    img["bytes"] = len(data)
    field = f"/images/{role}/{idx}"
    if role in ("main", "mainThreeToFour") and len(data) > MAX_IMG_BYTES_PER_IMAGE:
        report.errors.append(finding("image_too_large", f"{role} 图 {idx} {len(data)/1024/1024:.1f}M 超过 5M 上限", field))
    if role in ("main", "mainThreeToFour") and (w < MIN_IMG_DIM or h < MIN_IMG_DIM):
        report.errors.append(finding("image_too_small", f"{role} 图 {idx} {w}×{h} 不足 {MIN_IMG_DIM}×{MIN_IMG_DIM}", field))
    if role == "whiteBackground" and w != h:
        report.errors.append(finding("image_aspect_wrong", f"白底图必须 1:1,实际 {w}×{h}", field))
    elif role == "longPic" and (h == 0 or abs(h * 3 - w * 4) > w * ASPECT_TOLERANCE):
        report.errors.append(finding("image_aspect_wrong", f"3:4 长图比例不符,实际 {w}×{h}(要求 3:4)", field))


def _crop_square_bytes(source: bytes, label: str = "主图") -> tuple[bytes | None, str | None]:
    """Return a JPEG square derivative in memory, retaining the source bytes untouched."""
    try:
        from PIL import Image
        with Image.open(io.BytesIO(source)) as im:
            im.load()
            side = min(im.width, im.height)
            left = (im.width - side) // 2
            top = (im.height - side) // 2
            out = io.BytesIO()
            im.crop((left, top, left + side, top + side)).convert("RGB").save(
                out, format="JPEG", quality=92, optimize=True,
            )
            return out.getvalue(), None
    except (ImportError, AttributeError, ValueError, OSError) as exc:
        return None, f"{label}裁剪失败:{type(exc).__name__}: {exc}"


def materialize_spec_images_memory(specs: list, image_assets: dict[str, bytes], report, crop: bool = True) -> None:
    """Download and square-crop SKU images in memory for CDN upload."""
    for si, spec in enumerate(specs):
        for vi, value in enumerate(spec.get("values") or []):
            url = value.get("imageUrl")
            if not url:
                continue
            field = f"/specs/{si}/values/{vi}"
            data, err = _download_image_bytes(url)
            if err is not None or data is None:
                report.warnings.append(finding("spec_image_download_failed", err or "空图片", field))
                value.pop("imageUrl", None)
                continue
            if crop:
                cropped, crop_err = _crop_square_bytes(data, "规格图")
                if cropped is not None:
                    data = cropped
                else:
                    report.warnings.append(finding("spec_image_crop_failed", f"{crop_err}，将使用原始规格图", field))
            value["sourceImageUrl"] = url
            image_assets[field] = data

def drop_spec_images_if_over_total(specs: list, raw, limits, report, drop_platform_artifacts: bool = True) -> int:
    """主图 + 规格图已经超过抖店图片总量上限时，整组丢弃规格图。返回丢弃张数。

    三类图里只有规格图还能让：主图必填且已按 main_max 裁过，详情图在这种情况下
    早已被让到 0 张仍然不够（免钉胶实测：主图 5 + 规格图 53 = 58 > 50，详情图
    容量算出来是 -8）。规格图在抖店是选填，所以它是唯一能让的一类。

    **只能整组让，不能裁一部分**：spec_pic 是位置绑定的逗号串（第 i 张图 = 主规格
    第 i 个取值的图），裁掉尾部会让缺口之后的每张图整体前移一位，挂到别的规格值
    身上且全程不报错。同一条约束在 build_addv2 里也写着。

    放在 materialize_spec_images 之前：先决定丢，就不必白下载 53 张图。
    """
    with_image = [v for s in specs for v in (s.get("values") or []) if v.get("imageUrl")]
    if not with_image:
        return 0
    main_count = min(len(extract_images(raw, "CommodityImage", "Main", drop_platform_artifacts)), limits["main_max"])
    if main_count + len(with_image) <= limits["total_max"]:
        return 0
    for value in with_image:
        value.pop("imageUrl", None)
    report.warnings.append(finding(
        "spec_images_dropped_over_total",
        f"主图 {main_count} 张 + 规格图 {len(with_image)} 张超过抖店图片总量上限 "
        f"{limits['total_max']} 张。规格图是选填且按位置绑定规格值（裁一部分会整组错位），"
        f"已整组丢弃，腾出的额度留给详情图。要保留规格图需减少规格值数量。",
        "/specs",
    ))
    return len(with_image)


def build_images(
    raw,
    limits,
    report,
    image_assets: dict[str, bytes] | None = None,
    crop_main_images: bool = True,
    spec_image_count: int | None = None,
    preprocess_config: dict | None = None,
    drop_platform_artifacts: bool = True,
):
    raw_main_urls = _collect_image_urls(raw, "CommodityImage")
    raw_detail_urls = _collect_image_urls(raw, "DetailImage")
    removed = []
    artifacts = [
        url for url in raw_main_urls + raw_detail_urls
        if drop_platform_artifacts and _is_platform_artifact(url)
    ]
    if artifacts:
        for url in artifacts:
            removed.append({
                "url": url,
                "reason": "1688 平台生成二维码/引流图，非商品图片",
                "detectedBy": "build_canonical",
            })
        report.warnings.append(finding(
            "platform_artifact_images_dropped",
            f"已剔除 {len(artifacts)} 张平台生成物图片（二维码/引流图），不发布到抖店",
            "/images",
        ))
    main_urls = [u for u in raw_main_urls if not (drop_platform_artifacts and _is_platform_artifact(u))]
    detail_urls = [u for u in raw_detail_urls if not (drop_platform_artifacts and _is_platform_artifact(u))]
    if preprocess_config:
        image_config = preprocess_config["images"]
        seed = image_config.get("seed")
        source_main, source_detail = main_urls, detail_urls
        selected_main = select_image_urls(source_main, image_config["main"], seed)
        selected_detail = select_image_urls(source_detail, image_config["detail"], seed)
        removed.extend({"url": url, "reason": "配置选择裁剪", "detectedBy": "product-preprocess-config"}
                       for url in source_main if url not in selected_main)
        removed.extend({"url": url, "reason": "配置选择裁剪", "detectedBy": "product-preprocess-config"}
                       for url in source_detail if url not in selected_detail)
        main_urls, detail_urls = selected_main, selected_detail
    # 规格图占的额度以【canonical 的 specs 实际还剩多少张】为准,不是 raw 里有多少。
    # drop_spec_images_if_over_total 可能已经整组丢过了 —— 那时还按 raw 计数,会把
    # 已经腾出来的额度继续算作被占用,详情图白白被裁掉。
    spec_image_urls = extract_spec_images(raw)
    spec_image_slots = len(spec_image_urls) if spec_image_count is None else spec_image_count
    if not main_urls:
        report.errors.append(finding("main_images_missing", "无任何主图，商品无法上架", "/images/main"))

    # Doudian accepts at most the schema limit for carousel images. Keep the
    # source order, crop only the overflow, and retain every removed URL for
    # audit so the choice is reversible.
    if len(main_urls) > limits["main_max"]:
        for url in main_urls[limits["main_max"]:]:
            removed.append({
                "url": url,
                "reason": f"超出抖店主图上限 {limits['main_max']} 张",
                "detectedBy": "build_canonical",
            })
        report.warnings.append(finding(
            "main_images_over_limit",
            f"来源有 {len(main_urls)} 张主图，抖店上限 {limits['main_max']} 张，"
            f"已保留前 {limits['main_max']} 张；若首图不是最佳展示图需人工调整顺序",
            "/images/main",
        ))
        main_urls = main_urls[:limits["main_max"]]

    if len(detail_urls) > limits["detail_max"]:
        for url in detail_urls[limits["detail_max"]:]:
            removed.append({
                "url": url,
                "reason": f"超出详情图上限 {limits['detail_max']} 张",
                "detectedBy": "build_canonical",
            })
        detail_urls = detail_urls[:limits["detail_max"]]

    # Reserve the exact number of spec images before trimming details. Spec
    # images are emitted from `specs` and must not be removed or re-ordered.
    detail_capacity = limits["total_max"] - len(main_urls) - spec_image_slots
    if detail_capacity < 0:
        report.errors.append(finding(
            "images_total_over_limit",
            f"主图 {len(main_urls)} 张 + 规格图 {spec_image_slots} 张已超过抖店图片总量上限 "
            f"{limits['total_max']} 张，主图和规格图不能自动裁剪",
            "/images",
        ))
        detail_capacity = 0

    allowed_detail = min(limits["detail_max"], detail_capacity)
    total_before_detail_trim = len(main_urls) + len(detail_urls) + spec_image_slots
    if len(detail_urls) > allowed_detail:
        overflow = len(detail_urls) - allowed_detail
        for url in detail_urls[allowed_detail:]:
            removed.append({
                "url": url,
                "reason": f"超出抖店图片总量上限 {limits['total_max']} 张",
                "detectedBy": "build_canonical",
            })
        detail_urls = detail_urls[:allowed_detail]
        report.warnings.append(finding(
            "images_total_over_limit",
            f"图片总数 {total_before_detail_trim} 超出抖店上限 {limits['total_max']}，"
            f"已从详情图尾部裁掉 {overflow} 张（主图和规格图保留）",
            "/images",
        ))

    if not detail_urls:
        report.warnings.append(finding("detail_images_missing", "无详情图，抖店的商品描述必填", "/images/detail"))

    # `checked: false` is load-bearing — it says "not yet inspected", not
    # "clean". The watermark pass flips it.
    #
    # `image_assets` is an ephemeral in-memory handoff to projection/upload.
    # Canonical itself remains JSON-only and never exposes a local path.
    def to_image(url: str, role: str, idx: int) -> dict:
        img: dict = {"url": url, "sourceUrl": url, "checked": False}
        if image_assets is None:
            return img
        data, err = _download_image_bytes(url)
        if err is None and data is not None:
            inspect_data = data
            if role == "main" and crop_main_images:
                cropped, crop_err = _crop_square_bytes(data)
                if crop_err is None and cropped is not None:
                    inspect_data = cropped
                    report.warnings.append(finding(
                        "main_image_cropped",
                        f"主图 {idx} 已生成中心 1:1 裁剪图",
                        f"/images/{role}/{idx}",
                    ))
                else:
                    report.warnings.append(finding(
                        "main_image_crop_failed",
                        f"{crop_err}，将使用原始主图",
                        f"/images/{role}/{idx}",
                    ))
            image_assets[f"/images/{role}/{idx}"] = inspect_data
            _inspect_image_bytes(role, idx, img, inspect_data, report)
        else:
            img["downloadError"] = err
            report.warnings.append(finding(
                "image_download_failed",
                f"{role} 图 {idx} 下载失败:{err}",
                f"/images/{role}/{idx}",
            ))
        return img

    images = {
        "main":   [to_image(u, "main",   i) for i, u in enumerate(main_urls)],
        "detail": [to_image(u, "detail", i) for i, u in enumerate(detail_urls)],
    }
    if removed:
        images["removed"] = removed
    video = extract_video(raw)
    if video:
        images["video"] = video
    return images


def build_specs_and_skus(raw, report, preprocess_config=None):
    price_stock = raw.get("PriceAndStock") or {}

    # 文案清洗放在这里而不是只放 _normalize_raw_input:后者只覆盖【扁平采集】这条路,
    # 而 raw 也可能本来就是 1688 形态(测试与手工输入)。specs 与 skus 两侧必须同口径 ——
    # 统一走 outward_text(内置规范化 + 按 target 的 replaceRules);任一字段被替换成空串
    # 即从 specs 剔除,引用它的 SKU 也同步剔除,避免两侧不一致导致笛卡尔积错乱。
    specs = []
    for prop in price_stock.get("SkuProperties") or []:
        name = outward_text(prop.get("PropertyName"), preprocess_config, "specName")
        if not name:
            continue
        values = []
        for v in prop.get("Values") or []:
            value_name = outward_text(v.get("ValueName"), preprocess_config, "specValue")
            if not value_name:
                continue
            entry = {"value": value_name}
            if v.get("ImgUrl"):
                entry["imageUrl"] = v["ImgUrl"]
            values.append(entry)
        if values:
            specs.append({"name": name, "values": values})

    skus = []
    sku_policy = (preprocess_config or {}).get("sku") or {}
    for sku in price_stock.get("Skus") or []:
        price = sku.get("Price")
        if not isinstance(price, (int, float)) or price <= 0:
            report.warnings.append(finding(
                "sku_price_invalid",
                f"SKU 来源价非法（{price!r}），已剔除该 SKU",
                "/skus",
                json.dumps(sku.get("SkuSpec"), ensure_ascii=False),
            ))
            continue
        stock, stock_notes = resolve_stock(sku.get("Quantity"), sku_policy)
        cleaned_specs = []
        dropped_spec = False
        for s in sku.get("SkuSpec") or []:
            if not s.get("PropertyName") or not s.get("ValueName"):
                continue
            sname = outward_text(s.get("PropertyName"), preprocess_config, "specName")
            svalue = outward_text(s.get("ValueName"), preprocess_config, "specValue")
            if not sname or not svalue:
                dropped_spec = True
                break
            cleaned_specs.append({"name": sname, "value": svalue})
        if dropped_spec:
            report.warnings.append(finding(
                "sku_removed_by_text_policy",
                "SKU 的规格名或规格值经文案替换后为空，已同步剔除该 SKU",
                "/skus",
                json.dumps(sku.get("SkuSpec"), ensure_ascii=False),
            ))
            continue
        specs_label = [
            f"{sp['name']}:{sp['value']}" for sp in cleaned_specs
        ] or [
            f"{sanitize_text(s.get('PropertyName'))}:{sanitize_text(s.get('ValueName'))}"
            for s in sku.get("SkuSpec") or []
            if s.get("PropertyName") and s.get("ValueName")
        ]
        for note in stock_notes:
            if note == "defaulted":
                code, message = "sku_stock_defaulted", f"来源库存缺失，按配置 defaultStock 设为 {stock}"
            elif note == "clampedMin":
                code, message = "sku_stock_clamped_min", f"来源库存低于 minStock，抬高为 {stock}"
            else:
                code, message = "sku_stock_clamped_max", f"来源库存高于 maxStock，压到 {stock}"
            report.warnings.append(finding(
                code,
                message,
                "/skus",
                " / ".join(specs_label) or str(sku.get("OuterID") or ""),
            ))
        entry = {
            "specs": cleaned_specs,
            "price": round(float(price), 2),
            "sourcePrice": round(float(price), 2),
            "stock": stock,
        }
        if sku.get("OuterID"):
            entry["merchantCode"] = sku["OuterID"]
        skus.append(entry)

    if not skus:
        report.errors.append(finding("skus_missing", "无任何有效 SKU", "/skus"))

    # Doudian rejects a product whose SKU count doesn't equal the cartesian
    # product of its spec dimensions.
    if specs and skus:
        expected = 1
        for s in specs:
            expected *= len(s["values"])
        if len(skus) != expected:
            report.warnings.append(finding(
                "sku_count_mismatch",
                f"SKU 数 {len(skus)} 与规格组合数 {expected} 不一致，抖店会拒绝",
                "/skus",
            ))
    return specs, skus

def build_attributes(raw, report):
    attributes = []
    for attr in ((raw.get("BaseInfo") or {}).get("Attr") or {}).get("SourceAttr") or []:
        label, value = attr.get("Label"), attr.get("Value")
        if not label or not value:
            continue
        attributes.append({
            "sourceName": label,
            "rawValue": value,
            "values": [v.strip() for v in re.split(r"[,，、]", str(value)) if v.strip()],
            "doudianPropertyId": None,
        })
    # 不在这里写 `attribute_property_ids_unmapped` pending —— 上层
    # `build_doudian_product.apply_attribute_overlay` 会用 LLM 决策填回
    # `doudianPropertyId`,那时候再判断"还有几个没填上"。在这里写是 stale:
    # 实测 17 个属性 LLM 全映射成功,但这条 pending 仍然会出现。
    return attributes


def build_brand(raw, limits, report, profile=None):
    """构造 brand 字段。

    `profile.brand.assumeNoBrand=true` → 这个店铺所有商品都按"无品牌"上架,
    即使来源声明了品牌名也直接用 `limits["no_brand_id"]`,不写
    `brand_id_unmapped` pending(因为运营已明确表态)。
    """
    source_name = ""
    for attr in ((raw.get("BaseInfo") or {}).get("Attr") or {}).get("SourceAttr") or []:
        if attr.get("Label") in ("品牌", "brand", "Brand"):
            source_name = (attr.get("Value") or "").strip()
            break

    assume_no_brand = bool((profile or {}).get("brand", {}).get("assumeNoBrand"))
    brand = {"doudianBrandId": limits["no_brand_id"]}
    if source_name:
        brand["sourceName"] = source_name
    # "无" is 1688's own placeholder for "no brand", so it maps to Doudian's
    # no-brand id rather than being treated as a real brand needing lookup.
    if source_name and source_name not in ("无", "无品牌", "其他", "其它") and not assume_no_brand:
        report.pending.append(finding(
            "brand_id_unmapped",
            f"来源品牌「{source_name}」未映射到抖店 standard_brand_id（需查 /brand/list），"
            f"当前回落到无品牌 ID {limits['no_brand_id']}，若确有品牌需人工确认授权",
            "/brand/doudianBrandId",
            source_name,
        ))
    return brand


def _compute_sku_price(source: float, strategy: str, cfg: dict, report) -> float:
    """按 4 种 strategy 之一算单个 SKU 的售价。min > max 直接写 errors(不静默 clamp)。"""
    if strategy == "fixed_amount":
        return source + float(cfg.get("markup", 10.0))
    if strategy == "percentage":
        return source * (1 + float(cfg["markupPercent"]) / 100)
    if strategy == "percentage_plus_fixed":
        return source * (1 + float(cfg["markupPercent"]) / 100) + float(cfg["markupFixed"])
    if strategy == "min_max":
        base = source + float(cfg.get("markup", 0))
        lo = float(cfg["minPriceYuan"])
        hi = float(cfg["maxPriceYuan"])
        if lo > hi:
            # 不静默 clamp —— 边界反了就是配错,让人来修;否则下游会拿一个
            # 看似合法其实违反约束的价格去上架。
            report.errors.append(finding(
                "pricing_min_max_inverted",
                f"minPriceYuan ({lo}) > maxPriceYuan ({hi}),边界反了,无法 clamp",
                "/pricing",
            ))
            return source  # 退回 sourcePrice,不改也不假装算过
        return max(lo, min(base, hi))
    # 不该到这里:strategy 在调用前已经被 normalize 成已知集合之一
    return source


def apply_profile(canonical, profile, report):
    """Merge the shop-level fields that raw.json cannot possibly supply."""
    if not profile:
        report.pending.append(finding(
            "shop_profile_missing",
            "未提供 shop-profile，抖店必填的 product_type / reduce_type / freight_id / mobile / commit 全部缺失",
            "/listing",
        ))
        # Without a profile there is no markup, so `price` still equals the
        # source purchase price. That is a zero-margin listing, and it looks
        # like a normal price unless we say so out loud.
        unpriced = price_not_marked_up_risk(canonical["skus"])
        if unpriced:
            report.risks.append(unpriced)
        return

    listing = dict(profile.get("listing") or {})
    if listing:
        canonical["listing"] = listing
    shipping = dict(profile.get("shipping") or {})
    shipping.pop("defaultWeightGram", None)
    if shipping:
        canonical["shipping"] = shipping
    if profile.get("afterSale"):
        canonical["afterSale"] = dict(profile["afterSale"])
    if (profile.get("brand") or {}).get("defaultDoudianBrandId"):
        canonical["brand"]["doudianBrandId"] = profile["brand"]["defaultDoudianBrandId"]

    pricing_cfg = profile.get("pricing") or {}
    strategy = pricing_cfg.get("strategy", "fixed_amount")
    # 兼容 round 1 配置名:老 shop-profile.json 里 strategy 写成
    # "source_price_plus_fixed_amount",语义与 fixed_amount 相同,翻译掉就丢。
    if strategy == "source_price_plus_fixed_amount":
        strategy = "fixed_amount"

    known_strategies = ("fixed_amount", "percentage", "percentage_plus_fixed", "min_max")
    if strategy not in known_strategies:
        # 配错或迁移期:不抛,但要明写出来,不然 pricing 走的是哪个语义没人能查
        report.warnings.append(finding(
            "pricing_strategy_unknown",
            f"pricing.strategy {strategy!r} 不识别,回落到 fixed_amount",
            "/pricing",
        ))
        strategy = "fixed_amount"

    pricing_record: dict = {"strategy": strategy, "currency": "CNY"}

    for sku in canonical["skus"]:
        sku["price"] = round(_compute_sku_price(sku["sourcePrice"], strategy, pricing_cfg, report), 2)

    # 落盘字段按 strategy 取 —— 只留该策略实际用到的,审计回看时不会看到一堆 None
    if strategy == "fixed_amount":
        pricing_record["markup"] = float(pricing_cfg.get("markup", 10.0))
    elif strategy == "percentage":
        pricing_record["markupPercent"] = float(pricing_cfg["markupPercent"])
    elif strategy == "percentage_plus_fixed":
        pricing_record["markupPercent"] = float(pricing_cfg["markupPercent"])
        pricing_record["markupFixed"] = float(pricing_cfg["markupFixed"])
    elif strategy == "min_max":
        pricing_record["minPriceYuan"] = float(pricing_cfg["minPriceYuan"])
        pricing_record["maxPriceYuan"] = float(pricing_cfg["maxPriceYuan"])
        if "markup" in pricing_cfg:
            pricing_record["markup"] = float(pricing_cfg["markup"])

    pricing_record["marginChecked"] = False
    canonical["pricing"] = pricing_record

    min_margin = pricing_cfg.get("minMarginYuan")
    if min_margin is not None:
        canonical["pricing"]["marginChecked"] = True
        margin_risk = margin_below_floor_risk(canonical["skus"], min_margin)
        if margin_risk:
            report.risks.append(margin_risk)

    for required, path in (("productType", "listing"), ("reduceType", "listing"),
                           ("serviceMobile", "listing"), ("freightTemplateId", "shipping")):
        if canonical.get(path, {}).get(required) is None:
            report.errors.append(finding(
                "shop_profile_incomplete",
                f"shop-profile 缺少抖店必填项 {path}.{required}",
                f"/{path}/{required}",
            ))


# --------------------------------------------------------------------------

def _normalize_raw_input(raw: dict) -> dict:
    """把采集端的扁平格式({title, attributes[], skus[], mainImages[], detailImages[],
    skuDimensions[], skuImages[]})统一成 1688 raw 形状(BaseInfo / PriceAndStock /
    CommodityImage.ConfigList[].List[])。已是 1688 raw 形状直接返回(直通)。

    这是脚本唯一接受两种入参的地方;extract_images / build_title /
    build_specs_and_skus / build_attributes / build_brand 内部都按 1688 raw 读,
    不动它们,避免双契约漂移。

    入参判据:顶层有 `title`/`skus`/`attributes` 而无 `BaseInfo` → 扁平格式。
    """
    if not isinstance(raw, dict):
        return raw
    if "BaseInfo" in raw and "PriceAndStock" in raw:
        return raw  # 已是 1688 raw

    if "title" not in raw or "skus" not in raw or "attributes" not in raw:
        return raw  # 既不是 1688 raw 也不是扁平格式,留给后续函数自己报错

    title = (raw.get("title") or "").strip()
    attributes = raw.get("attributes") or []
    skus = raw.get("skus") or []
    main_images = raw.get("mainImages") or []
    detail_images = raw.get("detailImages") or []
    sku_dimensions = raw.get("skuDimensions") or []
    sku_images = raw.get("skuImages") or []

    # 主图 / 详情图:扁平格式直接是 URL 列表;raw 形状是
    # {ConfigList: [{List: [url, ...]}, ...]},List 内部去重
    def to_config_list(urls):
        seen = []
        for u in urls:
            if u and u not in seen:
                seen.append(u)
        return {"ConfigList": [{"List": seen}]}

    # SkuProperties:扁平格式只有维度名(skuDimensions:["颜色","尺码"]),值要从 skus 里聚合;
    # 规格图(skuImages)按 propertyName+valueName 匹配回填
    # 扁平采集转 1688 形状时保留来源文案原貌；真正的对外文案清洗统一在
    # build_specs_and_skus 里按 product-preprocess-config.text 执行，避免这里先
    # 无条件 sanitize 导致 text.normalize=false 失效。规格图匹配键仍按清洗后的
    # 文本对齐（两侧同口径），不受展示文案策略影响。
    value_names_by_dim: dict[str, dict[str, str]] = {d: {} for d in sku_dimensions}
    for sku in skus:
        for sp in (sku.get("SkuSpec") or []):
            dim = str(sp.get("PropertyName") or "")
            val = str(sp.get("ValueName") or "")
            if dim in value_names_by_dim and val:
                value_names_by_dim[dim].setdefault(sanitize_text(val), val)

    img_url_by_dim_val: dict[tuple[str, str], str] = {}
    for img in sku_images:
        k = (sanitize_text(img.get("propertyName")), sanitize_text(img.get("valueName")))
        if k[0] and k[1] and img.get("imageUrl"):
            img_url_by_dim_val[k] = img["imageUrl"]

    sku_properties = []
    for dim in sku_dimensions:
        values = []
        dim_values = value_names_by_dim.get(dim) or {}
        for key in sorted(dim_values):
            val = dim_values[key]
            entry = {"ValueName": val}
            img_url = img_url_by_dim_val.get((sanitize_text(dim), key))
            if img_url:
                entry["ImgUrl"] = img_url
            values.append(entry)
        if values:
            sku_properties.append({"PropertyName": dim, "Values": values})

    # 防御性分流:1688 book 把'颜色/尺码'等销售属性塞进 attributes 数组;
    # 抖店 schema 里销售属性只能走 specs/spec_prices,不在 product_format_new
    # 类目 props 表里(类目只含商品属性:品牌/材质/风格)。如果 capture 同时给了
    # skuDimensions 和 attributes,前者出现过的 Label 必须从 attributes 里剔除
    # —— 不剔除的话这些项会被 resolve_attributes 当商品属性喂给 LLM,top-5
    # 全空 → 整条 source 属性不进 overlay_attrs → 落 pending「attribute_property_ids_unmapped」。
    # 修在 normalize 端而不是 capture 端,因为 1688 book 也不该承担抖店 schema 的知识。
    dim_set = {(d or "").strip() for d in sku_dimensions if d}
    redirected: list[tuple[str, str]] = []
    if dim_set:
        kept_attrs = []
        for a in attributes:
            label = (a.get("Label") or "").strip()
            if label and label in dim_set:
                redirected.append((label, (a.get("Value") or "").strip()))
                continue
            kept_attrs.append(a)
        attributes = kept_attrs

    return {
        "BaseInfo": {
            "Title": title,
            "CategoryName": "",
            "Attr": {
                "SourceAttr": [
                    {"Label": a.get("Label", ""), "Value": a.get("Value", "")}
                    for a in attributes
                ],
                # 分流记录:给 build_quality_report / 审计用。SourceAttr 里这些 Label 不再出现,
                # 实际值已由 SkuProperties 路径承载(specs 走 SkuSpec,值在 skus 里聚合)。
                "RedirectedFromAttributes": [
                    {"Label": lab, "Value": val, "Destination": "skuDimensions"}
                    for lab, val in redirected
                ],
            },
            "CommodityImage": to_config_list(main_images),
            "DetailImage": to_config_list(detail_images),
        },
        "PriceAndStock": {
            "SkuProperties": sku_properties,
            "Skus": [
                {
                    "Price": s.get("Price", 0),
                    "Quantity": s.get("Quantity", 0),
                    "SkuSpec": [
                        {"PropertyName": str(sp.get("PropertyName") or ""),
                         "ValueName": str(sp.get("ValueName") or "")}
                        for sp in (s.get("SkuSpec") or [])
                    ],
                }
                for s in skus
            ],
        },
        # 透传 — SourceID / sourceUrl 给溯源;captureMeta 给报告
        "SourceID": raw.get("offerId") or raw.get("SourceID") or "",
        "sourceUrl": raw.get("sourceUrl") or "",
        "SourceMeta": {
            "pageState": raw.get("pageState") or "product",
            "captureMethod": (raw.get("captureMeta") or {}).get("captureMethod") or "1688-offer-snatch",
            "warnings": (raw.get("captureMeta") or {}).get("warnings") or [],
        },
        **{key: raw[key] for key in ("video", "qualifications", "company", "packInfo") if key in raw},
    }


def build_canonical(
    raw,
    profile,
    limits,
    image_assets: dict[str, bytes] | None = None,
    crop_main_images: bool = True,
    preprocess_config: dict | None = None,
    crop_spec_images: bool | None = None,
    drop_platform_artifacts: bool | None = None,
):
    """raw → canonical。

    `image_assets` 给出时,图片下载、裁剪和 inspect 全在内存完成，供调用方继续
    视觉检测和上传；canonical 不保存字节或本地路径。
    """
    raw = _normalize_raw_input(raw)
    report = Report()
    # The orchestration entry point may already normalize the policy before
    # handing it here. Keep the compiled regex objects in that case instead of
    # feeding the internal-only field back through public input validation.
    preprocess_config = (
        copy.deepcopy(preprocess_config)
        if preprocess_config is not None and "compiledReplaceRules" in ((preprocess_config.get("text") or {}))
        else normalize_config(preprocess_config, profile) if preprocess_config is not None else None
    )
    if preprocess_config is not None:
        image_config = preprocess_config["images"]
        crop_main_images = bool(image_config.get("cropMain", crop_main_images))
        crop_spec_images = bool(image_config.get(
            "cropSpec", crop_main_images if crop_spec_images is None else crop_spec_images))
        drop_platform_artifacts = bool(image_config.get(
            "dropPlatformArtifacts", True if drop_platform_artifacts is None else drop_platform_artifacts))
    else:
        if crop_spec_images is None:
            crop_spec_images = crop_main_images
        if drop_platform_artifacts is None:
            drop_platform_artifacts = True

    # 防御性分流记录:capture 把销售属性(颜色/尺码)同时塞进了 attributes 和
    # skuDimensions,normalize 把它从 SourceAttr 剔除了。落一条 warning 让
    # 用户知道这些属性被分流,而不是静默丢 — 用户可能在某次迭代里意外丢了
    # 颜色/尺码的真实信息,但 skuDimensions 路径会把它带进 specs/spec_prices。
    redirected = ((raw.get("BaseInfo") or {}).get("Attr") or {}).get("RedirectedFromAttributes") or []
    if redirected:
        report.warnings.append(finding(
            "attributes_redirected_to_specs",
            f"{len(redirected)} 个 source 属性被识别为销售属性,从 attributes 分流到 specs/spec_prices: "
            + ", ".join(f"「{r['Label']}」" for r in redirected[:5])
            + (" ..." if len(redirected) > 5 else ""),
            "/attributes",
        ))

    source_id = str(raw.get("SourceID") or "").strip()
    if not source_id:
        report.errors.append(finding("source_id_missing", "缺少 SourceID，无法查重与溯源", "/source/sourceId"))

    meta = raw.get("SourceMeta") or {}
    page_state = meta.get("pageState")
    if page_state and page_state != "product":
        report.errors.append(finding(
            "page_not_product", f"采集页面状态为 {page_state}，不是商品页（可能被登录墙或风控拦截）", "/source"))

    specs, skus = build_specs_and_skus(raw, report, preprocess_config)
    drop_spec_images_if_over_total(specs, raw, limits, report, drop_platform_artifacts)
    spec_image_count = sum(
        1 for s in specs for v in (s.get("values") or []) if v.get("imageUrl")
    )
    if image_assets is not None:
        materialize_spec_images_memory(specs, image_assets, report, crop=crop_spec_images)
    images = build_images(
        raw, limits, report, image_assets, crop_main_images=crop_main_images,
        spec_image_count=spec_image_count,
        preprocess_config=preprocess_config,
        drop_platform_artifacts=drop_platform_artifacts,
    )
    video = images.get("video")
    if isinstance(video, dict):
        max_duration = limits["video_max_duration_seconds"]
        duration = video.get("durationSeconds")
        drop_reason = None
        if not isinstance(duration, (int, float)) or duration <= 0:
            drop_reason = "主图视频缺少时长（durationSeconds），无法校验抖店 60 秒上限，已跳过视频"
            report.warnings.append(finding(
                "video_duration_unknown", drop_reason, "/images/video", str(video.get("url") or "")))
        elif duration > max_duration:
            drop_reason = (f"主图视频时长 {duration:g} 秒超过抖店上限 {max_duration} 秒，"
                           f"已跳过视频（不下载、不转存、不发布）")
            report.warnings.append(finding(
                "video_too_long", drop_reason, "/images/video", f"{duration:g}s > {max_duration}s"))
        if drop_reason:
            images.pop("video", None)
            images.setdefault("removed", []).append({
                "url": video.get("url") or "",
                "reason": drop_reason,
                "detectedBy": "build_canonical",
            })
    source = {
        "platform": "1688",
        "sourceId": source_id,
        "sourceUrl": raw.get("sourceUrl") or "",
        "captureMethod": meta.get("captureMethod") or "unknown",
    }
    company = extract_company(raw)
    if company:
        source["company"] = company
    canonical = {
        "schemaVersion": 1,
        "source": source,
            "title": build_title(raw, limits, report, preprocess_config),
        "category": {
            "sourceName": ((raw.get("BaseInfo") or {}).get("CategoryName") or ""),
            "doudianLeafId": None,
            "categoryProps": [],
        },
        "brand": build_brand(raw, limits, report, profile),
        "attributes": build_attributes(raw, report),
        "images": images,
        "skus": skus,
        "qualifications": extract_qualifications(raw),
        "listing": {},
        "qualityReport": {},
    }
    if preprocess_config:
        canonical["preprocessConfig"] = audit_config(preprocess_config)
    if specs:
        canonical["specs"] = specs

    # 不写 `category_leaf_id_unmapped` pending —— 上层
    # `build_doudian_product.resolve_category` 用 LLM 决策填 doudianLeafId,
    # 在这里写就是 stale:实测 leaf_id=1000009593 已映射成功但仍然报。
    # qualifications_unchecked 代表「类目资质要求还没校验」—— 它依赖已选类目，由
    # build_doudian_product 在类目确定后按抖店类目资质快照核对并移除本 pending。
    # canonical.qualifications 里的来源资质（如 1688 的 3C 认证码）不自动等于满足
    # 类目的图片资质要求，不能据此提前放行。
    report.pending.append(finding(
        "qualifications_unchecked",
        "类目资质要求未校验（依赖已选类目，由预处理在类目确定后按抖店类目资质快照核对）；来源资质不代表类目要求的证件图已齐备",
        "/qualifications",
    ))

    for w in meta.get("warnings") or []:
        report.warnings.append(finding("capture_warning", str(w), "/source"))

    apply_profile(canonical, profile, report)
    apply_pack_info(canonical, raw, report)
    canonical["qualityReport"] = report.as_dict()
    return canonical


def main():
    parser = argparse.ArgumentParser(description="raw.json (+ shop-profile.json) → canonical.json")
    parser.add_argument("raw", help="path to raw.json")
    parser.add_argument("--profile", help="path to shop-profile.json")
    parser.add_argument("--out", help="output path (default: canonical.json beside raw.json)")
    parser.add_argument("--console-url", default=CONSOLE_URL,
                        help=f"console base URL holding the schema registry (default: {CONSOLE_URL}, $CONSOLE_URL)")
    parser.add_argument("--schema-version", type=int, default=None,
                        help="pin the canonical schema version (default: whichever is active)")
    args = parser.parse_args()

    limits = load_constraints(fetch_schema(base_url=args.console_url, version=args.schema_version))
    raw_path = Path(args.raw)
    raw = load_json(raw_path)
    profile = load_json(Path(args.profile)) if args.profile else None

    canonical = build_canonical(raw, profile, limits)
    out_path = Path(args.out) if args.out else raw_path.parent / "canonical.json"
    save_json(out_path, canonical)

    r = canonical["qualityReport"]
    print(f"→ {out_path}")
    print(f"  errors={len(r['errors'])} risks={len(r['risks'])} "
          f"warnings={len(r['warnings'])} pending={len(r['pending'])}")
    for bucket in ("errors", "risks"):
        for f in r[bucket]:
            print(f"  [{bucket[:-1]}] {f['code']}: {f['message']}")
    # Exit 1 on blocking errors so a pipeline stops here rather than carrying a
    # broken product forward. Risks and pendings do NOT block — they are for the
    # human at the form.
    return 1 if r["errors"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
