"""人工章节：必填属性缺口的结构化表单、apply_decisions 写回 property_id，以及
人工填写后的重新投影/发布判定。"""
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "projection"))

import manual_apply_wrapper as manual_apply  # noqa: E402
from project import missing_required_attributes, missing_required_field_defs, project, publication_readiness  # noqa: E402
from edit import apply_decisions, verdict  # noqa: E402

PROPS = {
    "name": "其他厨房电器",
    "props": [
        {"id": "2376", "name": "生产企业", "required": True, "options": []},
        {"id": "4129", "name": "生产企业统一社会信用代码", "required": True, "options": []},
        {"id": "794", "name": "保修期", "required": True, "options": [["23548", "无保修"], ["23601", "1年"]]},
        {"id": "9999", "name": "非必填", "required": False, "options": []},
    ],
}
PROPS_BY_LEAF = {"1": PROPS}
SCHEMA = json.loads((ROOT / "canonical.schema.json").read_text("utf-8"))


def canonical_fixture():
    return {
        "schemaVersion": 1,
        "title": {"text": "测试商品标题"},
        "category": {"doudianLeafId": 1},
        "brand": {"doudianBrandId": 596120136},
        "attributes": [],
        "images": {
            "main": [{"url": "https://img.example/1.jpg", "checked": True}],
            "detail": [{"url": "https://img.example/2.jpg", "checked": True}],
        },
        "specs": [{"name": "型号", "values": [{"name": "A"}]}],
        "skus": [{"price": 10, "stock": 1, "sourcePrice": 1}],
        "qualityReport": {"errors": [], "risks": [], "warnings": [], "pending": []},
    }


def filled_canonical():
    canonical = canonical_fixture()
    canonical["attributes"] = [
        {
            "sourceName": "生产企业",
            "rawValue": "测试企业",
            "values": ["测试企业"],
            "doudianPropertyId": 2376,
            "doudianValues": [{"valueId": None, "name": "测试企业", "diyType": 1, "sourceValue": "测试企业"}],
        },
        {
            "sourceName": "生产企业统一社会信用代码",
            "rawValue": "91110000000000000X",
            "values": ["91110000000000000X"],
            "doudianPropertyId": 4129,
            "doudianValues": [{"valueId": None, "name": "91110000000000000X", "diyType": 1, "sourceValue": "91110000000000000X"}],
        },
        {
            "sourceName": "保修期",
            "rawValue": "1年",
            "values": ["1年"],
            "doudianPropertyId": 794,
            "doudianValues": [{"valueId": 23601, "name": "1年", "diyType": 0, "sourceValue": "1年"}],
        },
    ]
    return canonical


class MissingFieldDefsTests(unittest.TestCase):
    def test_publication_carries_structured_fields_for_each_missing_attribute(self):
        canonical = canonical_fixture()
        decision = publication_readiness(canonical, PROPS, {"results": []}, detection_complete=True)
        self.assertTrue(decision["detectionComplete"])
        self.assertFalse(decision["canPublish"])
        names = [field["name"] for field in decision["missingFields"]]
        self.assertEqual(names, ["生产企业", "生产企业统一社会信用代码", "保修期"])
        warranty = decision["missingFields"][2]
        self.assertEqual(warranty["propertyId"], "794")
        self.assertEqual(warranty["options"], ["无保修", "1年"])
        self.assertTrue(warranty["required"])
        self.assertEqual(len(missing_required_attributes(canonical, PROPS)), 3)

    def test_filled_attributes_no_longer_appear_as_missing_fields(self):
        canonical = filled_canonical()
        self.assertEqual(missing_required_field_defs(canonical, PROPS), [])
        decision = publication_readiness(canonical, PROPS, {"results": []}, detection_complete=True)
        self.assertTrue(decision["canPublish"])
        self.assertEqual(decision["missingFields"], [])


class EditWritesMappedAttributesTests(unittest.TestCase):
    def test_set_attribute_writes_property_id_and_value_ids(self):
        edited, accepted, rejected = apply_decisions(
            canonical_fixture(),
            [
                {"op": "set_attribute", "name": "生产企业", "values": ["测试企业"]},
                {"op": "set_attribute", "name": "保修期", "values": ["1年"]},
            ],
            PROPS,
        )
        self.assertEqual(rejected, [])
        self.assertEqual(len(accepted), 2)
        by_name = {item["sourceName"]: item for item in edited["attributes"]}
        self.assertEqual(by_name["生产企业"]["doudianPropertyId"], 2376)
        self.assertIsNone(by_name["生产企业"]["doudianValues"][0]["valueId"])
        self.assertEqual(by_name["生产企业"]["doudianValues"][0]["diyType"], 1)
        self.assertEqual(by_name["保修期"]["doudianPropertyId"], 794)
        self.assertEqual(by_name["保修期"]["doudianValues"][0]["valueId"], 23601)
        self.assertEqual(by_name["保修期"]["doudianValues"][0]["diyType"], 0)
        missing = [item["evidence"] for item in missing_required_attributes(project(edited, PROPS, []), PROPS)]
        self.assertEqual(len(missing), 1)
        self.assertIn("property_id=4129", missing[0])

    def test_option_whitelist_still_rejects_unknown_choice(self):
        _edited, accepted, rejected = apply_decisions(
            canonical_fixture(),
            [{"op": "set_attribute", "name": "保修期", "values": ["999年"]}],
            PROPS,
        )
        self.assertEqual(accepted, [])
        self.assertEqual(len(rejected), 1)
        self.assertIn("候选", rejected[0]["rejected"])


class ManualApplyWrapperTests(unittest.TestCase):
    def test_filling_required_attributes_makes_product_publishable(self):
        product = {
            "canonical": canonical_fixture(),
            "publication": {
                "canPublish": False,
                "canDraft": True,
                "missingRequired": ["缺必填"],
                "missingFields": [{"name": "生产企业"}],
                "detectionComplete": True,
            },
            "outcome": {"status": "needs_input", "reason": "缺必填", "missingRequired": ["缺必填"]},
        }
        output = manual_apply.apply_manual_values(
            product,
            {
                "生产企业": "测试企业",
                "生产企业统一社会信用代码": "91110000000000000X",
                "保修期": "1年",
            },
            props_by_leaf=PROPS_BY_LEAF,
            schema=SCHEMA,
        )
        self.assertTrue(output["publication"]["canPublish"])
        self.assertTrue(output["publication"]["canDraft"])
        self.assertEqual(output["publication"]["missingFields"], [])
        self.assertEqual(output["outcome"]["status"], "ready")
        pending_codes = [item.get("code") for item in output["canonical"]["qualityReport"]["pending"]]
        self.assertNotIn("missing_required_attribute", pending_codes)

    def test_illegal_option_is_reported_instead_of_silently_accepted(self):
        product = {"canonical": canonical_fixture(), "publication": {"detectionComplete": True}}
        with self.assertRaisesRegex(ValueError, "人工填写被拒"):
            manual_apply.apply_manual_values(
                product,
                {"保修期": "999年"},
                props_by_leaf=PROPS_BY_LEAF,
                schema=SCHEMA,
            )

    def test_decode_request_validates_shape(self):
        request = manual_apply.decode_request(json.dumps({"product": {"canonical": {"x": 1}}, "values": {"a": "b"}}))
        self.assertEqual(request["values"], {"a": "b"})
        with self.assertRaisesRegex(ValueError, "未知字段"):
            manual_apply.decode_request(json.dumps({"product": {"canonical": {}}, "values": {}, "extra": 1}))
        with self.assertRaisesRegex(ValueError, "canonical"):
            manual_apply.decode_request(json.dumps({"product": {}, "values": {}}))


if __name__ == "__main__":
    unittest.main()
