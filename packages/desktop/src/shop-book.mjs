import { createHash } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Parsed JSON fingerprints of the two releases before the output assembly
// step (68b3dea, b014ca0). Never replace a user-edited playbook.
const previous = new Set([
  '562558329dc0efda2793d63da66d2edfefe2cf2b8de1cc1c9119ce0b71606f17',
  '31542fad48f86902d5508f6b0e8487757fab27a4a9f968df2cd7d42766c62b12',
]);

export async function installShopBook(library, destination) {
  const filename = 'doudian-shopprofile.json';
  const source = await readFile(join(library, filename), 'utf8');
  const path = join(destination, filename);
  let existing;
  try { existing = await readFile(path, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await writeFile(path, source, { flag: 'wx' });
    return;
  }
  let parsed;
  try { parsed = JSON.parse(existing); } catch { return; }
  const hash = createHash('sha256').update(JSON.stringify(parsed)).digest('hex');
  if (!previous.has(hash)) return;
  const temp = path + '.' + process.pid + '.tmp';
  await writeFile(temp, source, { flag: 'wx' });
  try {
    if (await readFile(path, 'utf8') === existing) await rename(temp, path);
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export async function shopContracts(directory) {
  const inputs = { name: 'book-input-doudian-shopprofile', version: 1, kind: 'book_input',
    jsonSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', title: 'doudian-shopprofile 入参契约',
      type: 'object', additionalProperties: false, required: [], properties: {} } };
  const contracts = [inputs];
  for (const [name, version, kind, entity] of [
    ['doudian-shop-profile', 1, 'entity', 'shop'],
    ['shop-profile', 2, 'config', 'shop'],
    ['product-preprocess-config', 2, 'config', 'product'],
  ]) {
    contracts.push({ name, version, kind, entity, jsonSchema: JSON.parse(await readFile(join(directory, name + '.schema.json'), 'utf8')) });
  }
  contracts.push({ name: 'canonical-product', version: 8, kind: 'canonical', entity: 'product',
    jsonSchema: JSON.parse(await readFile(join(directory, 'canonical.schema.json'), 'utf8')) });
  return contracts;
}
