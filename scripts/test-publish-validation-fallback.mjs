import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const book = JSON.parse(readFileSync(new URL('../resource/playbooks/doudian-publish-canonical.json', import.meta.url), 'utf8'));
const intentStep = book.steps.find((step) => step.goal?.startsWith('解析兼容发布落点'));
const validation = book.steps.find((step) => step.action?.params?.code?.some((line) => line.includes(".find(b => (b.innerText || '').trim() === '填写检查')")));
const submit = book.steps.find((step) => step.action?.params?.code?.some((line) => line.includes("const want = mode === 'publish'")));
const receiptReload = book.steps.find((step) => step.goal?.startsWith('独立刷新回执页'));
const receiptRead = book.steps.find((step) => step.goal?.startsWith('读回执页全文'));
const receiptCollect = book.steps.find((step) => step.goal?.startsWith('将本次回执读数归集为商品发布产出'));

test('publish-eligibility mode logic lives only in the compatibility intent step', () => {
  assert.ok(intentStep, 'missing compatibility intent step');
  const intentCode = intentStep.action.params.code.join('\n');
  assert.match(intentCode, /publication\.canPublish/);
  assert.doesNotMatch(validation.action.params.code.join('\n'), /publication|canPublish/);
  assert.doesNotMatch(submit.action.params.code.join('\n'), /publication|canPublish/);
});

function harness(errors, requestedMode = 'publish', publication = { canPublish: false, canDraft: false, missingRequired: [] }, { hasResponse = true, quietNetwork = true, quietDom = true } = {}) {
  const storage = new Map();
  const clicks = [];
  const product = { title: { text: '测试商品标题' } };
  const location = { origin: 'https://fxg.jinritemai.com', pathname: '/ffa/g/create' };
  Object.defineProperty(location, 'href', {
    get: () => location.origin + location.pathname,
    set: (url) => { location.pathname = new URL(url).pathname; },
  });
  const element = (text) => ({
    textContent: text, innerText: text, children: [], parentElement: null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
    scrollIntoView() {},
    contains: () => false,
    dispatchEvent(event) {
      if (event.type === 'click') {
        clicks.push(text);
        if (text !== '填写检查') document.body.innerText = '保存成功';
      }
    },
  });
  const button = element('填写检查');
  const tags = errors.map((error) => ({ ...element('错误'), parentElement: element(error) }));
  const row = { innerText: `${product.title.text} ID:123456789012 草稿`,
    querySelectorAll: () => [], __reactFiber$test: { memoizedProps: { record: { product_id: '123456789012' } } } };
  const document = {
    body: { innerText: '' }, elementFromPoint: () => null,
    querySelectorAll(selector) {
      if (selector === 'button') return [button];
      if (selector === '.sp-tag-content') return tags;
      if (selector === 'button,span,div') return [element('保存草稿'), element('发布商品')];
      if (selector === 'tr,[class*=row]') return [row];
      return [];
    },
  };
  const context = {
    document, location, bcpDeadline: Date.now() + 60_000,
    performance: {
      now: () => 20,
      getEntriesByType: () => [
        { startTime: 10, responseEnd: 15, initiatorType: 'fetch' },
        ...(hasResponse && clicks.includes('填写检查') ? [{ startTime: 21, responseEnd: 25, initiatorType: 'xmlhttprequest' }] : []),
      ],
    },
    bcpWait: {
      sleep: async () => {},
      until: async (fn) => { for (let i = 0; i < 5; i += 1) { const value = await fn(); if (value) return value; } return null; },
      netIdle: async () => quietNetwork,
      domQuiet: async () => quietDom,
    },
    setTimeout: (callback) => callback(),
    bcpDom: {
      visible: () => true,
      press: (target) => { target.dispatchEvent({ type: 'click' }); return true; },
    },
    sessionStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    MouseEvent: class { constructor(type) { this.type = type; } },
    PointerEvent: class { constructor(type) { this.type = type; } },
  };
  context.window = context;
  context.addEventListener = () => {};
  const run = (code) => runInNewContext(code.join('\n')
    .replaceAll('{{mode}}', requestedMode)
    .replaceAll('{{publication}}', JSON.stringify(publication))
    .replaceAll('{{product.title.text}}', product.title.text)
    .replaceAll('{{product}}', JSON.stringify(product)), context);
  return { run, clicks, location, storage };
}

test('publish falls back to draft after platform validation errors and keeps error text', async () => {
  const h = harness(['适用年龄必填']);
  const intent = await h.run(intentStep.action.params.code);
  assert.equal(intent.intendedMode, 'publish');
  assert.equal(intent.requestedMode, 'publish');
  const checked = await h.run(validation.action.params.code);
  assert.equal(checked.ok, true);
  assert.equal(checked.mode, 'draft');
  assert.equal(checked.checkErrors.length, 1);
  assert.equal(checked.checkErrors[0], '适用年龄必填');
  assert.equal(await h.run(validation.verify.evalCheck.code), true);
  const submitted = await h.run(submit.action.params.code);
  assert.equal(submitted.mode, 'draft');
  assert.equal(h.clicks.includes('发布商品'), false);
  assert.equal(h.clicks.at(-1), '保存草稿');
  assert.equal(h.location.pathname, '/ffa/g/draft');
});

test('complete fields publish; explicit draft remains draft', async () => {
  for (const mode of ['publish', 'draft']) {
    const h = harness([], mode);
    await h.run(intentStep.action.params.code);
    assert.equal((await h.run(validation.action.params.code)).mode, mode);
    assert.equal(await h.run(validation.verify.evalCheck.code), true);
    assert.equal((await h.run(submit.action.params.code)).mode, mode);
    assert.equal(h.clicks.at(-1), mode === 'publish' ? '发布商品' : '保存草稿');
  }
});

test('auto compatibility mode resolves publish or draft before the check step', async () => {
  for (const canPublish of [true, false]) {
    const h = harness([], 'auto', { canPublish, canDraft: true, missingRequired: canPublish ? [] : ['资质'] });
    const intent = await h.run(intentStep.action.params.code);
    assert.equal(intent.intendedMode, canPublish ? 'publish' : 'draft');
    assert.equal(await h.run(intentStep.verify.evalCheck.code), true);
    const checked = await h.run(validation.action.params.code);
    assert.equal(checked.mode, canPublish ? 'publish' : 'draft');
    assert.equal(await h.run(validation.verify.evalCheck.code), true);
    assert.equal((await h.run(submit.action.params.code)).mode, checked.mode);
  }
});

test('auto compatibility mode cannot submit a blocked or malformed eligibility decision', async () => {
  for (const publication of [undefined, { canPublish: true, canDraft: false }, { canPublish: 'false', canDraft: true }]) {
    const h = harness([], 'auto', publication);
    await assert.rejects(async () => h.run(intentStep.action.params.code), /publication/i);
    assert.equal((await h.run(submit.action.params.code)).ok, false);
    assert.deepEqual(h.clicks.filter((label) => label !== '填写检查'), []);
  }
});

test('check step rejects auto without an intent and preview rejects auto entirely', async () => {
  const h = harness([], 'auto', { canPublish: true, canDraft: true, missingRequired: [] });
  const checked = await h.run(validation.action.params.code);
  assert.equal(checked.ok, false);
  assert.match(checked.reason, /发布落点解析结果/);
});

test('a check timeout clears stale evidence and prevents submitting', async () => {
  const h = harness([], 'publish', undefined, { hasResponse: false });
  h.storage.set('bcp:doudian:submission', JSON.stringify({
    checked: true, requestedMode: 'publish', mode: 'publish', checkErrors: [],
  }));
  const checked = await h.run(validation.action.params.code);
  assert.equal(checked.ok, false);
  assert.match(checked.reason, /未确认抖店填写检查已完成/);
  assert.equal(checked.stage, 'response');
  assert.equal(await h.run(validation.verify.evalCheck.code), false);
  assert.equal((await h.run(submit.action.params.code)).ok, false);
  assert.deepEqual(h.clicks, ['填写检查']);
});

test('submission requires a completed validation result', async () => {
  const h = harness([]);
  assert.equal((await h.run(submit.action.params.code)).ok, false);
  assert.deepEqual(h.clicks, []);
});

test('receipt refresh is an explicit reload and readback has no navigation side effect', () => {
  assert.equal(receiptReload?.action?.method, 'browser.reload');
  assert.deepEqual(receiptReload?.after, { all: ['receiptReady'] });
  assert.equal(receiptRead?.action?.method, 'browser.readContent');
  assert.equal(receiptCollect?.action?.method, 'local.eval');
  const receiptCode = receiptRead.action.params ? JSON.stringify(receiptRead.action.params) : '';
  assert.doesNotMatch(receiptCode, /location\.reload\(\)/);
  assert.match(receiptCollect.action.params.code.join('\n'), /missing submit receipt/);
});

test('category wait gate and action accept the same clickable entry elements', () => {
  const categoryStep = book.steps.find((step) => step.goal?.startsWith('等抖店的自动类目匹配落定'));
  assert.ok(categoryStep, 'missing category prefill step');
  const actionCode = categoryStep.action.params.code.join('\n');
  const gateCode = book.pages.doudian.signals.categoryPrefillSettled.condition.script.code.join('\n');
  assert.match(actionCode, /querySelectorAll\('span,a,button,div'\)/);
  assert.match(actionCode, /const deadline = Math\.min\(DL, Date\.now\(\) \+ 25000\)/);
  assert.match(actionCode, /body: \(document\.body\.innerText/);
  assert.doesNotMatch(gateCode, /更多推荐/, 'gate must not pass on an entry the action cannot click');
  assert.match(gateCode, /\^\(手动选择类目\|修改\)\$/);
});

for (const [stage, options] of [['network', { quietNetwork: false }], ['dom', { quietDom: false }]]) {
  test('check remains blocking on ' + stage + ' timeout', async () => {
    const h = harness([], 'publish', undefined, options);
    const checked = await h.run(validation.action.params.code);
    assert.equal(checked.stage, stage);
    assert.equal(checked.ok, false);
    assert.equal(await h.run(validation.verify.evalCheck.code), false);
    assert.equal((await h.run(submit.action.params.code)).ok, false);
    assert.deepEqual(h.clicks, ['填写检查']);
  });
}
