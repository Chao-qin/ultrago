#!/usr/bin/env node
/**
 * Derive `doudian-publish-preview` from `doudian-publish-canonical`.
 *
 * The preview book is the same fill + 填写检查 path, stopping BEFORE save /
 * publish. It returns the form snapshot and check errors, then closes its tab.
 * Keeping it derived (and asserting the committed file matches this generator)
 * prevents the fill logic from drifting between the preview and real publish.
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = resolve(ROOT, "resource/playbooks/doudian-publish-canonical.json");
const TARGET = resolve(ROOT, "resource/playbooks/doudian-publish-preview.json");
const READ_GOAL_PREFIX = "读取预检表单快照与填写检查结果";

const PREVIEW_OUTPUT_SCHEMA = {
  type: "object",
  required: ["ok", "requestedMode", "mode", "checkErrors", "missingRequired", "formSnapshot"],
  additionalProperties: false,
  properties: {
    ok: { type: "boolean" },
    requestedMode: { type: ["string", "null"], enum: ["auto", "draft", "publish", null] },
    mode: { type: ["string", "null"], enum: ["draft", "publish", null] },
    checkErrors: { type: "array", items: { type: "string" } },
    missingRequired: { type: "array", items: { type: "string" } },
    formSnapshot: {
      type: "object",
      additionalProperties: true,
      required: ["url", "title", "fields", "capturedAt"],
      properties: {
        url: { type: "string" },
        title: { type: "string" },
        fields: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: true,
            required: ["label", "value", "kind"],
            properties: { label: { type: "string" }, value: { type: "string" }, kind: { type: "string" } },
          },
        },
        capturedAt: { type: "string" },
      },
    },
  },
};

const READ_CODE = [
  "(() => {",
  "  const vis = bcpDom.visible;",
  "  const checked = JSON.parse(sessionStorage.getItem('bcp:doudian:submission') || 'null');",
  "  if (!checked || checked.checked !== true) {",
  "    throw new Error('缺少填写检查结果，无法生成审阅材料');",
  "  }",
  "  const fields = [];",
  "  const seen = new Set();",
  "  const add = (label, value, kind) => {",
  "    const l = String(label ?? '').replace(/\\s+/g, ' ').trim().slice(0, 80);",
  "    const v = String(value ?? '').replace(/\\s+/g, ' ').trim().slice(0, 500);",
  "    if (!l && !v) return;",
  "    const key = kind + '|' + l + '|' + v;",
  "    if (seen.has(key) || fields.length >= 200) return;",
  "    seen.add(key);",
  "    fields.push({ label: l, value: v, kind });",
  "  };",
  "  for (const el of document.querySelectorAll('input,textarea')) {",
  "    if (!vis(el) || el.type === 'file' || el.type === 'hidden' || el.disabled) continue;",
  "    const label = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.name || el.id || '';",
  "    add(label, el.value, el.tagName.toLowerCase());",
  "  }",
  "  for (const el of document.querySelectorAll('select')) {",
  "    if (!vis(el) || el.disabled) continue;",
  "    const label = el.getAttribute('aria-label') || el.name || 'select';",
  "    const selected = el.options && el.selectedIndex >= 0 ? (el.options[el.selectedIndex] || {}).text : '';",
  "    add(label, selected, 'select');",
  "  }",
  "  const titleEl = document.querySelector('#pg-title-input');",
  "  return {",
  "    ok: true,",
  "    requestedMode: typeof checked.requestedMode === 'string' ? checked.requestedMode : null,",
  "    mode: typeof checked.mode === 'string' ? checked.mode : null,",
  "    checkErrors: Array.isArray(checked.checkErrors) ? checked.checkErrors.filter((x) => typeof x === 'string') : [],",
  "    missingRequired: Array.isArray(checked.missingRequired) ? checked.missingRequired.filter((x) => typeof x === 'string') : [],",
  "    formSnapshot: {",
  "      url: typeof location !== 'undefined' && location.href ? location.href : '',",
  "      title: titleEl && typeof titleEl.value === 'string' ? titleEl.value : '',",
  "      fields,",
  "      capturedAt: new Date().toISOString(),",
  "    },",
  "  };",
  "})()",
];

const ASSEMBLE_CODE = [
  "const entry = [...results].reverse().find(",
  "  (r) => r && r.method === 'browser.eval' && typeof r.goal === 'string' && r.goal.startsWith(",
  `    ${JSON.stringify(READ_GOAL_PREFIX)}`,
  "  ),",
  ");",
  "if (!entry) throw new Error('missing preview readback result');",
  "const wrapped = entry.value;",
  "const value = wrapped && typeof wrapped === 'object' && 'value' in wrapped ? wrapped.value : wrapped;",
  "if (!value || typeof value !== 'object' || value.ok !== true) throw new Error('invalid preview readback result');",
  "const pushStrings = (list) => (Array.isArray(list) ? list.filter((x) => typeof x === 'string') : []);",
  "const snap = value.formSnapshot && typeof value.formSnapshot === 'object' ? value.formSnapshot : {};",
  "return {",
  "  ok: true,",
  "  requestedMode: typeof value.requestedMode === 'string' ? value.requestedMode : null,",
  "  mode: typeof value.mode === 'string' ? value.mode : null,",
  "  checkErrors: pushStrings(value.checkErrors),",
  "  missingRequired: pushStrings(value.missingRequired),",
  "  formSnapshot: {",
  "    url: typeof snap.url === 'string' ? snap.url : '',",
  "    title: typeof snap.title === 'string' ? snap.title : '',",
  "    fields: Array.isArray(snap.fields) ? snap.fields.filter((f) => f && typeof f === 'object') : [],",
  "    capturedAt: typeof snap.capturedAt === 'string' ? snap.capturedAt : '',",
  "  },",
  "};",
];

export function buildPreviewBook(canonicalBook) {
  const clone = JSON.parse(JSON.stringify(canonicalBook));
  const checkIndex = clone.steps.findIndex(
    (step) => typeof step.goal === "string" && step.goal.startsWith("提交前运行抖店的填写检查"),
  );
  if (checkIndex < 0) throw new Error("doudian-publish-canonical 里找不到填写检查步骤");
  // Keep through 填写检查 (index inclusive). 提交 and everything after stay out.
  const steps = clone.steps.slice(0, checkIndex + 1);
  // 填写检查 step writes sessionStorage and its verify checks that result; no
  // submit step exists in this book, so a passed check cannot create a draft.
  const lastCheck = steps[steps.length - 1];
  if (lastCheck.action?.method !== "browser.eval") throw new Error("填写检查步骤形状异常");
  // The check step chooses "mode" using requested mode; preview never clicks
  // submit, so the computed mode is only a suggestion for the reviewer.
  steps.push({
    page: "doudian",
    gate: { all: ["createReady"] },
    onFail: "escalate",
    goal: `${READ_GOAL_PREFIX}（只读，不保存不发布）`,
    action: { method: "browser.eval", params: { code: READ_CODE } },
    verify: {
      actionSucceeded: true,
      evalCheck: {
        code: [
          "(() => {",
          "  const r = JSON.parse(sessionStorage.getItem('bcp:doudian:submission') || 'null');",
          "  return !!(r && r.checked === true && Array.isArray(r.checkErrors));",
          "})()",
        ],
      },
    },
  });
  steps.push({
    page: "doudian",
    gate: { all: ["createReady"] },
    onFail: "escalate",
    goal: "将预检结果与表单快照归集为发布预检产出（不提交）",
    action: { method: "local.eval", params: { code: ASSEMBLE_CODE } },
    verify: { actionSucceeded: true },
  });
  const closeStep = canonicalBook.steps.find(
    (step) => step.goal && step.goal.startsWith("关闭本次发布用的 tab"),
  );
  if (!closeStep) throw new Error("doudian-publish-canonical 里找不到关闭 tab 步骤");
  const previewClose = JSON.parse(JSON.stringify(closeStep));
  // The canonical book closes AFTER navigating to the receipt list, so its
  // close gate is receiptReady. Preview never submits, so it stays on the form
  // page and createReady is the honest readiness signal there.
  previewClose.gate = { all: ["createReady"] };
  steps.push(previewClose);

  // The last gate step in the preview flow is check (createReady). The
  // canonical book's receipt/spec gates are not referenced by kept steps; a
  // minimal pages block plus the pages referenced by gates is enough.
  return {
    ...clone,
    name: "doudian-publish-preview",
    goal: "根据 canonical 填写抖店表单并运行填写检查，返回表单快照与检查问题；不保存草稿、不发布，完成后关闭窗口。",
    paramSchemaRef: "book-input-doudian-publish-preview@1",
    outputSchemaRef: "book-output-doudian-publish-preview@1",
    schemaVersion: 2,
    steps,
    outputSchema: PREVIEW_OUTPUT_SCHEMA,
  };
}

async function main() {
  const source = JSON.parse(await readFile(SOURCE, "utf8"));
  const preview = buildPreviewBook(source);
  const text = JSON.stringify(preview, null, 2) + "\n";
  if (process.argv.includes("--check")) {
    let current = "";
    try { current = await readFile(TARGET, "utf8"); } catch { current = ""; }
    if (current !== text) {
      console.error("resource/playbooks/doudian-publish-preview.json 与 generator 不一致，请运行 node scripts/build-publish-preview-book.mjs");
      process.exit(1);
    }
    return;
  }
  await writeFile(TARGET, text);
  process.stdout.write(`已生成 ${TARGET}\n`);
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  await main();
}
