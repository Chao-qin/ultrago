"""Validation and deterministic execution helpers for product preprocessing policy."""
from __future__ import annotations

import copy
import random
import re


DEFAULT_CONFIG = {
    "configId": "default",
    "pricing": {"strategy": "fixed_amount", "markup": 10.0},
    "text": {
        "normalize": True,
        "removeSensitiveByAi": False,
        "removeBrandByAi": False,
        "replaceRules": [],
        "enableAiShortTitle": False,
    },
    "sku": {
        "dropZeroStock": True,
        "defaultStock": None,
        "minStock": None,
        "maxStock": None,
    },
    "images": {
        "main": {"start": 1, "end": None, "shuffle": False},
        "detail": {"start": 1, "end": None, "shuffle": False},
        "cropMain": True,
        "cropSpec": True,
        "dropPlatformArtifacts": True,
        "seed": None,
    },
}

_TOP_KEYS = {"configId", "shopProfile", "pricing", "text", "sku", "images"}
_PRICING_KEYS = {"strategy", "markup", "markupPercent", "markupFixed", "minPriceYuan", "maxPriceYuan", "minMarginYuan"}
_TEXT_KEYS = {"normalize", "removeSensitiveByAi", "removeBrandByAi", "replaceRules", "enableAiShortTitle"}
_IMAGE_KEYS = {"main", "detail", "seed", "cropMain", "cropSpec", "dropPlatformArtifacts"}
_TEXT_TARGETS = ("title", "specName", "specValue", "shortName")
_SKU_KEYS = {"dropZeroStock", "defaultStock", "minStock", "maxStock"}
_SELECTION_KEYS = {"start", "end", "shuffle"}
_STRATEGIES = {"fixed_amount", "percentage", "percentage_plus_fixed", "min_max"}

# 与 console registry 里 `product-preprocess-config` 的契约版本一致，写进
# canonical.preprocessConfig 供审计。Python 侧拿不到版本号（flow 只把 data 传下来，
# 不带 schemaRef），所以这里只能是一个常量 —— 但它不能是【没人管的】常量：
# test_preprocess_config.py 有一条测试直接读 canonical.schema.json 的
# properties.preprocessConfig.properties.schemaVersion.const 与之比对，
# 两边一旦漂移就红。改契约版本时，这里和 canonical 的 const 一起改。
PREPROCESS_CONFIG_SCHEMA_VERSION = 4


def _object(value, path):
    if not isinstance(value, dict):
        raise ValueError(f"{path} 必须是 JSON object")
    return value


def _keys(value, allowed, path):
    unknown = set(value) - allowed
    if unknown:
        raise ValueError(f"{path} 含未知字段: {', '.join(sorted(unknown))}")


def _number(value, path, minimum=0):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < minimum:
        raise ValueError(f"{path} 必须是大于等于 {minimum} 的数字")
    return float(value)


def _selection(value, path):
    value = _object(value, path)
    _keys(value, _SELECTION_KEYS, path)
    start = value.get("start", 1)
    end = value.get("end")
    if isinstance(start, bool) or not isinstance(start, int) or start < 1:
        raise ValueError(f"{path}.start 必须是正整数")
    if end is not None and (isinstance(end, bool) or not isinstance(end, int) or end < 1):
        raise ValueError(f"{path}.end 必须是正整数或 null")
    if end is not None and end < start:
        raise ValueError(f"{path}.end 不能小于 {path}.start")
    shuffle = value.get("shuffle", False)
    if not isinstance(shuffle, bool):
        raise ValueError(f"{path}.shuffle 必须是 boolean")
    return {"start": start, "end": end, "shuffle": shuffle}


def normalize_replace_rules(rules):
    """Validate and canonicalize text.replaceRules (replacement omitted = delete)."""
    if rules is None:
        return []
    if not isinstance(rules, list):
        raise ValueError("text.replaceRules 必须是 array")
    normalized = []
    flag_map = {"i": re.IGNORECASE, "m": re.MULTILINE, "s": re.DOTALL}
    for index, rule in enumerate(rules):
        path = f"text.replaceRules[{index}]"
        rule = _object(rule, path)
        _keys(rule, {"pattern", "replacement", "flags", "description", "targets"}, path)
        if not isinstance(rule.get("pattern"), str) or not rule["pattern"]:
            raise ValueError(f"{path}.pattern 必须是非空字符串")
        replacement = rule.get("replacement", "")
        if not isinstance(replacement, str):
            raise ValueError(f"{path}.replacement 必须是字符串")
        if not isinstance(rule.get("description"), str) or not rule["description"].strip():
            raise ValueError(f"{path}.description 必须是非空字符串")
        flags = rule.get("flags", "")
        if not isinstance(flags, str) or any(flag not in flag_map for flag in flags) or len(set(flags)) != len(flags):
            raise ValueError(f"{path}.flags 只支持不重复的 i、m、s")
        targets = rule.get("targets")
        if targets is None:
            targets = list(_TEXT_TARGETS)
        else:
            if not isinstance(targets, list) or not targets:
                raise ValueError(f"{path}.targets 必须是非空数组")
            if any(not isinstance(target, str) or target not in _TEXT_TARGETS for target in targets):
                raise ValueError(f"{path}.targets 只支持 title、specName、specValue、shortName")
            if len(set(targets)) != len(targets):
                raise ValueError(f"{path}.targets 不能重复")
            targets = list(targets)
        normalized.append({
            "pattern": rule["pattern"],
            "replacement": replacement,
            "flags": flags,
            "description": rule["description"],
            "targets": targets,
        })
    return normalized


def compile_replace_rules(rules):
    normalized = normalize_replace_rules(rules)
    compiled = []
    flag_map = {"i": re.IGNORECASE, "m": re.MULTILINE, "s": re.DOTALL}
    for index, rule in enumerate(normalized):
        path = f"text.replaceRules[{index}]"
        try:
            pattern = re.compile(rule["pattern"], sum(flag_map[flag] for flag in rule["flags"]))
        except re.error as exc:
            raise ValueError(f"{path}.pattern 不是合法正则: {exc}") from exc
        compiled.append((pattern, rule["replacement"], rule["description"], tuple(rule["targets"])))
    return compiled


def apply_regex_rules(text, rules, target=None):
    result = str(text or "")
    for rule in rules:
        pattern, replacement, _description = rule[0], rule[1], rule[2]
        targets = rule[3] if len(rule) > 3 else None
        if target is not None and targets is not None and target not in targets:
            continue
        result = pattern.sub(replacement, result)
    return result


def normalize_config(config, profile=None):
    """Return a validated, detached policy; preserve shopProfile separately.

    `configId` and `shopProfile` are both OPTIONAL, each with something to fall
    back on — which is why neither is required any more:
      - `configId` falls back to DEFAULT_CONFIG's "default". It is an audit
        label, and the flow run's own paramsJson already records the full input,
        so an override that only carries `pricing` loses nothing by omitting it.
      - `shopProfile` falls back to the flow's `profile` argument (assigned
        just below). Requiring it inside the policy as well forced every caller
        who wanted to override `pricing`/`text` to paste the entire shop profile
        a second time — two copies of the same data, which can disagree, and the
        policy's copy silently won. A policy that DOES carry one still wins; the
        branch at the bottom of this function is unchanged.
    """
    if config is None:
        config = {}
    config = _object(config, "preprocessConfig")
    _keys(config, _TOP_KEYS, "preprocessConfig")
    out = copy.deepcopy(DEFAULT_CONFIG)
    out["shopProfile"] = copy.deepcopy(profile or {})
    if "configId" in config:
        if not isinstance(config["configId"], str) or not config["configId"].strip():
            raise ValueError("preprocessConfig.configId 必须是非空字符串")
        out["configId"] = config["configId"]
    if "shopProfile" in config:
        out["shopProfile"] = copy.deepcopy(_object(config["shopProfile"], "preprocessConfig.shopProfile"))

    pricing = _object(config.get("pricing", {}), "preprocessConfig.pricing")
    _keys(pricing, _PRICING_KEYS, "preprocessConfig.pricing")
    out["pricing"].update(copy.deepcopy(pricing))
    strategy = out["pricing"].get("strategy", "fixed_amount")
    if strategy not in _STRATEGIES:
        raise ValueError(f"preprocessConfig.pricing.strategy 不支持: {strategy!r}")
    required = {
        "percentage": ("markupPercent",),
        "percentage_plus_fixed": ("markupPercent", "markupFixed"),
        "min_max": ("minPriceYuan", "maxPriceYuan"),
    }.get(strategy, ())
    for key in required:
        if key not in out["pricing"]:
            raise ValueError(f"preprocessConfig.pricing.{key} 是 {strategy} 必填项")
    for key in _PRICING_KEYS - {"strategy"}:
        if key in out["pricing"]:
            out["pricing"][key] = _number(out["pricing"][key], f"preprocessConfig.pricing.{key}")
    if strategy == "min_max" and out["pricing"]["minPriceYuan"] > out["pricing"]["maxPriceYuan"]:
        raise ValueError("preprocessConfig.pricing.minPriceYuan 不能大于 maxPriceYuan")

    text = _object(config.get("text", {}), "preprocessConfig.text")
    _keys(text, _TEXT_KEYS, "preprocessConfig.text")
    out["text"].update(copy.deepcopy(text))
    for key in _TEXT_KEYS - {"replaceRules"}:
        if not isinstance(out["text"][key], bool):
            raise ValueError(f"preprocessConfig.text.{key} 必须是 boolean")
    out["text"]["replaceRules"] = normalize_replace_rules(out["text"].get("replaceRules"))
    out["text"]["compiledReplaceRules"] = compile_replace_rules(out["text"]["replaceRules"])

    sku = _object(config.get("sku", {}), "preprocessConfig.sku")
    _keys(sku, _SKU_KEYS, "preprocessConfig.sku")
    out["sku"].update(copy.deepcopy(sku))
    if not isinstance(out["sku"]["dropZeroStock"], bool):
        raise ValueError("preprocessConfig.sku.dropZeroStock 必须是 boolean")
    for key in ("defaultStock", "minStock", "maxStock"):
        value = out["sku"].get(key)
        if value is None:
            continue
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            raise ValueError(f"preprocessConfig.sku.{key} 必须是非负整数或 null")
    if out["sku"].get("maxStock") is not None and out["sku"]["maxStock"] < 1:
        raise ValueError("preprocessConfig.sku.maxStock 必须大于等于 1 或 null")
    if (
        out["sku"].get("minStock") is not None
        and out["sku"].get("maxStock") is not None
        and out["sku"]["minStock"] > out["sku"]["maxStock"]
    ):
        raise ValueError("preprocessConfig.sku.minStock 不能大于 maxStock")

    images = _object(config.get("images", {}), "preprocessConfig.images")
    _keys(images, _IMAGE_KEYS, "preprocessConfig.images")
    out["images"]["main"] = _selection(images.get("main", out["images"]["main"]), "preprocessConfig.images.main")
    out["images"]["detail"] = _selection(images.get("detail", out["images"]["detail"]), "preprocessConfig.images.detail")
    for key in ("cropMain", "cropSpec", "dropPlatformArtifacts"):
        if key in images:
            out["images"][key] = images[key]
        if not isinstance(out["images"][key], bool):
            raise ValueError(f"preprocessConfig.images.{key} 必须是 boolean")
    if "seed" in images and images["seed"] is not None:
        if isinstance(images["seed"], bool) or not isinstance(images["seed"], int) or images["seed"] < 0:
            raise ValueError("preprocessConfig.images.seed 必须是非负整数或 null")
        out["images"]["seed"] = images["seed"]
    return out


def select_image_urls(urls, selection, seed=None):
    start = selection.get("start", 1)
    end = selection.get("end")
    selected = list(urls[start - 1:end])
    if selection.get("shuffle"):
        rng = random.Random(seed)
        rng.shuffle(selected)
    return selected


def resolve_stock(raw_quantity, sku_config):
    """Apply the documented stock policy to one source SKU.

    Order:
      1. Missing/null stock -> defaultStock when configured (never turns an
         explicit 0 into stock, since 0 means out-of-stock at the source).
      2. Explicit 0 stays 0 here; dropZeroStock filtering happens later in
         build_doudian_product so callers see the same threshold.
      3. minStock clamps positive stock only; it never resurrects zero stock.
      4. maxStock caps stock after the lower bound.

    Returns (stock, notes) where notes lists the applied policy codes in order:
    "defaulted", "clampedMin", "clampedMax". Explicit zero is never raised by
    minStock and is not replaced by defaultStock.
    """
    cfg = (sku_config or {})
    notes = []
    if raw_quantity is None or raw_quantity == "":
        default = cfg.get("defaultStock")
        if default is not None:
            stock = int(default)
            notes.append("defaulted")
        else:
            return 0, notes
    else:
        try:
            stock = int(raw_quantity)
        except (TypeError, ValueError):
            return 0, notes
        if stock < 0:
            stock = 0
    minimum = cfg.get("minStock")
    maximum = cfg.get("maxStock")
    if stock > 0 and minimum is not None and stock < minimum:
        stock = int(minimum)
        notes.append("clampedMin")
    if maximum is not None and stock > maximum:
        stock = int(maximum)
        notes.append("clampedMax")
    return stock, notes


def audit_config(config):
    """Return JSON-safe policy metadata without compiled regex objects or shop data."""
    out = copy.deepcopy(config)
    out["text"].pop("compiledReplaceRules", None)
    out["text"]["replaceRuleCount"] = len(config["text"].get("compiledReplaceRules", []))
    out.pop("shopProfile", None)
    return {
        "configId": config["configId"],
        "schemaName": "product-preprocess-config",
        "schemaVersion": PREPROCESS_CONFIG_SCHEMA_VERSION,
        "effective": out,
    }
