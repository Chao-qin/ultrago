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

from build_canonical import fetch_schema, load_constraints  # noqa: E402
from runtime_env import console_url  # noqa: E402
from validate_doudian_rules import load_rule_limits, validate as validate_publication  # noqa: E402
from project import publication_readiness  # noqa: E402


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
        f"阻断/风险/提示 {len(issues)} 条。可直接修改下方数据；"
        "本步骤尚未提交，确认后会重新校验并重跑发布 book。"
    )
    return {
        "title": "商品审阅确认",
        "description": description,
        "document": copy.deepcopy(canonical),
        "issues": issues,
        "allowedActions": ["publish", "draft", "cancel"],
        "meta": {
            "publication": copy.deepcopy(pub),
            "preview": copy.deepcopy(preview),
            "formSnapshot": copy.deepcopy(preview.get("formSnapshot")) if isinstance(preview.get("formSnapshot"), dict) else None,
        },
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


def revalidate_canonical(canonical, *, schema=None, props_by_leaf=None, base_url=None,
                         tree_path=None, props_path=None):
    """Validate an edited canonical and recompute `publication`.

    Returns `{canonical, publication, validation}`. Raises ValueError for edits
    that cannot be safely published through the publish book alone.
    """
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
    if schema is None:
        schema = fetch_schema(base_url=base_url or console_url())
    limits = {**load_constraints(schema), **load_rule_limits(schema)}

    detection_complete, image_error = _image_detection_complete(canonical)
    if image_error:
        raise ValueError(image_error)

    # Reject edits that remove the minimum contractual shape needed to save a
    # draft. The review node validates the full canonical schema at submit; this
    # is the business-rule half that schema cannot express.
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

    validation = validate_publication(canonical, limits, props_by_leaf, leaf_id)
    publication = publication_readiness(
        canonical,
        leaf_props,
        validation,
        detection_complete=detection_complete,
    )
    return {
        "canonical": copy.deepcopy(canonical),
        "publication": publication,
        "validation": validation,
    }


def cancel_outcome(note=None):
    reason = "人工审阅取消发布"
    if isinstance(note, str) and note.strip():
        reason += f"：{note.strip()}"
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
        return revalidate_canonical(document)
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
