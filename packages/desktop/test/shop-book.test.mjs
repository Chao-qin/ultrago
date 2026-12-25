import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOOK_UPGRADES, installBundledBooks, installShopBook, shopContracts } from '../src/shop-book.mjs';

const library = fileURLToPath(new URL('../../../resource/playbooks/', import.meta.url));

test('shop book output matches the bundled snapshot contract and leaves customized files alone', async t => {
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

test('bundled DouDian books install fresh, upgrade shipped releases, and keep user edits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bundled-books-'));
  t.after(() => rm(dir, { recursive: true }));
  const fresh = await installBundledBooks(library, dir);
  for (const name of ['doudian-publish-canonical', 'doudian-image-text-publish', 'doudian-after-watch-config', 'doudian-freight-templates']) {
    assert.ok(fresh.includes(name), `${name} 应被安装`);
    assert.equal(await readFile(join(dir, `${name}.json`), 'utf8'), await readFile(join(library, `${name}.json`), 'utf8'));
  }
  const path = join(dir, 'doudian-publish-canonical.json');
  const shipped = JSON.parse(await readFile(path, 'utf8'));
  // A copy from the initial release (68b3dea) still opens the bare create URL.
  const stale = structuredClone(shipped);
  stale.steps[0].goal = '在独立窗口打开抖店商品发布页并等待其水合（URL 到位不等于可用，以主图上传槽出现为准）';
  stale.steps[0].action.params.url = 'https://fxg.jinritemai.com/ffa/g/create';
  stale.steps[8].action.params.name = '请输入2-60个字符';
  stale.steps[8].verify.elementValue.name = '请输入2-60个字符';
  const staleBody = JSON.stringify(stale);
  const staleHash = createHash('sha256').update(JSON.stringify(stale)).digest('hex');
  assert.ok(BOOK_UPGRADES['doudian-publish-canonical'].has(staleHash), '旧版指纹应覆盖这个形状');
  await writeFile(path, staleBody);
  await installBundledBooks(library, dir);
  assert.equal(await readFile(path, 'utf8'), await readFile(join(library, 'doudian-publish-canonical.json'), 'utf8'), '旧版随包书应升级');
  const edited = JSON.stringify({ ...shipped, goal: '我的修改' });
  await writeFile(path, edited);
  await installBundledBooks(library, dir);
  assert.equal(await readFile(path, 'utf8'), edited, '用户改过的书不应被覆盖');
});
