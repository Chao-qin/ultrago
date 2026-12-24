import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installShopBook, shopContracts } from '../src/shop-book.mjs';

test('shop book output matches the bundled snapshot contract and leaves customized files alone', async t => {
  const library = fileURLToPath(new URL('../../../resource/playbooks/', import.meta.url));
  const contracts = await shopContracts(fileURLToPath(new URL('../../../.claude/skills/product-preprocess/', import.meta.url)));
  const dir = await mkdtemp(join(tmpdir(), 'shop-profile-'));
  t.after(() => rm(dir, { recursive: true }));
  await installShopBook(library, dir);
  const path = join(dir, 'doudian-shopprofile.json');
  const book = JSON.parse(await readFile(path, 'utf8'));
  for (const ref of [book.paramSchemaRef, book.outputSchemaRef, 'shop-profile@2', 'product-preprocess-config@2', 'canonical-product@8']) {
    assert.ok(contracts.some(s => s.name + '@' + s.version === ref), ref);
  }
  assert.equal(book.steps.at(-2).action.method, 'local.eval');
  const custom = JSON.stringify({ ...book, goal: 'custom' });
  for (const body of [custom, '{']) {
    await writeFile(path, body);
    await installShopBook(library, dir);
    assert.equal(await readFile(path, 'utf8'), body);
  }
});
