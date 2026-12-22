import { test } from "node:test";
import assert from "node:assert/strict";
import {
  manualInputOf,
  normalizeManualFields,
  resolveManualFields,
  validateManualValues,
  manualValuesSchema,
} from "./flow-manual.js";
import { manualPorts } from "./flow-ports.js";
import { FLOW_NODE_GROUPS, FLOW_NODE_TYPE_HINTS, FLOW_NODE_TYPES, isWaitingNode } from "./flow-types.js";

test("manual is a waiting node type, in the control group and described in the palette", () => {
  assert.ok(FLOW_NODE_TYPES.includes("manual"));
  assert.equal(isWaitingNode("manual"), true);
  const control = FLOW_NODE_GROUPS.find((group) => group.id === "control");
  assert.ok(control?.types.includes("manual"));
  assert.ok(FLOW_NODE_TYPE_HINTS.manual.length > 0);
});

test("fieldsFrom reads the per-product field list from the upstream input", () => {
  const input = {
    publication: {
      missingFields: [
        { name: "生产企业", required: true, hint: "抖店类目必填" },
        { name: "保修期", options: ["无保修", "1年"] },
      ],
    },
  };
  const fields = resolveManualFields({ fields: [{ name: "ignored" }], fieldsFrom: "$.publication.missingFields" }, input);
  assert.deepEqual(fields.map((field) => field.name), ["生产企业", "保修期"]);
  assert.deepEqual(fields[1].options, ["无保修", "1年"]);
  // Static fields remain the fallback when fieldsFrom is absent.
  assert.deepEqual(resolveManualFields({ fields: [{ name: "a" }] }, input).map((field) => field.name), ["a"]);
  // A path that does not resolve yields no fields (and therefore no pause).
  assert.deepEqual(resolveManualFields({ fieldsFrom: "$.missing" }, input), []);
});

test("normalizeManualFields drops malformed and duplicate entries", () => {
  const fields = normalizeManualFields([null, { label: "无名" }, { name: " 生产企业 " }, { name: "生产企业" }, { name: "保修期", options: ["1年", ""] }]);
  assert.deepEqual(fields.map((field) => field.name), ["生产企业", "保修期"]);
  assert.deepEqual(fields[1].options, ["1年"]);
});

test("validateManualValues enforces required, options and types while omitting empty optional fields", () => {
  const fields = normalizeManualFields([
    { name: "生产企业", required: true },
    { name: "保修期", options: ["无保修", "1年"] },
    { name: "备注" },
    { name: "数量", type: "number" },
  ]);
  const checked = validateManualValues(fields, { 生产企业: "测试企业", 保修期: "1年", 备注: "", 数量: "3" });
  assert.deepEqual(checked.errors, []);
  assert.deepEqual(checked.values, { 生产企业: "测试企业", 保修期: "1年", 数量: 3 });
  assert.ok(!("备注" in checked.values), "an empty optional field is omitted, not sent as an empty string");

  assert.match(validateManualValues(fields, {}).errors.join(";"), /「生产企业」必填/);
  assert.match(validateManualValues(fields, { 生产企业: "x", 保修期: "999年" }).errors.join(";"), /不在候选里/);
  assert.match(validateManualValues(fields, { 生产企业: "x", 数量: "abc" }).errors.join(";"), /必须是数字/);
  assert.match(validateManualValues(fields, { 生产企业: "x", unknown: 1 }).errors.join(";"), /未知字段/);
});

test("manualInputOf unwraps the input port but leaves a constants-only object alone", () => {
  assert.deepEqual(manualInputOf({ input: { publication: {} } }), { publication: {} });
  assert.deepEqual(manualInputOf({ a: 1 }), { a: 1 });
});

test("manualPorts advertises input, values and passthrough; dynamic fields get an open object schema", () => {
  const staticPorts = manualPorts({ fields: [{ name: " note ", required: true }, { name: "保修期", options: ["1年"] }] });
  assert.deepEqual(staticPorts.map((port) => [port.id, port.direction]), [
    ["input", "in"],
    ["values", "out"],
    ["passthrough", "out"],
  ]);
  assert.deepEqual(manualValuesSchema(normalizeManualFields([{ name: "note", required: true }, { name: "保修期", options: ["1年"] }])), {
    type: "object",
    properties: { note: { type: "string" }, 保修期: { type: "string", enum: ["1年"] } },
    required: ["note"],
  });
  const dynamic = manualPorts({ fieldsFrom: "$.publication.missingFields" });
  assert.deepEqual(dynamic.find((port) => port.id === "values")?.schema, { type: "object" });
});
