#!/usr/bin/env python3
"""Build review documents and revalidate human-edited canonical products.

Three small entry points, all pure JSON in / JSON out, used by the product
publish flow around a `review` gate:

  build    canonical + publication + preview-check output -> review envelope
  revalidate  edited canonical -> validated canonical + recomputed publication
  cancel   review decision/note -> cancelled business outcome

Revalidation deliberately does NOT re-run 1688 capture or preprocessing. It
loads the same active canonical contract, category property snapshot and rules
the preprocessor uses, checks the edit still satisfies the publish preconditions
(images were inspected, category is known), then recomputes publication.
"""
from __future__ import annotations

import copy
import json
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
PACKAGE_DIR = SCRIPT_DIR.parent
SKILL_DIR = PACKAGE_DIR
sys.path.insert(0, str(SCRIPT_DIR))
sys.path.insert(0, str(SKILL_DIR))
sys.path.insert(0, str(SKILL_DIR / "projection"))

from build_canonical import (  # noqa: E402
    CONTACT_PATTERNS,
    SUPERLATIVE_TERMS,
    doudian_char_len,
    fetch_schema,
    load_constraints,
)
from preprocess import check_brand_risk  # noqa: E402
from runtime_env import console_url  # noqa: E402
from validate_doudian_rules import load_rule_limits, validate as validate_publication  # noqa: E402
from project import publication_readiness  # noqa: E402

# Deterministic checks derived from fields a reviewer may edit (title, SKU
# prices). LLM/vision findings stay in the immutable part of qualityReport.
PREVIEW_SIDE_EFFECT = (
    "预检已向抖店上传主图/详情图/规格图/主视频到素材库；预检不会保存草稿或发布商品，"
    "但取消发布不会回滚已上传素材。"
)

DETERMINISTIC_RISK_CODES = {
    "title_truncated",
    "title_superlative",
    "title_contact_info",
    "title_brand_ip",
    "margin_below_floor",
    "price_not_marked_up",
}


def _finding_message(item, fallback="发现问题"):
    if isinstance(item, str):
        return item.strip() or fallback
    if isinstance(item, dict):
        message = item.get("message") or item.get("detail") or item.get("code")
        if isinstance(message, str) and message.strip():
            return message.strip()
        return fallback
    return fallback


def _finding_path(item, default="/"):
    if isinstance(item, dict) and isinstance(item.get("field"), str) and item["field"].strip():
        return item["field"].strip()
    return default


def _finding_label(item):
    if isinstance(item, dict):
        label = item.get("label") or item.get("name")
        if isinstance(label, str) and label.strip():
            return label.strip()
    return None


def parse_doudian_check_error(line):
    """Parse one Doudian 填写检查 row into a structured issue.

    The book captures rows like `商品标题 | 错误 | 最长不能超过30个汉字`.
    Keeping the raw text when the shape is unknown is intentional — a parser
    must never turn a real platform error into silence.
    """
    if not isinstance(line, str) or not line.strip():
        return None
    parts = [part.strip() for part in line.split("|") if part.strip()]
    label = parts[0] if parts else None
    severity = "warning"
    message_parts = parts[1:] or [line.strip()]
    if parts:
        for idx, part in enumerate(parts):
            if part in ("错误", "error"):
                severity = "error"
                message_parts = [p for i, p in enumerate(parts) if i not in (0, idx)]
                break
            if part in ("建议", "推荐", "warning", "info"):
                severity = "info" if part in ("推荐",) else "warning"
                message_parts = [p for i, p in enumerate(parts) if i not in (0, idx)]
                break
    message = "；".join(message_parts) or line.strip()
    return {
        "label": label or "抖店填写检查",
        "severity": severity,
        "source": "doudian_check",
        "message": message,
    }


def build_review(canonical, publication=None, preview=None):
    """Build the review envelope consumed by the `review` flow node."""
    if not isinstance(canonical, dict):
        raise ValueError("canonical 必须是 JSON object")
    issues = []
    report = canonical.get("qualityReport") or {}
    for bucket, severity, source in (
        ("errors", "error", "preprocess"),
        ("risks", "warning", "preprocess"),
        ("warnings", "warning", "preprocess"),
        ("pending", "warning", "preprocess"),
    ):
        for item in report.get(bucket) or []:
            issues.append({
                "path": _finding_path(item),
                **({"label": _finding_label(item)} if _finding_label(item) else {}),
                "severity": severity,
                "source": source,
                "message": _finding_message(item),
            })
    pub = publication if isinstance(publication, dict) else {}
    for message in pub.get("missingRequired") or []:
        if isinstance(message, str) and message.strip():
            issues.append({
                "path": "/publication",
                "label": "发布条件",
                "severity": "error",
                "source": "publication",
                "message": message.strip(),
            })
    preview = preview if isinstance(preview, dict) else {}
    for line in preview.get("checkErrors") or []:
        issue = parse_doudian_check_error(line)
        if issue:
            issues.append(issue)
    # Preview missingRequired is the union of publication + check errors; only
    # add entries that were neither in publication nor parsed from check rows.
    seen_messages = {issue["message"] for issue in issues}
    for message in preview.get("missingRequired") or []:
        if isinstance(message, str) and message.strip() and message.strip() not in seen_messages:
            issues.append({
                "path": "/publication",
                "label": "填报缺失",
                "severity": "error",
                "source": "doudian_preview",
                "message": message.strip(),
            })
    can_publish = pub.get("canPublish")
    can_draft = pub.get("canDraft")
    description = (
        f"预处理发布条件：可发布={bool(can_publish)}，可存草稿={bool(can_draft)}，"
        f"阻断/风险/提示 {len(issues)} 条。可修改标题、SKU 价格/库存和类目属性；"
        "类目、图片、质量报告、来源/资质与店铺配置不可修改。"
        "本步骤尚未提交，确认后会重新校验并重跑发布 book；选择发布但不满足发布条件会自动降级为草稿，"
        "提交前抖店填写检查若仍有错误也会退回落草稿。"
    )
    meta = {
        "publication": copy.deepcopy(pub),
        "preview": copy.deepcopy(preview),
        "formSnapshot": copy.deepcopy(preview.get("formSnapshot")) if isinstance(preview.get("formSnapshot"), dict) else None,
    }
    if preview:
        meta["sideEffects"] = [PREVIEW_SIDE_EFFECT]
        snapshot = preview.get("formSnapshot")
        if isinstance(snapshot, dict) and isinstance(snapshot.get("limitations"), list):
            meta["formSnapshotLimitations"] = [str(item) for item in snapshot["limitations"] if isinstance(item, str)]
    return {
        "title": "商品审阅确认",
        "description": description,
        "document": copy.deepcopy(canonical),
        "issues": issues,
        "allowedActions": ["publish", "draft", "cancel"],
        "meta": meta,
    }


def _image_detection_complete(canonical):
    images = canonical.get("images") or {}
    pairs = []
    for role in ("main", "detail"):
        for image in images.get(role) or []:
            if isinstance(image, dict):
                pairs.append(image)
    if not pairs:
        return False, "商品没有主图或详情图，无法确认检测状态"
    for index, image in enumerate(pairs):
        if image.get("checked") is not True:
            return False, f"第 {index + 1} 张图片未通过检测检查（checked != true），请先重新预处理或移除该图片"
    return True, None


def validate_attributes(canonical, leaf_props):
    """Validate edited attributes against the leaf category property/options table.

    Unmapped source attributes (`doudianPropertyId` null) do not project to the
    publish form and are left alone. For mapped attributes, the property id must
    belong to this category, must not be duplicated, and any non-empty mapped
    values must match the property's declared options (or be non-empty free text
    for option-less properties). Empty `doudianValues` are allowed because they
    represent source values that were not mapped; required ones are reported by
    publication readiness instead.
    """
    props = leaf_props.get("props") or []
    by_id = {str(prop.get("id")): prop for prop in props if prop.get("id") is not None}
    attributes = canonical.get("attributes") or []
    if not isinstance(attributes, list):
        raise ValueError("canonical.attributes 必须是数组")
    seen = set()
    for index, attr in enumerate(attributes):
        if not isinstance(attr, dict):
            raise ValueError(f"canonical.attributes[{index}] 必须是对象")
        pid = attr.get("doudianPropertyId")
        if pid is None:
            continue
        key = str(pid)
        prop = by_id.get(key)
        if prop is None:
            raise ValueError(
                f"canonical.attributes[{index}].doudianPropertyId={pid} 不属于类目「{leaf_props.get('name', '?')}」"
            )
        if key in seen:
            raise ValueError(f"canonical.attributes 重复映射了属性 propertyId={pid}")
        seen.add(key)
        values = attr.get("doudianValues") or []
        if not isinstance(values, list):
            raise ValueError(f"canonical.attributes[{index}].doudianValues 必须是数组")
        options = prop.get("options") or []
        if options:
            by_option_id = {
                str(opt[0]): opt
                for opt in options
                if isinstance(opt, (list, tuple)) and len(opt) >= 2
            }
            seen_value_ids = set()
            for vi, value in enumerate(values):
                if not isinstance(value, dict):
                    raise ValueError(f"canonical.attributes[{index}].doudianValues[{vi}] 必须是对象")
                if value.get("diyType") == 1:
                    raise ValueError(
                        f"属性「{prop.get('name') or pid}」是枚举属性，不能使用自定义文本值 diyType=1"
                    )
                value_id = value.get("valueId")
                if value_id is None or str(value_id) not in by_option_id:
                    raise ValueError(
                        f"属性「{prop.get('name') or pid}」的 valueId={value_id!r} 不在类目候选中"
                    )
                if str(value_id) in seen_value_ids:
                    raise ValueError(f"属性「{prop.get('name') or pid}」重复选择了 valueId={value_id}")
                seen_value_ids.add(str(value_id))
                option_name = str(by_option_id[str(value_id)][1])
                if value.get("name") is not None and str(value.get("name")) != option_name:
                    raise ValueError(
                        f"属性「{prop.get('name') or pid}」的值名「{value.get('name')}」与 valueId={value_id} "
                        f"的候选名「{option_name}」不一致"
                    )
        else:
            seen_names = set()
            for vi, value in enumerate(values):
                if not isinstance(value, dict):
                    raise ValueError(f"canonical.attributes[{index}].doudianValues[{vi}] 必须是对象")
                name = str(value.get("name") or "").strip()
                if not name:
                    raise ValueError(f"属性「{prop.get('name') or pid}」的自由文本值不能为空")
                if name in seen_names:
                    raise ValueError(f"属性「{prop.get('name') or pid}」重复填写了自由文本值「{name}」")
                seen_names.add(name)


def validate_skus(canonical):
    """Check SKUs are non-empty, priced/stocked and reference declared specs."""
    specs = canonical.get("specs") or []
    if not isinstance(specs, list):
        raise ValueError("canonical.specs 必须是数组")
    spec_values = {}
    for si, spec in enumerate(specs):
        if not isinstance(spec, dict) or not isinstance(spec.get("name"), str) or not spec["name"].strip():
            raise ValueError(f"canonical.specs[{si}] 缺少规格名")
        name = spec["name"].strip()
        if name in spec_values:
            raise ValueError(f"canonical.specs 规格名重复：{name}")
        values = spec.get("values") or []
        if not isinstance(values, list) or not values:
            raise ValueError(f"canonical.specs[{si}] 至少需要一个规格值")
        allowed = set()
        for vi, value in enumerate(values):
            if not isinstance(value, dict) or not isinstance(value.get("value"), str) or not value["value"].strip():
                raise ValueError(f"canonical.specs[{si}].values[{vi}] 缺少规格值")
            if value["value"] in allowed:
                raise ValueError(f"canonical.specs[{si}] 规格值重复：{value['value']}")
            allowed.add(value["value"])
        spec_values[name] = allowed

    skus = canonical.get("skus")
    if not isinstance(skus, list) or not skus:
        raise ValueError("canonical.skus 不能为空：没有可售 SKU 无法发布或存草稿")
    for index, sku in enumerate(skus):
        if not isinstance(sku, dict):
            raise ValueError(f"canonical.skus[{index}] 必须是对象")
        price = sku.get("price")
        if isinstance(price, bool) or not isinstance(price, (int, float)) or price <= 0:
            raise ValueError(f"canonical.skus[{index}].price 必须大于 0")
        stock = sku.get("stock")
        if isinstance(stock, bool) or not isinstance(stock, int) or stock < 0:
            raise ValueError(f"canonical.skus[{index}].stock 必须是非负整数")
        sku_specs = sku.get("specs") or []
        if not isinstance(sku_specs, list):
            raise ValueError(f"canonical.skus[{index}].specs 必须是数组")
        seen_pairs = set()
        seen_dims = set()
        for sp in sku_specs:
            if not isinstance(sp, dict):
                raise ValueError(f"canonical.skus[{index}].specs 项必须是对象")
            name = str(sp.get("name") or "")
            value = str(sp.get("value") or "")
            if name not in spec_values:
                raise ValueError(f"canonical.skus[{index}] 引用了未声明规格维度「{name}」")
            if value not in spec_values[name]:
                raise ValueError(f"canonical.skus[{index}] 规格维度「{name}」的值「{value}」不在 specs 中")
            pair = (name, value)
            if pair in seen_pairs:
                raise ValueError(f"canonical.skus[{index}] 重复引用规格「{name}={value}」")
            seen_pairs.add(pair)
            seen_dims.add(name)
        if spec_values and seen_dims != set(spec_values):
            missing_dims = sorted(set(spec_values) - seen_dims)
            raise ValueError(f"canonical.skus[{index}] 缺少规格维度：{', '.join(missing_dims)}")

    if spec_values:
        expected = 1
        for values in spec_values.values():
            expected *= len(values)
        if len(skus) != expected:
            raise ValueError(f"SKU 数 {len(skus)} 与规格组合数 {expected} 不一致")


def _risk_key(item):
    return (item.get("code"), str(item.get("evidence") or ""))


def recompute_deterministic_risks(canonical, limits):
    """Recompute deterministic text/margin risks after review edits.

    Only checks whose inputs a reviewer may edit live here (title and SKU
    prices; `/images`, `/pricing`, `/preprocessConfig` are immutable). LLM and
    vision findings stay in the original qualityReport. Stale deterministic
    findings are replaced with current ones, and findings whose (code, evidence)
    is not in the original report are returned so revalidate can block publish
    (draft remains available).
    """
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
    title_obj = canonical.get("title") or {}
    title = (title_obj.get("text") or "").strip() if isinstance(title_obj, dict) else ""
    if title:
        length = doudian_char_len(title)
        title_max = limits.get("title_max")
        if isinstance(title_max, int) and length > title_max:
            current.append({
                "code": "title_truncated",
                "message": f"标题按抖店口径为 {length} 字符，超出上限 {title_max}，需人工改写",
                "field": "/title/text",
                "evidence": f"长度 {length} > {title_max}",
            })
        hits = [term for term in SUPERLATIVE_TERMS if term in title]
        if hits:
            current.append({
                "code": "title_superlative",
                "message": f"标题含广告法绝对化用语 {hits}，需改写后才能上架",
                "field": "/title/text",
                "evidence": "、".join(hits),
            })
        for pattern, desc in CONTACT_PATTERNS:
            match = pattern.search(title)
            if match:
                current.append({
                    "code": "title_contact_info",
                    "message": f"标题含{desc}",
                    "field": "/title/text",
                    "evidence": match.group(0),
                })
        brand_hits = check_brand_risk(title)
        if brand_hits:
            current.append({
                "code": "title_brand_ip",
                "message": f"标题含品牌/IP 词 {brand_hits}，需确认授权",
                "field": "/title/text",
                "evidence": "、".join(brand_hits),
            })
    skus = [sku for sku in (canonical.get("skus") or []) if isinstance(sku, dict)]
    pricing_cfg = (((canonical.get("preprocessConfig") or {}).get("effective") or {}).get("pricing") or {})
    min_margin = pricing_cfg.get("minMarginYuan")
    if isinstance(min_margin, (int, float)) and not isinstance(min_margin, bool):
        thin_indexes = []
        for index, sku in enumerate(skus):
            price = sku.get("price")
            source = sku.get("sourcePrice")
            if isinstance(price, (int, float)) and isinstance(source, (int, float)) and price - source < min_margin:
                thin_indexes.append(index)
        if thin_indexes:
            current.append({
                "code": "margin_below_floor",
                "message": f"{len(thin_indexes)} 个 SKU 加价后毛利低于下限 {min_margin:g} 元",
                "field": "/pricing",
                "evidence": f"skus={thin_indexes}",
            })
    if skus and all(
        isinstance(sku.get("price"), (int, float))
        and isinstance(sku.get("sourcePrice"), (int, float))
        and sku["price"] <= sku["sourcePrice"]
        for sku in skus
    ):
        current.append({
            "code": "price_not_marked_up",
            "message": f"{len(skus)} 个 SKU 的售价仍不高于来源采购价，按此上架即零毛利或亏损",
            "field": "/pricing",
            "evidence": "all_skus",
        })
    # Deduplicate current findings by key while preserving order.
    deduped_current = []
    seen_current = set()
    for item in current:
        key = _risk_key(item)
        if key not in seen_current:
            seen_current.add(key)
            deduped_current.append(item)
    report["risks"] = kept + deduped_current
    canonical["qualityReport"] = report
    return [item for item in deduped_current if _risk_key(item) not in old_keys]


def revalidate_canonical(canonical, *, decision="publish", schema=None, props_by_leaf=None, base_url=None,
                         tree_path=None, props_path=None):
    """Validate an edited canonical, recompute publication and choose mode.

    `decision` is the reviewer's choice (`publish` or `draft`). A publish choice
    is honoured only when `publication.canPublish` is true; otherwise it is
    downgraded to `draft` with an explicit reason (draft still requires
    `publication.canDraft`). Returns
    `{canonical, publication, mode, downgraded, validation}`.
    """
    if decision not in ("publish", "draft"):
        raise ValueError("decision 必须是 publish 或 draft")
    if not isinstance(canonical, dict):
        raise ValueError("编辑后的文档必须是 canonical JSON object")
    canonical = copy.deepcopy(canonical)
    category = canonical.get("category")
    if not isinstance(category, dict):
        raise ValueError("canonical.category 缺失")
    leaf_id = category.get("doudianLeafId")
    if isinstance(leaf_id, bool) or not isinstance(leaf_id, int) or leaf_id <= 0:
        raise ValueError("canonical.category.doudianLeafId 必须是正整数")
    category_props_path = category.get("categoryProps")
    if not isinstance(category_props_path, list) or not category_props_path:
        raise ValueError("canonical.category.categoryProps 缺失，无法重算发布条件")

    if props_by_leaf is None:
        from build_doudian_product import DEFAULT_PROPS, DEFAULT_TREE, load_category_indexes

        tree = Path(tree_path) if tree_path else Path(DEFAULT_TREE)
        props = Path(props_path) if props_path else Path(DEFAULT_PROPS)
        _leaves, props_by_leaf, _tree_roots = load_category_indexes(tree, props)
    leaf_props = props_by_leaf.get(str(leaf_id))
    if not isinstance(leaf_props, dict):
        raise ValueError(f"类目属性快照里没有类目 {leaf_id}，无法重算发布条件")
    if schema is None:
        schema = fetch_schema(base_url=base_url or console_url())
    limits = {**load_constraints(schema), **load_rule_limits(schema)}

    detection_complete, image_error = _image_detection_complete(canonical)
    if image_error:
        raise ValueError(image_error)

    validate_attributes(canonical, leaf_props)
    validate_skus(canonical)
    new_risks = recompute_deterministic_risks(canonical, limits)

    validation = validate_publication(canonical, limits, props_by_leaf, leaf_id)
    publication = publication_readiness(
        canonical,
        leaf_props,
        validation,
        detection_complete=detection_complete,
    )
    if new_risks:
        publication = copy.deepcopy(publication)
        publication["canPublish"] = False
        missing = list(publication.get("missingRequired") or [])
        for risk in new_risks:
            message = f"审阅修改引入新风险：{_finding_message(risk)}"
            if message not in missing:
                missing.append(message)
        publication["missingRequired"] = missing
    validation = {**validation, "newRisks": new_risks}

    downgraded = False
    if decision == "publish" and publication.get("canPublish") is True:
        mode = "publish"
    elif publication.get("canDraft") is True:
        mode = "draft"
        if decision == "publish":
            downgraded = True
            publication = copy.deepcopy(publication)
            publication["canPublish"] = False
            reason = "审阅选择发布但未通过重新校验，已降级为草稿"
            missing = list(publication.get("missingRequired") or [])
            if reason not in missing:
                missing.insert(0, reason)
            publication["missingRequired"] = missing
    else:
        missing = "；".join(publication.get("missingRequired") or []) or "不满足存草稿条件"
        raise ValueError(f"编辑后的商品不满足存草稿条件：{missing}")

    return {
        "canonical": copy.deepcopy(canonical),
        "publication": publication,
        "mode": mode,
        "downgraded": downgraded,
        "validation": validation,
    }


def cancel_outcome(note=None):
    reason = "人工审阅取消发布"
    if isinstance(note, str) and note.strip():
        reason += f"：{note.strip()}"
    reason += "（预检未保存草稿或发布；已上传到抖店素材库的图片/视频不会自动删除）"
    return {
        "status": "cancelled",
        "label": "已取消",
        "level": "info",
        "reason": reason,
        "missingRequired": [],
    }


def _dispatch(action, request):
    if action == "build":
        return build_review(request.get("canonical"), request.get("publication"), request.get("preview"))
    if action == "revalidate":
        document = request.get("document")
        return revalidate_canonical(document, decision=request.get("decision", "publish"))
    if action == "cancel":
        return cancel_outcome(request.get("note"))
    raise ValueError(f"未知动作: {action!r}（支持 build / revalidate / cancel）")


def main():
    action = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        raw = sys.stdin.read()
        request = json.loads(raw) if raw.strip() else {}
        if not isinstance(request, dict):
            raise ValueError("stdin 顶层必须是 JSON object")
        output = _dispatch(action, request)
    except Exception as exc:
        print(f"审阅流水线失败: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(output, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
