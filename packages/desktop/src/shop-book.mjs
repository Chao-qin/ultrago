import { createHash } from 'node:crypto';
import { readFileSync, renameSync } from 'node:fs';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Playbooks the desktop package ships and the parsed-JSON fingerprints of the
 * releases that came before them. An existing user copy is replaced only when
 * its content matches one of those fingerprints; anything else (a user edit, a
 * hand-recorded book) is left alone. Keys are the file names under templates/.
 */
export const BOOK_UPGRADES = {
  'doudian-shopprofile': new Set([
    // 68b3dea, b014ca0
    '562558329dc0efda2793d63da66d2edfefe2cf2b8de1cc1c9119ce0b71606f17',
    '31542fad48f86902d5508f6b0e8487757fab27a4a9f968df2cd7d42766c62b12',
  ]),
  'doudian-publish-canonical': new Set([
    // 68b3dea: opened the bare /ffa/g/create URL, which now lands on the new AI
    // material page instead of the legacy form with the five upload slots.
    '8d977fcba4d7a58fe48b7757a9f4ff79e9bfc8dd29445d68fcbb65940dd99359',
    // b014ca0: opens the legacy form via category_leaf_id and follows the
    // updated title placeholder.
    '579edd141cbb8e193f7d92bd25e7d4906e6909ce1c02ecbaf74c35a52376414d',
    // dd73698: consumes 1688 capture enrichment fields (video/weight/qualifications)
    // and supports multi-input measure attributes from category schema.
    'f9d4a315f54af5e051a2e2d73a1c06f1cb386321c151a64e09cbb0a64d94a66f',
  ]),
  'doudian-publish-preview': new Set([]),
  'doudian-image-text-publish': new Set([
    // 68b3dea
    'f12a851416057490b9d02e826ad31295ac8edc4932baca1518be5045c1a7afba',
  ]),
  'doudian-after-watch-config': new Set([
    // 68b3dea
    '3067911ba8b3697568cd78598a237ac6d248783d8d8f37710c3602a67b221a13',
  ]),
  'doudian-freight-templates': new Set([
    // 68b3dea
    'c20adb508acfa02493fe393745719e2b07039b3a7d626cd73ab07e010389620b',
  ]),
};

function fingerprint(text) {
  try {
    return createHash('sha256').update(JSON.stringify(JSON.parse(text))).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Copy bundled playbooks into the user's playbooks directory and upgrade copies
 * that still match a previously shipped release. A missing file is written;
 * an unparseable or customized file is kept as-is.
 */
export async function installBundledBooks(library, destination, upgrades = BOOK_UPGRADES) {
  const installed = [];
  for (const [filename, previous] of Object.entries(upgrades)) {
    const source = await readFile(join(library, `${filename}.json`), 'utf8');
    const path = join(destination, `${filename}.json`);
    let existing;
    try { existing = await readFile(path, 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await writeFile(path, source, { flag: 'wx' });
      installed.push(filename);
      continue;
    }
    const hash = fingerprint(existing);
    if (!hash || !previous.has(hash)) continue;
    const temp = path + '.' + process.pid + '.tmp';
    await writeFile(temp, source, { flag: 'wx' });
    try {
      // Check and rename back-to-back without an await between them: an async
      // gap here would let an in-process save land between the two. A separate
      // editor process still can; there is no portable atomic compare-and-swap
      // for files, and the alternative (always overwrite) loses real edits.
      if (readFileSync(path, 'utf8') === existing) renameSync(temp, path);
    } finally {
      await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    installed.push(filename);
  }
  return installed;
}

/** Kept for callers that only need the shop-profile book. */
export async function installShopBook(library, destination) {
  return installBundledBooks(library, destination, { 'doudian-shopprofile': BOOK_UPGRADES['doudian-shopprofile'] });
}

export async function shopContracts(directory) {
  const inputs = { name: 'book-input-doudian-shopprofile', version: 1, kind: 'book_input',
    jsonSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', title: 'doudian-shopprofile 入参契约',
      type: 'object', additionalProperties: false, required: [], properties: {} } };
  const contracts = [inputs];
  for (const [name, version, kind, entity] of [
    ['doudian-shop-profile', 1, 'entity', 'shop'],
    ['shop-profile', 2, 'config', 'shop'],
    ['product-preprocess-config', 3, 'config', 'product'],
  ]) {
    contracts.push({ name, version, kind, entity, jsonSchema: JSON.parse(await readFile(join(directory, name + '.schema.json'), 'utf8')) });
  }
  contracts.push({ name: 'canonical-product', version: 10, kind: 'canonical', entity: 'product',
    jsonSchema: JSON.parse(await readFile(join(directory, 'canonical.schema.json'), 'utf8')) });
  return contracts;
}
