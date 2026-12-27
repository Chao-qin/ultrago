#!/usr/bin/env python3
"""Build review documents and revalidate human-edited canonical products.

Three small entry points, all pure JSON in / JSON out, used by the product
publish flow around a `review` gate:

  build    canonical + publication + preview-check output -> review envelope
  prepare  reviewMode + canonical + publication -> normalized policy + auto decision
  gate     review envelope + reviewMode + publication -> pause flag + auto decision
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

from build_canonical import fetch_schema, load_constraints  # noqa: E402
from risk_checks import recompute_quality_risks  # noqa: E402
from runtime_env import console_url  # noqa: E402
from validate_doudian_rules import load_rule_limits, validate as validate_publication  # noqa: E402
from project import publication_readiness  # noqa: E402

PREVIEW_SIDE_EFFECT = (
    "预检已向抖店上传主图/详情图/规格图/主视频到素材库；预检不会保存草稿或发布商品，"
    "但取消发布不会回滚已上传素材。"
)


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


def review_fields(canonical):
    schema = json.loads((Path(__file__).resolve().parents[1] / "canonical.schema.json").read_text("utf-8"))
    properties = schema["properties"]
    fields = [{
        "name": "/title/text",
        "required": True,
        "schema": {**properties["title"]["properties"]["text"], "title": "商品标题"},
    }]
    sku_properties = properties["skus"]["items"]["properties"]
    for index, sku in enumerate(canonical.get("skus") or []):
        specs = " / ".join(item["value"] for item in sku.get("specs") or [] if item.get("value"))
        label = specs or f"SKU {index + 1}"
        for key, title in (("price", "售价（元）"), ("stock", "库存")):
            fields.append({
                "name": f"/skus/{index}/{key}",
                "required": True,
                "schema": {**sku_properties[key], "title": f"{label} · {title}"},
            })
    fields.append({
        "name": "/attributes",
        "schema": {**properties["attributes"], "title": "类目属性"},
    })
    return fields


def build_review(canonical, publication=None, preview=None, title=None, description=None):
    """Build the review envelope consumed by the `review` flow node.

    `title` / `description` let one shared review subflow present the first
    review and the late platform-check review with their own copy without
    duplicating nodes.
    """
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
    seen_messages = {issue["message"] for issue in issues}
    for line in preview.get("checkErrors") or []:
        issue = parse_doudian_check_error(line)
        if issue:
            issues.append(issue)
            # Preview also includes the original row, with its label and severity.
            seen_messages.update((line.strip(), issue["message"]))
    for message in preview.get("missingRequired") or []:
        if isinstance(message, str) and message.strip() and message.strip() not in seen_messages:
            issues.append({
                "path": "/publication",
                "label": "填报缺失",
                "severity": "error",
                "source": "doudian_preview",
                "message": message.strip(),
            })
            seen_messages.add(message.strip())
    can_publish = pub.get("canPublish")
    can_draft = pub.get("canDraft")
    generated_description = (
        f"预处理发布条件：可发布={bool(can_publish)}，可存草稿={bool(can_draft)}，"
        f"阻断、风险和提示共 {len(issues)} 条。可以修改下方列出的字段。"
        "继续发布前会校验当前内容。仅保存草稿时请选择「保存草稿」。"
        "提交前抖店检查发现新问题时可以再次补填。"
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
    envelope_title = title.strip() if isinstance(title, str) and title.strip() else "商品审阅确认"
    envelope_description = description.strip() if isinstance(description, str) and description.strip() else generated_description
    return {
        "title": envelope_title,
        "description": envelope_description,
        "document": copy.deepcopy(canonical),
        "fields": review_fields(canonical),
        "issues": issues,
        "allowedActions": ["publish", "draft", "cancel"],
        "meta": meta,
    }


def _image_detection_complete(canonical):
    images = canonical.get("images") or {}
    pairs = []
    for role in ("main", "detail"):
        for index, image in enumerate(images.get(role) or []):
            if isinstance(image, dict):
                pairs.append((role, index, image))
    if not pairs:
        return False, "商品没有主图或详情图，无法确认检测状态"
    report = canonical.get("qualityReport") or {}
    flagged_paths = {
        item.get("field")
        for item in (report.get("risks") or [])
        if isinstance(item, dict) and isinstance(item.get("field"), str)
    }
    for role, index, image in pairs:
        if image.get("checked") is True:
            continue
        path = f"/images/{role}/{index}"
        # Preprocessing leaves checked=false for images that produced a finding
        # (the risk is recorded at the same field). Those images WERE inspected;
        # only an unchecked image with no recorded finding is an unknown state.
        if path in flagged_paths:
            continue
        return False, (
            f"canonical.images.{role}[{index}] 未检测（checked != true 且 qualityReport 无对应风险记录），"
            "请先重新预处理或移除该图片"
        )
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


def validate_review_document(canonical, *, props_by_leaf=None, tree_path=None, props_path=None):
    """Check field semantics before accepting the review. This does not call the platform."""
    if not isinstance(canonical, dict):
        raise ValueError("编辑后的文档必须是 canonical JSON object")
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
    detection_complete, image_error = _image_detection_complete(canonical)
    if image_error:
        raise ValueError(image_error)

    validate_attributes(canonical, leaf_props)
    validate_skus(canonical)
    return leaf_id, props_by_leaf, leaf_props, detection_complete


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
    leaf_id, props_by_leaf, leaf_props, detection_complete = validate_review_document(
        canonical, props_by_leaf=props_by_leaf, tree_path=tree_path, props_path=props_path,
    )
    canonical = copy.deepcopy(canonical)
    if schema is None:
        schema = fetch_schema(base_url=base_url or console_url())
    limits = {**load_constraints(schema), **load_rule_limits(schema)}
    new_risks = recompute_quality_risks(canonical, limits)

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


REVIEW_MODES = ("always", "onIssues", "off")


def prepare_review_policy(request):
    """Normalize the flow's review mode and compute the auto landing decision.

    `off` skips preview + review entirely, so the flow needs a landing decision
    before any browser work. This is the single place that maps publication
    eligibility to that automatic decision.
    """
    review_mode = request.get("reviewMode") or "always"
    if review_mode not in REVIEW_MODES:
        raise ValueError(f"reviewMode 必须是以下之一：{', '.join(REVIEW_MODES)}")
    canonical = request.get("canonical")
    publication = request.get("publication")
    outcome = request.get("outcome")
    if not isinstance(canonical, dict):
        raise ValueError("canonical 必须是 JSON object")
    if not isinstance(publication, dict):
        raise ValueError("publication 必须是 JSON object")
    if not isinstance(outcome, dict):
        raise ValueError("outcome 必须是 JSON object")
    decision = "publish" if publication.get("canPublish") is True else "draft"
    return {
        "reviewMode": review_mode,
        "document": copy.deepcopy(canonical),
        "publication": copy.deepcopy(publication),
        "outcome": copy.deepcopy(outcome),
        "decision": decision,
    }


def gate_review(request):
    """Decide whether a built review envelope must pause for a human.

    `always` always pauses; `onIssues` pauses when the envelope has any issues
    (error, warning or pending); `off` never pauses. The auto decision is only
    consumed when the flow routes past the review node.
    """
    envelope = request.get("envelope")
    if not isinstance(envelope, dict):
        raise ValueError("envelope 必须是 JSON object")
    review_mode = request.get("reviewMode") or "always"
    if review_mode not in REVIEW_MODES:
        raise ValueError(f"reviewMode 必须是以下之一：{', '.join(REVIEW_MODES)}")
    publication = request.get("publication") or (envelope.get("meta") or {}).get("publication") or {}
    decision = "publish" if isinstance(publication, dict) and publication.get("canPublish") is True else "draft"
    issues = envelope.get("issues")
    issue_count = len(issues) if isinstance(issues, list) else 0
    pause = review_mode == "always" or (review_mode == "onIssues" and issue_count > 0)
    return {
        **envelope,
        "reviewMode": review_mode,
        "pause": pause,
        "decision": decision,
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
        return build_review(
            request.get("canonical"),
            request.get("publication"),
            request.get("preview"),
            title=request.get("title"),
            description=request.get("description"),
        )
    if action == "revalidate":
        document = request.get("document")
        result = revalidate_canonical(document, decision=request.get("decision", "publish"))
        result["checkErrorPolicy"] = "draft" if request.get("reviewMode") == "off" else "review"
        if result["downgraded"]:
            missing = result["publication"]["missingRequired"][1:]
            return {**result, "ok": False, "message": "；".join(missing) or "当前数据仅满足存草稿条件"}
        return {**result, "ok": True}
    if action == "cancel":
        return cancel_outcome(request.get("note"))
    if action == "prepare":
        return prepare_review_policy(request)
    if action == "gate":
        return gate_review(request)
    raise ValueError(f"未知动作: {action!r}（支持 build / prepare / gate / revalidate / cancel）")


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
