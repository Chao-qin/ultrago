import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { splitOutputProblems, validateOutput } from '@bcp/shared';
import { runLocalEval } from './local-actions.js';
import { extractOutputs } from './delivery-executor.js';
import type { PlaybackStepResult } from './playback.js';

const book = JSON.parse(readFileSync(new URL('../../../resource/playbooks/doudian-shopprofile.json', import.meta.url), 'utf8'));
const schema = JSON.parse(readFileSync(new URL('../../../.claude/skills/product-preprocess/doudian-shop-profile.schema.json', import.meta.url), 'utf8'));
const assemblyIndex = book.steps.findIndex((step: { action?: { method?: string } }) => step.action?.method === 'local.eval');
assert.notEqual(assemblyIndex, -1, 'shopprofile must have a final local.eval that assembles its output');
const assembly = book.steps[assemblyIndex];
const code = (assembly.action.params.code as string[]).join('\n');
const result = (index: number, method: string, goal: string, value: unknown): PlaybackStepResult => ({ index, method, goal, value });

const identityStep = book.steps.findIndex((step: { goal: string }) => step.goal.startsWith('采集店铺身份资料'));
const contactStep = book.steps.findIndex((step: { goal: string }) => step.goal.startsWith('返回合并后的店铺 profile 结果'));
assert.notEqual(identityStep, -1);
assert.notEqual(contactStep, -1);

const IDENTITY = {
  shopId: '256462896',
  shopName: '水臀噜噜潮玩店',
  status: '正常营业',
  shopType: '个人店',
  openedAt: '2025年12月08日',
  sourceUrl: 'https://fxg.jinritemai.com/ffa/grs-new/qualification/common-tools',
  capturedAt: '2026-12-21T00:37:32.623Z',
};
const CONTACT = {
  serviceMobile: '19521150609',
  sourceUrl: 'https://fxg.jinritemai.com/ffa/maftersale/aftersale/contact',
  capturedAt: '2026-12-21T00:37:38.390Z',
};

function assemble(identity: unknown, contact: unknown, extra: PlaybackStepResult[] = []) {
  const results: PlaybackStepResult[] = [
    result(0, 'browser.newWindow', '打开当前店铺管理页并等待店铺资料出现', { windowId: 1, tabId: 2 }),
    result(identityStep, 'browser.eval', book.steps[identityStep].goal, { value: identity }),
    result(contactStep - 1, 'browser.navigate', book.steps[contactStep - 1].goal, { tabId: 2 }),
    result(contactStep, 'browser.eval', book.steps[contactStep].goal, { value: contact }),
    ...extra,
  ];
  assert.equal(assembly.action.method, 'local.eval');
  const value = runLocalEval(code, results);
  // closeTab runs AFTER the assembly; extractOutputs must still pick the local.eval value.
  return extractOutputs([...results, result(assemblyIndex, 'local.eval', assembly.goal, value), result(assemblyIndex + 1, 'browser.closeTab', '关闭 tab', { closed: true })]);
}

test('doudian-shopprofile produces a schema-valid profile from identity + contact steps', () => {
  const output = assemble(IDENTITY, CONTACT);
  assert.deepEqual(output, { ...IDENTITY, serviceMobile: CONTACT.serviceMobile });
  const { violations, notices } = splitOutputProblems(validateOutput(schema, output));
  assert.deepEqual(violations, []);
  assert.ok(notices.every((n) => n.includes('format')), `unexpected schema notices: ${notices.join('; ')}`);
  assert.equal(assembly.verify.actionSucceeded, true);
  assert.equal(assembly.onFail, 'escalate');
  assert.equal(book.steps[assemblyIndex + 1].action.method, 'browser.closeTab');
});

test('doudian-shopprofile omits optional fields when absent and rejects missing identity', () => {
  const output = assemble({ ...IDENTITY, shopType: undefined, openedAt: null }, { serviceMobile: null }) as Record<string, unknown>;
  assert.deepEqual(output, {
    shopId: IDENTITY.shopId,
    shopName: IDENTITY.shopName,
    status: IDENTITY.status,
    sourceUrl: IDENTITY.sourceUrl,
    capturedAt: IDENTITY.capturedAt,
  });
  assert.throws(() => assemble({ shopId: '' }, CONTACT), /incomplete shop profile|missing required/i);
  assert.throws(() => assemble(IDENTITY, null), /missing upstream step|invalid shop contact/i);
});
