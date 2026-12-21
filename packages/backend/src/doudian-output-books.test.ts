import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { splitOutputProblems, validateOutput } from '@bcp/shared';
import { runLocalEval } from './local-actions.js';
import { extractOutputs } from './delivery-executor.js';
import type { PlaybackStepResult } from './playback.js';

type Book = {
  outputSchema: Record<string, unknown>;
  steps: Array<{ goal: string; action?: { method?: string; params?: Record<string, unknown> }; verify?: Record<string, unknown>; onFail?: string }>;
};
const loadBook = (name: string): Book => JSON.parse(readFileSync(new URL(`../../../resource/playbooks/${name}.json`, import.meta.url), 'utf8'));
const result = (index: number, method: string, goal: string, value: unknown): PlaybackStepResult => ({ index, method, goal, value });

const CASES = [
  {
    name: 'doudian-after-watch-config',
    receiptPrefix: '读回执：',
    fixture: {
      ok: true,
      itemId: '7683103769134976282',
      commit: 'dry-run',
      submitted: false,
      statusBefore: '待配置',
      statusAfter: null,
      preflight: { ok: true, productCount: 1, keywordCount: 1, primary: null, problems: [] },
      reason: 'commit=dry-run：配置已按入参填好并通过自检，但没有提交',
    },
  },
  {
    name: 'doudian-image-text-publish',
    receiptPrefix: '去「图文管理」把这一条的回执读回来',
    fixture: {
      ok: true,
      mode: 'plain',
      requestedMode: 'plain',
      commit: 'dry-run',
      published: false,
      itemId: null,
      status: 'dry-run',
      quota: null,
      note: '',
      preflight: { ok: true, title: '图文标题' },
      reason: 'commit=dry-run：表单已按入参填好并通过自检，但没有发布',
    },
  },
];

for (const { name, receiptPrefix, fixture } of CASES) {
  test(`${name} delivers its receipt step value as the SchemaRecord output`, () => {
    const book = loadBook(name);
    const assemblyIndex = book.steps.findIndex((step) => step.action?.method === 'local.eval');
    assert.notEqual(assemblyIndex, -1, `${name} must have a final local.eval`);
    const assembly = book.steps[assemblyIndex];
    const code = ((assembly.action?.params as { code?: string[] } | undefined)?.code ?? []).join('\n');
    const receiptIndex = book.steps.findIndex((step) => step.goal.startsWith(receiptPrefix));
    assert.notEqual(receiptIndex, -1, `${name} must keep its receipt step goal prefix`);
    const receiptGoal = book.steps[receiptIndex].goal;

    // browser.eval results arrive wrapped as { value: <returned value> } in results.
    const results: PlaybackStepResult[] = [
      result(0, 'browser.newWindow', '打开页面', { tabId: 1 }),
      result(receiptIndex, 'browser.eval', receiptGoal, { value: fixture }),
    ];
    assert.equal(assembly.action?.method, 'local.eval');
    const value = runLocalEval(code, results);
    const output = extractOutputs([
      ...results,
      result(assemblyIndex, 'local.eval', assembly.goal, value),
      result(assemblyIndex + 1, 'browser.closeTab', '关闭 tab', { closed: true }),
    ]);
    assert.deepEqual(output, fixture);
    const { violations } = splitOutputProblems(validateOutput(book.outputSchema, output));
    assert.deepEqual(violations, []);
    assert.equal(assembly.verify?.actionSucceeded, true);
    assert.equal(assembly.onFail, 'escalate');
    assert.equal(book.steps[assemblyIndex + 1].action?.method, 'browser.closeTab');
  });

  test(`${name} fails loudly when the receipt result is missing or malformed`, () => {
    const book = loadBook(name);
    const assemblyIndex = book.steps.findIndex((step) => step.action?.method === 'local.eval');
    const assembly = book.steps[assemblyIndex];
    const code = ((assembly.action?.params as { code?: string[] } | undefined)?.code ?? []).join('\n');
    assert.throws(() => runLocalEval(code, []), /missing .* receipt result/i);
    assert.throws(
      () => runLocalEval(code, [result(1, 'browser.eval', book.steps.find((s) => s.goal.startsWith(receiptPrefix))!.goal, { value: { ok: true } })]),
      /incomplete .* output/i,
    );
  });
}
