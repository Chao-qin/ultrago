import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { splitOutputProblems, validateOutput, type Playbook } from "@bcp/shared";
import { extractOutputs } from "./delivery-executor.js";
import { runLocalEval } from "./local-actions.js";
import type { PlaybackStepResult } from "./playback.js";
import { applyParamDefaults, instantiateSteps } from "./playbook.js";

const book = JSON.parse(
  readFileSync(new URL("../../../resource/playbooks/doudian-resolve-category.json", import.meta.url), "utf8")
) as Playbook & { outputSchema: Record<string, unknown> };

const result = (index: number, method: string, goal: string, value: unknown): PlaybackStepResult => ({
  index,
  method,
  goal,
  value,
});

test("resolve-category uploads exactly the provided mainImages into slots 0..N-1", () => {
  const run = (count: number) => {
    const params = applyParamDefaults(
      book.params,
      {
        title: "儿童过家家医生玩具套装",
        mainImages: Array.from({ length: count }, (_, i) => `https://example.test/${i}.jpg`),
      },
      { bookName: book.name, runId: "run_1", planId: "plan_1", uuid: "uuid_1", timezone: "UTC" }
    );
    return instantiateSteps(book.steps, params);
  };

  for (const count of [1, 3, 5]) {
    const steps = run(count);
    const uploads = steps.filter(
      (s) => s.action?.method === "browser.upload" && typeof s.action.params.nth === "number"
    );
    assert.equal(uploads.length, count);
    assert.deepEqual(
      uploads.map((s) => s.action?.params.nth),
      Array.from({ length: count }, (_, i) => i)
    );
    assert.deepEqual(
      uploads.map((s) => (s.action?.params.attachmentFrom as { url: string }).url),
      Array.from({ length: count }, (_, i) => `https://example.test/${i}.jpg`)
    );
  }

  assert.throws(() => run(0), /resolved|slot|minItems|mainImages/i);
});

const GOAL = "读取抖店自动推荐类目结果";

function assemblyOf() {
  const assemblyIndex = book.steps.findIndex((s) => s.action?.method === "local.eval");
  assert.notEqual(assemblyIndex, -1);
  const assembly = book.steps[assemblyIndex];
  const code = ((assembly.action?.params as { code?: string[] } | undefined)?.code ?? []).join("\n");
  return { assemblyIndex, assembly, code };
}

test("resolve-category output assembles leafId and path from the latest browser eval", () => {
  const { assemblyIndex, assembly, code } = assemblyOf();
  const payload = {
    ok: true,
    reason: "category_resolved",
    message: "抖店自动推荐类目已解析",
    leafId: 1000001522,
    path: ["玩具", "角色扮演玩具", "过家家玩具"],
    pathText: "玩具 > 角色扮演玩具 > 过家家玩具",
    domPath: "玩具 > 角色扮演玩具 > 过家家玩具",
    title: "儿童过家家医生玩具套装",
    candidates: [
      {
        leafId: 1000001522,
        path: ["玩具", "角色扮演玩具", "过家家玩具"],
        pathText: "玩具 > 角色扮演玩具 > 过家家玩具",
        rawPath: "玩具>角色扮演玩具>过家家玩具",
      },
    ],
    selectCategoryLimit: "not_support_manual_select",
    recommendRecordId: "rec-1",
    source: "/product/tproduct/predictCategoryN",
    category: { kind: "fixed", leafId: 1000001522 },
  };
  const output = extractOutputs([
    result(0, "browser.newWindow", "打开页面", { tabId: 1 }),
    result(1, "browser.eval", GOAL, { value: payload }),
    result(assemblyIndex, "local.eval", assembly.goal, runLocalEval(code, [
      result(0, "browser.newWindow", "打开页面", { tabId: 1 }),
      result(1, "browser.eval", GOAL, { value: payload }),
    ])),
  ]);
  assert.deepEqual(output, payload);
  const { violations } = splitOutputProblems(validateOutput(book.outputSchema, output));
  assert.deepEqual(violations, []);
});

test("resolve-category turns no-return into structured ok=false for flow fallback", () => {
  const { assemblyIndex, assembly, code } = assemblyOf();
  const payload = {
    ok: false,
    reason: "no_recommendation",
    message: "抖店 predictCategoryN 返回了空候选（未推荐类目）",
    leafId: 0,
    path: [],
    pathText: "",
    domPath: "",
    title: "儿童过家家医生玩具套装",
    candidates: [],
    selectCategoryLimit: "not_support_manual_select",
    recommendRecordId: "",
    source: "/product/tproduct/predictCategoryN",
  };
  const output = extractOutputs([
    result(1, "browser.eval", GOAL, { value: payload }),
    result(assemblyIndex, "local.eval", assembly.goal, runLocalEval(code, [
      result(1, "browser.eval", GOAL, { value: payload }),
    ])),
  ]);
  assert.deepEqual(output, payload);
  assert.equal("category" in (output as object), false);
  const { violations } = splitOutputProblems(validateOutput(book.outputSchema, output));
  assert.deepEqual(violations, []);
});

test("resolve-category rejects missing or malformed result instead of reusing an older one", () => {
  const { code } = assemblyOf();
  assert.throws(() => runLocalEval(code, []), /missing category resolution result/i);
  assert.throws(
    () => runLocalEval(code, [result(1, "browser.eval", GOAL, { value: { ok: false } })]),
    /invalid category failure result|invalid title/i
  );
  assert.throws(
    () => runLocalEval(code, [result(1, "browser.eval", GOAL, { value: { ok: true, leafId: 0, path: [] } })]),
    /invalid category leafId/i
  );
});
