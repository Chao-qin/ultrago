import copy
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT))

from review_pipeline import (  # noqa: E402
    build_review,
    cancel_outcome,
    parse_doudian_check_error,
    revalidate_canonical,
)

SCHEMA_FIXTURE = json.loads((ROOT / "canonical.schema.json").read_text("utf-8"))
PROPS = {
    "1000003442": {"name": "钥匙扣", "path": "服装/服装配饰/钥匙扣", "props": []},
}


def canonical():
    return {
        "schemaVersion": 1,
        "title": {"text": "可爱毛绒玩偶挂件礼物"},
        "category": {
            "doudianLeafId": 1000003442,
            "categoryProps": [{"id": 1, "name": "品牌", "ui": "select", "required": True}],
        },
        "images": {
            "main": [{"url": "https://e.com/m1.jpg", "checked": True}],
            "detail": [{"url": "https://e.com/d1.jpg", "checked": True}],
            "removed": [],
        },
        "specs": [{"name": "颜色", "values": [{"value": "红", "imageUrl": "https://e.com/s1.jpg"}]}],
        "skus": [{"specs": [{"name": "颜色", "value": "红"}], "price": 14.5, "stock": 1}],
        "attributes": [],
    }


class ReviewBuildTests(unittest.TestCase):
    def test_build_review_collects_preprocess_publication_and_doudian_issues(self):
        doc = canonical()
        doc["qualityReport"] = {
            "errors": [{"code": "bad", "message": "数据错误", "field": "/skus"}],
            "risks": [{"code": "risk", "message": "疑似风险", "field": "/title/text"}],
            "warnings": [{"code": "warn", "message": "提示", "field": "/images"}],
            "pending": [],
        }
        publication = {"canPublish": False, "canDraft": True, "missingRequired": ["资质缺失"]}
        preview = {
            "checkErrors": ["CCC证书编号 | 错误 | 该项为必填，请输入", "商品标题 | 建议 | 可以更短"],
            "missingRequired": ["资质缺失", "CCC证书编号 | 错误 | 该项为必填，请输入"],
            "formSnapshot": {"url": "https://fxg.jinritemai.com/ffa/g/create", "title": "t", "fields": [], "capturedAt": "now"},
        }
        review = build_review(doc, publication, preview)
        self.assertEqual(review["document"], doc)
        self.assertEqual(review["allowedActions"], ["publish", "draft", "cancel"])
        messages = [issue["message"] for issue in review["issues"]]
        self.assertIn("数据错误", messages)
        self.assertIn("资质缺失", messages)
        self.assertIn("该项为必填，请输入", messages)
        # preview.missingRequired must not duplicate already captured rows.
        self.assertEqual(messages.count("资质缺失"), 1)
        self.assertEqual(review["meta"]["preview"]["formSnapshot"]["title"], "t")

    def test_parse_check_error_keeps_unknown_shape_as_warning(self):
        parsed = parse_doudian_check_error("随便一段没有分隔符的话")
        self.assertEqual(parsed["severity"], "warning")
        self.assertEqual(parsed["message"], "随便一段没有分隔符的话")


class RevalidateTests(unittest.TestCase):
    def test_revalidate_recomputes_publication_for_valid_edit(self):
        doc = canonical()
        doc["title"]["text"] = "人工修改后的合法标题"
        result = revalidate_canonical(doc, schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        self.assertEqual(result["canonical"]["title"]["text"], "人工修改后的合法标题")
        self.assertTrue(result["publication"]["canDraft"])
        self.assertIn("validation", result)
        self.assertTrue(result["publication"]["canPublish"])

    def test_revalidate_recomputes_publication_for_invalid_edit(self):
        doc = canonical()
        doc["title"]["text"] = "超长" * 40
        result = revalidate_canonical(doc, schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        self.assertFalse(result["publication"]["canPublish"])
        self.assertTrue(result["publication"]["missingRequired"])

    def test_revalidate_rejects_unsafe_or_empty_edits(self):
        doc = canonical()
        doc["skus"][0]["price"] = 0
        with self.assertRaises(ValueError):
            revalidate_canonical(doc, schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        doc = canonical()
        doc["skus"] = []
        with self.assertRaises(ValueError):
            revalidate_canonical(doc, schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        doc = canonical()
        doc["images"]["main"][0]["checked"] = False
        with self.assertRaises(ValueError):
            revalidate_canonical(doc, schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        doc = canonical()
        doc["category"]["doudianLeafId"] = 0
        with self.assertRaises(ValueError):
            revalidate_canonical(doc, schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)

    def test_cancel_outcome(self):
        outcome = cancel_outcome("先核对一下")
        self.assertEqual(outcome["status"], "cancelled")
        self.assertIn("先核对一下", outcome["reason"])
        self.assertEqual(outcome["missingRequired"], [])


if __name__ == "__main__":
    unittest.main()
