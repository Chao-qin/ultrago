import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buildPreviewBook } from "./build-publish-preview-book.mjs";

test("preview book stays derived from the publish book and never submits", async () => {
  const canonical = JSON.parse(await readFile(new URL("../resource/playbooks/doudian-publish-canonical.json", import.meta.url), "utf8"));
  const committed = JSON.parse(await readFile(new URL("../resource/playbooks/doudian-publish-preview.json", import.meta.url), "utf8"));
  assert.deepEqual(committed, buildPreviewBook(canonical));
  assert.equal(committed.steps.some((step) => step.goal?.startsWith("按填写检查后的实际落点提交")), false, "preview must not contain the submit step");
  for (const step of committed.steps) {
    if (step.action?.method !== "browser.click") continue;
    const params = step.action.params ?? {};
    const label = String(params.name ?? params.text ?? "");
    assert.notEqual(label, "保存草稿", "preview must not click save-draft");
    assert.notEqual(label, "发布商品", "preview must not click publish");
  }
  const methods = committed.steps.map((step) => step.action?.method);
  assert.equal(methods.at(-1), "browser.closeTab");
  assert.deepEqual(committed.steps.at(-1).gate, { all: ["createReady"] }, "preview closes from the form page, not the receipt page");
  assert.equal(methods.at(-2), "local.eval");
  assert.equal(methods.at(-3), "browser.eval");
  const readStep = committed.steps.at(-3);
  assert.ok(readStep.verify.evalCheck, "readback step needs a meaningful verify predicate");
  assert.deepEqual(committed.outputSchema.required, ["ok", "requestedMode", "mode", "checkErrors", "missingRequired", "formSnapshot"]);
});
