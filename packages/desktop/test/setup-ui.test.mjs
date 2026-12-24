import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const page = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
const ui = await readFile(new URL('../ui/setup.mjs', import.meta.url), 'utf8');
const main = await readFile(new URL('../src/main.mjs', import.meta.url), 'utf8');
const start = main.indexOf('actions = {');
// The preload bridge forwards these names as they are; a button naming one the client does not implement just
// does nothing, which is exactly the kind of mistake the page cannot show.
const actions = new Set([...main.slice(start, main.indexOf('\n      };', start)).matchAll(/^ {8}(\w+):/gm)].map((match) => match[1]));

test('every action the setup page asks for exists in the client', () => {
  const used = new Set([...page.matchAll(/data-action="([^"]+)"/g)].map((match) => match[1]));
  assert.ok(used.size > 10, '页面按钮没有被读到');
  for (const name of used) assert.ok(actions.has(name), `准备页调用了客户端没有的 action：${name}`);
});

test('the extension guide offers assisted setup and manual fallbacks', () => {
  assert.match(page, /id="extension-assist"/);
  assert.match(page, /id="extension-install"/);
  assert.match(page, /id="extension-copy"/);
  assert.match(page, /data-action="extensionFolder"/);
  assert.match(page, /id="extension-copy-status" role="status"/);
  assert.match(ui, /openExtensionInstaller/);
  assert.ok(actions.has('openExtensionInstaller'));
  assert.ok(actions.has('copyExtensionFolder'));
  assert.match(main, /clipboard\.writeText\(folder\)/);
});
