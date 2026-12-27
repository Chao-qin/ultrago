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
  const previewText = JSON.stringify(committed);
  assert.equal(previewText.includes("publication.canPublish"), false, "preview must not calculate publish eligibility");
  assert.equal(previewText.includes("invalid publication eligibility"), false, "preview must not calculate publish eligibility");
});

test("preview readback labels native and custom controls and reports completeness honestly", async () => {
  const committed = JSON.parse(await readFile(new URL("../resource/playbooks/doudian-publish-preview.json", import.meta.url), "utf8"));
  const readStep = committed.steps.find((step) => step.goal?.startsWith("读取预检表单快照与填写检查结果"));
  assert.ok(readStep?.action?.params?.code);
  const makeEl = (props = {}) => ({
    tagName: "input", attributes: {}, textContent: "", innerText: "", children: [], parentElement: null,
    getAttribute(name) { return this.attributes[name] ?? null; },
    closest() { return null; },
    querySelector() { return null; },
    ...props,
  });
  const titleLabel = makeEl({ textContent: "商品标题", getAttribute(name) { return name === "for" ? "title" : null; } });
  const titleInput = makeEl({ id: "title", type: "text", value: "测试标题", disabled: false, tagName: "INPUT" });
  const wrapLabel = makeEl({ textContent: "同意协议" });
  const checkbox = makeEl({ type: "checkbox", checked: true, value: "on", disabled: false, tagName: "INPUT", closest(selector) { return selector === "label" ? wrapLabel : null; } });
  const customSelect = makeEl({ textContent: "材质A", getAttribute(name) { return name === "aria-label" ? "材质" : null; } });
  const titleEl = makeEl({ value: "测试标题" });
  const document = {
    querySelectorAll(selector) {
      if (selector === "label") return [titleLabel];
      if (selector === "input,textarea") return [titleInput, checkbox];
      if (selector === "select") return [];
      if (selector.startsWith('[role="combobox"]')) return [customSelect];
      return [];
    },
    querySelector(selector) { return selector === "#pg-title-input" ? titleEl : null; },
  };
  const storage = new Map([["bcp:doudian:submission", JSON.stringify({ checked: true, requestedMode: "draft", mode: "draft", checkErrors: [], missingRequired: [] })]]);
  const run = new Function("document", "bcpDom", "sessionStorage", "location", `return ${readStep.action.params.code.join("\n")};`);
  const result = run(
    document,
    { visible: () => true },
    { getItem: (key) => storage.get(key) ?? null },
    { href: "https://fxg.jinritemai.com/ffa/g/create?category_leaf_id=1000001549" },
  );
  const fields = result.formSnapshot.fields;
  assert.ok(fields.some((field) => field.kind === "input" && field.label === "商品标题" && field.value === "测试标题"), JSON.stringify(fields));
  assert.ok(fields.some((field) => field.kind === "checkbox" && field.label === "同意协议" && field.value === "已勾选"), JSON.stringify(fields));
  assert.ok(fields.some((field) => field.kind === "custom-select" && field.label === "材质" && field.value === "材质A"), JSON.stringify(fields));
  assert.equal(result.formSnapshot.complete, true);
  assert.ok(Array.isArray(result.formSnapshot.limitations) && result.formSnapshot.limitations.length > 0);
});

test("3:4 crop tracks the same section when the prompt disappears, never a detached section", async () => {
  const book = JSON.parse(await readFile(new URL("../resource/playbooks/doudian-publish-canonical.json", import.meta.url), "utf8"));
  const code = book.steps.find(s => s.goal.startsWith("填充「主图3:4」")).action.params.code.join("\n");
  const run = new Function("document", "bcpDom", "Date", "setTimeout", "bcpDeadline", "return " + code);
  for (const mode of ["stable", "detached", "empty", "existing", "helperFirst"]) {
    let now = 0, clicks = 0;
    const section = {
      innerText: "主图3:4 从1:1主图智能裁剪",
      isConnected: true,
      contains: el => el === button || (el === label && label.parentElement === section),
      querySelectorAll: () => Array.from({ length: mode === "existing" ? 1 : mode === "empty" ? 0 : Math.min(2, now / 1500) }, () => ({})),
    };
    const label = { textContent: "主图3:4", children: [], parentElement: section };
    const button = { textContent: "从1:1主图智能裁剪", children: [] };
    const helper = { ...label, parentElement: { innerText: "主图3:4\n图片要求", contains: () => false } };
    const result = await run({ querySelectorAll: () => {
      if (clicks) return [helper, label];
      return mode === "helperFirst" ? [helper, label, button] : [label, button];
    } }, {
      visible: () => true,
      press: () => {
        clicks++;
        section.innerText = "主图3:4";
        if (mode === "detached") section.isConnected = false;
      },
    }, { now: () => now }, (resolve, ms) => { now += ms; resolve(); }, 72000);
    assert.equal(clicks, mode === "existing" ? 0 : 1);
    assert.equal(now, mode === "existing" ? 0 : ["stable", "helperFirst"].includes(mode) ? 6000 : 72000);
    assert.equal(result.ok, ["stable", "existing", "helperFirst"].includes(mode));
  }
});

for (const name of ["doudian-resolve-category", "doudian-publish-canonical"]) {
  test(name + " waits for hydration and targets the title across both length hints", async () => {
    const book = JSON.parse(await readFile(new URL("../resource/playbooks/" + name + ".json", import.meta.url), "utf8"));
    const layout = book.steps.find(s => s.action?.params?.code?.some?.(line => line.includes("const slots =")));
    const run = new Function("document", "bcpDom", "bcpWait", "return " + layout.action.params.code.join("\n"));
    let slots = 1;
    const result = await run({ querySelectorAll: () => ({ length: slots }) }, { innermost: () => [] }, {
      until: async fn => { assert.equal(fn(), false); slots = 6; return fn(); },
    });
    assert.equal(result.layout, "legacy");
    assert.equal(result.slots, 6);
    const title = book.steps.find(s => s.action?.params?.css === "#pg-title-input");
    assert.equal(title.action.params.role, "textbox");
    assert.equal(title.verify.elementValue.includes, title.action.params.text);
    for (const hint of ["请输入2-60个字符", "请输入15-60个字符"]) {
      assert.ok(hint.includes(title.action.params.name));
      assert.ok(hint.includes(title.verify.elementValue.name));
    }
  });
}

test("main image progress prevents premature re-upload without bypassing HTTP verification", async () => {
  for (const name of ["doudian-publish-canonical", "doudian-resolve-category"]) {
    const book = JSON.parse(await readFile(new URL("../resource/playbooks/" + name + ".json", import.meta.url), "utf8"));
    const steps = book.steps.filter(s => s.after?.all.includes("mainUploadFinished"));
    assert.equal(steps.length, 5);
    for (const s of steps) {
      assert.equal(s.action.method, "browser.upload");
      assert.deepEqual(s.verify.networkOk, { urlIncludes: "/product/img/batchupload", status: 200 });
      assert.equal(s.verify.settled, true);
    }
    const signal = book.pages.doudian.signals.mainUploadFinished;
    const idle = new Function("document", "return " + signal.condition.script.code.join("\n"));
    for (const progress of ["上传中40%", "上传中 96%", "上传中100%"]) {
      assert.equal(idle({ body: { innerText: progress } }), false);
    }
    assert.equal(idle({ body: { innerText: "上传辅助图" } }), true);
  }
});

test("video upload wait exits on error state/text and caps the wait at 90s", async () => {
  for (const name of ["doudian-publish-canonical", "doudian-publish-preview"]) {
    const book = JSON.parse(await readFile(new URL("../resource/playbooks/" + name + ".json", import.meta.url), "utf8"));
    const signal = book.pages.doudian.signals.videoUploaded;
    assert.equal(signal.timeoutMs, 90000);
    const wait = new Function("document", "return " + signal.condition.script.code.join("\n"));
    const make = ({ text = "", classes = [] } = {}) => ({
      document: {
        querySelector: () => ({
          innerText: text,
          querySelector: (sel) => {
            if (sel.includes("loading")) return classes.includes("loading") ? {} : null;
            if (sel.includes("error") || sel.includes("fail")) return classes.includes("error") ? {} : null;
            if (sel.includes("item-success") || sel.includes("item-play-icon")) return classes.includes("success") ? {} : null;
            return null;
          },
        }),
      },
    });
    const doc = (opts) => make(opts).document;
    assert.equal(wait(doc({ text: "上传中", classes: ["loading"] })), false);
    assert.equal(wait(doc({ text: "上传失败，请重试" })), true);
    assert.equal(wait(doc({ text: "网络异常" })), true);
    assert.equal(wait(doc({ text: "", classes: ["error"] })), true);
    assert.equal(wait(doc({ text: "", classes: ["success"] })), true);
  }
});
