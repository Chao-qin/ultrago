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
    gate_review,
    parse_doudian_check_error,
    prepare_review_policy,
    revalidate_canonical,
)

SCHEMA_FIXTURE = json.loads((ROOT / "canonical.schema.json").read_text("utf-8"))
PROPS = {
    "1000003442": {
        "name": "钥匙扣",
        "path": "服装/服装配饰/钥匙扣",
        "props": [
            {"id": "2108", "name": "玩具类型", "required": False, "hidden": False, "options": [["1", "A"], ["2", "B"]]},
            {"id": "2685", "name": "生产企业名称", "required": False, "hidden": False, "options": []},
        ],
    },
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
        "qualityReport": {"errors": [], "risks": [], "warnings": [], "pending": []},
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
        self.assertNotIn("CCC证书编号 | 错误 | 该项为必填，请输入", messages)
        self.assertEqual([issue["label"] for issue in review["issues"] if issue["source"] == "doudian_check"],
                         ["CCC证书编号", "商品标题"])
        self.assertEqual(review["meta"]["preview"]["formSnapshot"]["title"], "t")
        self.assertTrue(any("素材库" in item for item in review["meta"]["sideEffects"]))

    def test_parse_check_error_keeps_unknown_shape_as_warning(self):
        parsed = parse_doudian_check_error("随便一段没有分隔符的话")
        self.assertEqual(parsed["severity"], "warning")
        self.assertEqual(parsed["message"], "随便一段没有分隔符的话")

    def test_build_review_accepts_subflow_copy_overrides_and_omitted_preview(self):
        publication = {"canPublish": True, "canDraft": True, "missingRequired": []}
        review = build_review(
            canonical(),
            publication,
            preview=None,
            title="抖店检查补填",
            description="商品还未发布或保存草稿。请处理下方问题，再选择继续发布、保存草稿或取消。",
        )
        self.assertEqual(review["title"], "抖店检查补填")
        self.assertEqual(
            review["description"],
            "商品还未发布或保存草稿。请处理下方问题，再选择继续发布、保存草稿或取消。",
        )
        defaulted = build_review(canonical(), publication)
        self.assertEqual(defaulted["title"], "商品审阅确认")
        self.assertIn("预处理发布条件", defaulted["description"])


class ReviewModePolicyTests(unittest.TestCase):
    def test_prepare_policy_normalizes_mode_and_auto_decision(self):
        doc = canonical()
        for can_publish, decision in ((True, "publish"), (False, "draft")):
            result = prepare_review_policy({
                "reviewMode": "off",
                "canonical": doc,
                "publication": {"canPublish": can_publish, "canDraft": True, "missingRequired": []},
                "outcome": {"status": "ready", "reason": "ok", "missingRequired": []},
            })
            self.assertEqual(result["reviewMode"], "off")
            self.assertEqual(result["decision"], decision)
            self.assertEqual(result["document"], doc)
            self.assertEqual(result["outcome"]["status"], "ready")
        defaulted = prepare_review_policy({
            "canonical": doc,
            "publication": {"canPublish": True, "canDraft": True, "missingRequired": []},
            "outcome": {"status": "ready", "reason": "ok", "missingRequired": []},
        })
        self.assertEqual(defaulted["reviewMode"], "always")

    def test_prepare_policy_rejects_unknown_mode_and_malformed_input(self):
        doc = canonical()
        with self.assertRaises(ValueError):
            prepare_review_policy({"reviewMode": "sometimes", "canonical": doc, "publication": {}, "outcome": {}})
        with self.assertRaises(ValueError):
            prepare_review_policy({"reviewMode": "always", "canonical": [], "publication": {}, "outcome": {}})
        with self.assertRaises(ValueError):
            prepare_review_policy({"reviewMode": "always", "canonical": doc, "publication": None, "outcome": {}})
        with self.assertRaises(ValueError):
            prepare_review_policy({"reviewMode": "always", "canonical": doc, "publication": {}, "outcome": []})

    def test_gate_policy_pauses_per_mode_and_issue_presence(self):
        envelope = {"document": canonical(), "issues": [{"severity": "warning", "message": "缺项"}]}
        publication = {"canPublish": True, "canDraft": True, "missingRequired": []}
        self.assertTrue(gate_review({"envelope": envelope, "reviewMode": "always", "publication": publication})["pause"])
        self.assertTrue(gate_review({"envelope": envelope, "reviewMode": "onIssues", "publication": publication})["pause"])
        empty = {**envelope, "issues": []}
        self.assertTrue(gate_review({"envelope": empty, "reviewMode": "always", "publication": publication})["pause"])
        passed = gate_review({"envelope": empty, "reviewMode": "onIssues", "publication": publication})
        self.assertFalse(passed["pause"])
        self.assertEqual(passed["decision"], "publish")
        self.assertEqual(passed["document"], empty["document"])
        self.assertFalse(gate_review({"envelope": envelope, "reviewMode": "off", "publication": publication})["pause"])
        fallback = gate_review({
            "envelope": {**envelope, "meta": {"publication": {"canPublish": False, "canDraft": True, "missingRequired": []}}},
            "reviewMode": "off",
        })
        self.assertEqual(fallback["decision"], "draft")
        with self.assertRaises(ValueError):
            gate_review({"envelope": [], "reviewMode": "always"})


class RevalidateTests(unittest.TestCase):
    def test_revalidate_recomputes_publication_for_valid_edit(self):
        doc = canonical()
        doc["title"]["text"] = "人工修改后的合法标题"
        result = revalidate_canonical(doc, decision="publish", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        self.assertEqual(result["canonical"]["title"]["text"], "人工修改后的合法标题")
        self.assertTrue(result["publication"]["canDraft"])
        self.assertIn("validation", result)
        self.assertTrue(result["publication"]["canPublish"])
        self.assertEqual(result["mode"], "publish")
        self.assertFalse(result["downgraded"])
        draft = revalidate_canonical(doc, decision="draft", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        self.assertEqual(draft["mode"], "draft")
        self.assertFalse(draft["downgraded"])

    def test_filling_required_attribute_changes_landing_from_draft_to_publish(self):
        doc = canonical()
        props = copy.deepcopy(PROPS)
        props["1000003442"]["props"][0]["required"] = True
        before = revalidate_canonical(doc, schema=SCHEMA_FIXTURE, props_by_leaf=props)
        self.assertEqual(before["mode"], "draft")

        doc["attributes"] = [{
            "name": "玩具类型", "rawValue": "A", "doudianPropertyId": 2108,
            "doudianValues": [{"valueId": 1, "name": "A"}],
        }]
        after = revalidate_canonical(doc, schema=SCHEMA_FIXTURE, props_by_leaf=props)
        self.assertEqual(after["mode"], "publish")
        self.assertTrue(after["publication"]["canPublish"])

    def test_revalidate_recomputes_publication_for_invalid_edit(self):
        doc = canonical()
        doc["title"]["text"] = "超长" * 40
        result = revalidate_canonical(doc, decision="publish", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        self.assertFalse(result["publication"]["canPublish"])
        self.assertTrue(result["publication"]["missingRequired"])
        self.assertEqual(result["mode"], "draft")
        self.assertTrue(result["downgraded"])
        self.assertIn("已降级为草稿", result["publication"]["missingRequired"][0])

    def test_revalidate_rejects_invalid_decision(self):
        with self.assertRaises(ValueError):
            revalidate_canonical(canonical(), decision="auto", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)

    def test_new_title_risk_blocks_publish_and_is_recorded(self):
        doc = canonical()
        doc["title"]["text"] = "最好的玩具挂件"
        result = revalidate_canonical(doc, decision="publish", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        self.assertFalse(result["publication"]["canPublish"])
        self.assertEqual(result["mode"], "draft")
        self.assertTrue(result["downgraded"])
        codes = [r.get("code") for r in result["canonical"]["qualityReport"]["risks"]]
        self.assertIn("title_superlative", codes)
        self.assertTrue(any("审阅修改引入新风险" in msg for msg in result["publication"]["missingRequired"]))

    def test_existing_risk_with_same_evidence_is_not_treated_as_new(self):
        doc = canonical()
        doc["title"]["text"] = "顶级玩具挂件"
        doc["qualityReport"] = {
            "errors": [],
            "risks": [{
                "code": "title_superlative",
                "message": "old",
                "field": "/title/text",
                "evidence": "顶级",
            }],
            "warnings": [],
            "pending": [],
        }
        result = revalidate_canonical(doc, decision="publish", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        self.assertTrue(result["publication"]["canPublish"])
        self.assertEqual(result["mode"], "publish")
        self.assertFalse(result["downgraded"])

    def test_margin_risk_is_recomputed_after_price_edit(self):
        doc = canonical()
        doc["preprocessConfig"] = {"effective": {"pricing": {"minMarginYuan": 5}}}
        doc["skus"][0]["price"] = 14.5
        doc["skus"][0]["sourcePrice"] = 14.0
        result = revalidate_canonical(doc, decision="publish", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        self.assertFalse(result["publication"]["canPublish"])
        self.assertEqual(result["mode"], "draft")
        codes = [r.get("code") for r in result["canonical"]["qualityReport"]["risks"]]
        self.assertIn("margin_below_floor", codes)

    def test_forced_draft_when_required_attribute_missing(self):
        doc = canonical()
        doc["attributes"] = []
        props = {"1000003442": {
            "name": "钥匙扣", "path": "x",
            "props": [{"id": "2108", "name": "玩具类型", "required": True, "hidden": False, "options": [["1", "A"]]}],
        }}
        result = revalidate_canonical(doc, decision="publish", schema=SCHEMA_FIXTURE, props_by_leaf=props)
        self.assertFalse(result["publication"]["canPublish"])
        self.assertTrue(result["publication"]["canDraft"])
        self.assertEqual(result["mode"], "draft")
        self.assertTrue(result["downgraded"])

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

    def test_attribute_validation_accepts_declared_options_and_free_text(self):
        doc = canonical()
        doc["attributes"] = [
            {
                "sourceName": "玩具类型", "rawValue": "A", "values": ["A"],
                "doudianPropertyId": 2108,
                "doudianValues": [{"valueId": 1, "name": "A", "diyType": 0}],
            },
            {
                "sourceName": "生产企业名称", "rawValue": "某厂", "values": ["某厂"],
                "doudianPropertyId": 2685,
                "doudianValues": [{"valueId": None, "name": "某厂", "diyType": 1}],
            },
            {"sourceName": "未映射", "rawValue": "x", "values": ["x"], "doudianPropertyId": None},
        ]
        result = revalidate_canonical(doc, decision="draft", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        self.assertEqual(result["mode"], "draft")

    def test_attribute_validation_rejects_unknown_property_bad_option_and_bad_diy(self):
        bad_cases = [
            {"sourceName": "x", "rawValue": "1", "values": ["1"], "doudianPropertyId": 9999, "doudianValues": []},
            {"sourceName": "玩具类型", "rawValue": "Z", "values": ["Z"], "doudianPropertyId": 2108,
             "doudianValues": [{"valueId": 99, "name": "Z", "diyType": 0}]},
            {"sourceName": "玩具类型", "rawValue": "A", "values": ["A"], "doudianPropertyId": 2108,
             "doudianValues": [{"valueId": None, "name": "A", "diyType": 1}]},
            {"sourceName": "玩具类型", "rawValue": "A", "values": ["A"], "doudianPropertyId": 2108,
             "doudianValues": [{"valueId": 1, "name": "B", "diyType": 0}]},
            {"sourceName": "生产企业名称", "rawValue": " ", "values": [""], "doudianPropertyId": 2685,
             "doudianValues": [{"valueId": None, "name": " ", "diyType": 1}]},
        ]
        for attr in bad_cases:
            doc = canonical()
            doc["attributes"] = [attr]
            with self.assertRaises(ValueError, msg=str(attr)):
                revalidate_canonical(doc, decision="draft", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)

    def test_sku_spec_validation_rejects_unknown_or_mismatched_specs(self):
        doc = canonical()
        doc["skus"][0]["specs"] = [{"name": "颜色", "value": "蓝"}]
        with self.assertRaises(ValueError):
            revalidate_canonical(doc, decision="draft", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        doc = canonical()
        doc["specs"].append({"name": "尺码", "values": [{"value": "S"}]})
        with self.assertRaises(ValueError):
            revalidate_canonical(doc, decision="draft", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)

    def test_flagged_image_with_recorded_risk_is_considered_detected(self):
        doc = canonical()
        doc["images"]["detail"][0]["checked"] = False
        doc["qualityReport"]["risks"] = [{
            "code": "infringing_trademark",
            "message": "疑似他人商标",
            "field": "/images/detail/0",
            "evidence": "实拍拍摄",
        }]
        result = revalidate_canonical(doc, decision="draft", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        self.assertEqual(result["mode"], "draft")
        self.assertTrue(result["publication"]["canDraft"])
        self.assertEqual(doc["images"]["detail"][0]["checked"], False)

    def test_unchecked_image_without_recorded_risk_is_rejected_with_pointer(self):
        doc = canonical()
        doc["images"]["detail"][0]["checked"] = False
        with self.assertRaisesRegex(ValueError, r"images\.detail\[0\]"):
            revalidate_canonical(doc, decision="draft", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)

    def test_revalidate_does_not_mutate_input_document(self):
        doc = canonical()
        doc["title"]["text"] = "最好的玩具挂件"
        before = copy.deepcopy(doc)
        result = revalidate_canonical(doc, decision="publish", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        self.assertEqual(doc, before)
        self.assertEqual(result["canonical"]["qualityReport"]["risks"][0]["code"], "title_superlative")

    def test_overlong_title_risk_is_recomputed_and_blocks_publish(self):
        doc = canonical()
        doc["title"]["text"] = "超长" * 35
        result = revalidate_canonical(doc, decision="publish", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        self.assertFalse(result["publication"]["canPublish"])
        codes = [r.get("code") for r in result["canonical"]["qualityReport"]["risks"]]
        self.assertIn("title_truncated", codes)
        self.assertTrue(any("标题" in msg for msg in result["publication"]["missingRequired"]))
        self.assertEqual(result["mode"], "draft")

    def test_zero_margin_risk_recomputed_and_cleared_after_price_edit(self):
        doc = canonical()
        doc["skus"][0]["sourcePrice"] = 14.5
        result = revalidate_canonical(doc, decision="publish", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        codes = [r.get("code") for r in result["canonical"]["qualityReport"]["risks"]]
        self.assertIn("price_not_marked_up", codes)
        self.assertNotIn("margin_below_floor", codes)
        self.assertEqual(result["mode"], "draft")
        doc["skus"][0]["price"] = 19.9
        fixed = revalidate_canonical(doc, decision="publish", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        codes = [r.get("code") for r in fixed["canonical"]["qualityReport"]["risks"]]
        self.assertNotIn("price_not_marked_up", codes)

    def test_margin_risk_with_existing_code_but_more_skus_is_treated_as_new(self):
        doc = canonical()
        doc["preprocessConfig"] = {"effective": {"pricing": {"minMarginYuan": 5}}}
        doc["skus"] = [
            {"specs": [{"name": "颜色", "value": "红"}], "price": 14.5, "sourcePrice": 14.0, "stock": 1},
            {"specs": [{"name": "颜色", "value": "蓝"}], "price": 11.0, "sourcePrice": 10.0, "stock": 1},
        ]
        doc["specs"] = [{"name": "颜色", "values": [{"value": "红"}, {"value": "蓝"}]}]
        doc["qualityReport"]["risks"] = [{
            "code": "margin_below_floor", "message": "old", "field": "/pricing", "evidence": "skus=[0]",
        }]
        result = revalidate_canonical(doc, decision="publish", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)
        self.assertFalse(result["publication"]["canPublish"])
        self.assertEqual(result["mode"], "draft")
        self.assertTrue(any("审阅修改引入新风险" in msg for msg in result["publication"]["missingRequired"]))

    def test_attribute_validation_rejects_duplicate_values(self):
        doc = canonical()
        doc["attributes"] = [{
            "sourceName": "玩具类型", "rawValue": "A、A", "values": ["A", "A"],
            "doudianPropertyId": 2108,
            "doudianValues": [
                {"valueId": 1, "name": "A", "diyType": 0},
                {"valueId": 1, "name": "A", "diyType": 0},
            ],
        }]
        with self.assertRaises(ValueError):
            revalidate_canonical(doc, decision="draft", schema=SCHEMA_FIXTURE, props_by_leaf=PROPS)

    def test_cancel_outcome(self):
        outcome = cancel_outcome("先核对一下")
        self.assertEqual(outcome["status"], "cancelled")
        self.assertIn("先核对一下", outcome["reason"])
        self.assertIn("不会自动删除", outcome["reason"])
        self.assertEqual(outcome["missingRequired"], [])


class SharedRiskRuleTests(unittest.TestCase):
    def test_preprocess_and_review_use_the_same_risk_module(self):
        import build_canonical
        import review_pipeline
        import risk_checks

        self.assertIs(build_canonical.title_content_risks, risk_checks.title_content_risks)
        self.assertIs(build_canonical.title_truncated_risk, risk_checks.title_truncated_risk)
        self.assertIs(build_canonical.margin_below_floor_risk, risk_checks.margin_below_floor_risk)
        self.assertIs(build_canonical.price_not_marked_up_risk, risk_checks.price_not_marked_up_risk)
        self.assertIs(review_pipeline.recompute_quality_risks, risk_checks.recompute_quality_risks)


if __name__ == "__main__":
    unittest.main()
