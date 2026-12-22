#!/usr/bin/env python3
"""Apply operator-entered attributes to a preprocessed product.

The product-preprocess flow pauses at a `manual` node when the category's
required attributes are missing. That node's submitted values arrive here
together with the original preprocessing result; this script writes them into
the canonical attributes, re-projects (without re-running any model), and
recomputes the publication decision so the flow can route the product onward.

stdin:  {"product": <preprocess output>, "values": {"<attribute name>": "<value>"}}
stdout: same envelope shape as preprocess_wrapper (canonical/publication/outcome)
"""
from __future__ import annotations

import copy
import json
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
PACKAGE_DIR = SCRIPT_DIR.parent
SKILL_ROOT = PACKAGE_DIR
sys.path.insert(0, str(SCRIPT_DIR))
sys.path.insert(0, str(PACKAGE_DIR))
sys.path.insert(0, str(SKILL_ROOT / "projection"))

from build_canonical import fetch_schema, load_constraints  # noqa: E402
from category_capture import load_props_capture  # noqa: E402
from preprocess_wrapper import build_output  # noqa: E402
from project import project, publication_readiness, verdict  # noqa: E402
from edit import apply_decisions  # noqa: E402
from validate_doudian_rules import load_rule_limits, validate as validate_publication  # noqa: E402

REPO_ROOT = PACKAGE_DIR.parent.parent.parent
DEFAULT_PROPS = REPO_ROOT / "reports" / "doudian-category-properties.json"


def decode_request(raw_input):
    try:
        request = json.loads(raw_input)
    except json.JSONDecodeError as exc:
        raise ValueError(f"stdin 不是合法 JSON: {exc}") from exc
    if not isinstance(request, dict):
        raise ValueError("stdin 顶层必须是 JSON object")
    unknown = set(request) - {"product", "values"}
    if unknown:
        raise ValueError(f"入参含未知字段: {', '.join(sorted(unknown))}")
    product = request.get("product")
    if not isinstance(product, dict):
        raise ValueError("入参必须包含 object 类型的 product")
    canonical = product.get("canonical")
    if not isinstance(canonical, dict) or not canonical:
        raise ValueError("product 必须包含非空的 canonical 对象")
    values = request.get("values")
    if values is None:
        values = {}
    if not isinstance(values, dict):
        raise ValueError("values 必须是 JSON object")
    return {"product": product, "values": values}


def _detection_complete(canonical, publication):
    """Whether image/copy detection actually ran for this product.

    New preprocess output carries the flag explicitly. Older output (or a
    hand-fed product) falls back to reading the canonical markers: every image
    is either marked checked or has a recorded risk finding, and there is at
    least one image to check. Anything else is not a completed check."""
    if isinstance(publication, dict) and isinstance(publication.get("detectionComplete"), bool):
        return publication["detectionComplete"]
    images = canonical.get("images") or {}
    flagged = {
        finding.get("field")
        for finding in (canonical.get("qualityReport") or {}).get("risks") or []
        if isinstance(finding, dict)
    }
    total = 0
    for role in ("main", "detail"):
        for index, image in enumerate(images.get(role) or []):
            total += 1
            if not (isinstance(image, dict) and image.get("checked")) and f"/images/{role}/{index}" not in flagged:
                return False
    return total > 0


def apply_manual_values(product, values, *, props_by_leaf=None, schema=None, console_url=None, props_path=DEFAULT_PROPS):
    canonical = product.get("canonical")
    leaf_id = (canonical.get("category") or {}).get("doudianLeafId")
    if props_by_leaf is None:
        props_by_leaf = load_props_capture(props_path) if leaf_id is not None else {}
    leaf_props = props_by_leaf.get(str(leaf_id)) if leaf_id is not None else None

    decisions = []
    for name, raw in values.items():
        items = raw if isinstance(raw, list) else [raw]
        cleaned = [str(item).strip() for item in items if item is not None and str(item).strip()]
        if cleaned:
            decisions.append({"op": "set_attribute", "name": str(name), "values": cleaned})

    edited, _accepted, rejected = apply_decisions(copy.deepcopy(canonical), decisions, leaf_props)
    if rejected:
        reasons = "；".join(f"{item.get('name')}: {item.get('rejected')}" for item in rejected)
        raise ValueError(f"人工填写被拒：{reasons}")

    # The previous missing-attribute findings describe the OLD canonical; drop
    # them before re-projecting so a filled attribute stops being reported.
    report = edited.setdefault("qualityReport", {"errors": [], "risks": [], "warnings": [], "pending": []})
    report["pending"] = [
        item for item in (report.get("pending") or [])
        if (item or {}).get("code") != "missing_required_attribute"
    ]
    reprojected = project(edited, leaf_props, [])

    if schema is None:
        schema = fetch_schema(base_url=console_url) if console_url else fetch_schema()
    limits = {**load_constraints(schema), **load_rule_limits(schema)}
    validation = validate_publication(reprojected, limits, props_by_leaf, leaf_id)
    publication = publication_readiness(
        reprojected,
        leaf_props,
        validation,
        detection_complete=_detection_complete(reprojected, product.get("publication")),
    )
    result = {
        "canonical": reprojected,
        "publication": publication,
        "projection_verdict": verdict(reprojected),
        "projection_error": None,
    }
    return build_output(result)


def main():
    try:
        request = decode_request(sys.stdin.read())
        output = apply_manual_values(request["product"], request["values"])
    except Exception as exc:  # noqa: BLE001 — every failure is a readable stderr line
        print(f"应用人工填写失败: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(output, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
