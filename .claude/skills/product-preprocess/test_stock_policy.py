import copy
import unittest

from build_canonical import Report, build_specs_and_skus
from preprocess_config import normalize_config


def raw_with_skus(skus):
    return {
        "PriceAndStock": {
            "SkuProperties": [{"PropertyName": "颜色", "Values": [{"ValueName": "红"}]}],
            "Skus": skus,
        }
    }


class StockPolicyTests(unittest.TestCase):
    def run_policy(self, skus, sku_config=None):
        config = normalize_config({"sku": sku_config or {}}, {})
        report = Report()
        _, built = build_specs_and_skus(raw_with_skus(skus), report, config)
        return built, report.warnings, config

    def test_missing_stock_uses_default_but_explicit_zero_stays_zero(self):
        skus, warnings, _ = self.run_policy(
            [
                {"Price": 10, "SkuSpec": [{"PropertyName": "颜色", "ValueName": "红"}]},
                {"Price": 10, "Quantity": None, "SkuSpec": [{"PropertyName": "颜色", "ValueName": "红"}]},
                {"Price": 10, "Quantity": 0, "SkuSpec": [{"PropertyName": "颜色", "ValueName": "红"}]},
            ],
            {"defaultStock": 7},
        )
        self.assertEqual([s["stock"] for s in skus], [7, 7, 0])
        defaulted = [w for w in warnings if w.get("code") == "sku_stock_defaulted"]
        self.assertEqual(len(defaulted), 2)

    def test_min_and_max_clamp_positive_stock_only(self):
        skus, warnings, _ = self.run_policy(
            [
                {"Price": 10, "Quantity": 2, "SkuSpec": [{"PropertyName": "颜色", "ValueName": "红"}]},
                {"Price": 10, "Quantity": 500, "SkuSpec": [{"PropertyName": "颜色", "ValueName": "红"}]},
                {"Price": 10, "Quantity": 0, "SkuSpec": [{"PropertyName": "颜色", "ValueName": "红"}]},
            ],
            {"minStock": 5, "maxStock": 100},
        )
        self.assertEqual([s["stock"] for s in skus], [5, 100, 0])
        codes = [w.get("code") for w in warnings]
        self.assertIn("sku_stock_clamped_min", codes)
        self.assertIn("sku_stock_clamped_max", codes)

    def test_default_is_then_clamped_by_bounds(self):
        skus, warnings, _ = self.run_policy(
            [{"Price": 10, "SkuSpec": [{"PropertyName": "颜色", "ValueName": "红"}]}],
            {"defaultStock": 500, "maxStock": 20},
        )
        self.assertEqual(skus[0]["stock"], 20)
        self.assertEqual([w.get("code") for w in warnings], ["sku_stock_defaulted", "sku_stock_clamped_max"])

    def test_drop_zero_and_explicit_zero_is_not_resurrected_by_min(self):
        skus, _, _ = self.run_policy(
            [{"Price": 10, "Quantity": 0, "SkuSpec": [{"PropertyName": "颜色", "ValueName": "红"}]}],
            {"dropZeroStock": False, "minStock": 5},
        )
        self.assertEqual(skus[0]["stock"], 0)

    def test_config_rejects_invalid_stock_bounds(self):
        with self.assertRaises(ValueError):
            normalize_config({"sku": {"minStock": 5, "maxStock": 2}}, {})
        with self.assertRaises(ValueError):
            normalize_config({"sku": {"maxStock": 0}}, {})
        with self.assertRaises(ValueError):
            normalize_config({"sku": {"defaultStock": -1}}, {})
        with self.assertRaises(ValueError):
            normalize_config({"sku": {"minStock": "5"}}, {})
        config = normalize_config({"sku": {"defaultStock": 0, "minStock": 1, "maxStock": 10}}, {})
        self.assertEqual(config["sku"]["defaultStock"], 0)


if __name__ == "__main__":
    unittest.main()
