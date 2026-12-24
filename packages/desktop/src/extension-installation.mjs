import { createHash } from 'node:crypto';
import { access, cp, mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { extensionId } from './native-registration.mjs';

async function fingerprint(directory, hash = createHash('sha256'), parent = '') {
  for (const item of (await readdir(join(directory, parent), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (item.name === 'runtime-config.json') continue;
    const relative = join(parent, item.name);
    hash.update(JSON.stringify([relative, item.isDirectory()]));
    if (item.isDirectory()) await fingerprint(directory, hash, relative);
    else if (item.isFile()) hash.update(createHash('sha256').update(await readFile(join(directory, relative))).digest());
    else throw new Error('扩展包含不支持的文件类型。');
  }
  return hash;
}

export async function installExtension(source, destination) {
  const manifest = JSON.parse(await readFile(join(source, 'manifest.json'), 'utf8'));
  extensionId(manifest.key);
  if (typeof manifest.version !== 'string' || !manifest.version) throw new Error('无法读取扩展版本。');
  const expected = (await fingerprint(source)).digest('hex');
  const current = await fingerprint(destination).then((hash) => hash.digest('hex'), () => null);
  const hasRuntimeConfig = await access(join(destination, 'runtime-config.json')).then(() => true, () => false);
  if (current === expected && !hasRuntimeConfig) return manifest.version;

  const root = dirname(destination);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const backup = join(root, 'extension.previous');
  const temporary = await mkdtemp(join(root, 'extension-stage-'));
  const staged = join(temporary, 'extension');
  try {
    await cp(source, staged, { recursive: true, filter: (path) => basename(path) !== 'runtime-config.json' });
    if ((await fingerprint(staged)).digest('hex') !== expected) throw new Error('扩展文件在复制时发生变化，请重试。');
    if (current !== null) {
      await rm(backup, { recursive: true, force: true });
      await rename(destination, backup);
    } else {
      // A missing directory can follow an interrupted update. Preserve its backup until the new copy is active.
      await rm(destination, { recursive: true, force: true });
    }
    try { await rename(staged, destination); }
    catch (error) {
      await rename(backup, destination).catch(() => {});
      throw error;
    }
    await rm(backup, { recursive: true, force: true }).catch(() => {});
    return manifest.version;
  } finally {
    await rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
}
