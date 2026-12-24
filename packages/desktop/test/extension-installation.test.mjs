import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installExtension } from '../src/extension-installation.mjs';
import { NATIVE_HOST, macHostDirectory, registerNativeHost } from '../src/native-registration.mjs';

test('all browser resources survive removal of the temporary application bundle', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ultrago-extension-install-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const extension = join(root, 'build', 'extension');
  const native = join(root, 'build', 'host');
  const userData = join(root, 'profile');
  const installed = join(userData, 'browser-bridge', 'extension');
  await mkdir(extension, { recursive: true });
  await writeFile(native, 'host binary');
  await writeFile(join(extension, 'manifest.json'), JSON.stringify({ version: '0.1.8', key: 'a2V5' }));
  await writeFile(join(extension, 'background.js'), 'first build');
  await writeFile(join(extension, 'runtime-config.json'), '{}');

  assert.equal(await installExtension(extension, installed), '0.1.8');
  await assert.rejects(readFile(join(installed, 'runtime-config.json')), { code: 'ENOENT' });

  await writeFile(join(extension, 'background.js'), 'second build with the same version');
  await installExtension(extension, installed);
  await registerNativeHost({ native, extension, userData }, { platform: 'darwin', home: root, persistHost: true });
  await rm(join(root, 'build'), { recursive: true });
  const host = JSON.parse(await readFile(join(macHostDirectory(root), `${NATIVE_HOST}.json`), 'utf8'));
  assert.equal(await readFile(host.path, 'utf8'), 'host binary');
  assert.equal(await readFile(join(installed, 'background.js'), 'utf8'), 'second build with the same version');
  await assert.rejects(installExtension(extension, installed), { code: 'ENOENT' });
  assert.equal(await readFile(join(installed, 'background.js'), 'utf8'), 'second build with the same version');
});
