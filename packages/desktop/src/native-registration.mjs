import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, access, mkdir, chmod, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const NATIVE_HOST = 'com.ultrago.desktop';
export function extensionId(key) {
  if (!key) throw new Error('扩展缺少固定公钥，无法注册连接宿主。');
  return [...createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32)]
    .map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

/** Chrome reads a current user's native messaging hosts from this folder on macOS; Windows uses the registry. */
export const macHostDirectory = (home) => join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts');

async function writeAtomically(file, data, mode, executable = false) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, data, { mode });
    if (executable) await chmod(temporary, mode);
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }).catch(() => {}); }
}

async function persistentHost(paths, platform) {
  const binary = await readFile(paths.native);
  const hash = createHash('sha256').update(binary).digest('hex');
  const directory = join(paths.userData, 'browser-bridge', 'hosts');
  const file = join(directory, `${hash}${platform === 'win32' ? '.exe' : ''}`);
  const existing = await readFile(file).catch(() => null);
  if (!existing?.equals(binary)) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeAtomically(file, binary, 0o700, platform !== 'win32');
  }
  return file;
}

export async function registerNativeHost(paths, { platform = process.platform, home = homedir(), run = promisify(execFile), persistHost = false } = {}) {
  if (platform !== 'win32' && platform !== 'darwin') throw new Error('当前内测连接宿主仅支持 Windows 和 macOS。');
  await access(paths.native);
  const manifest = JSON.parse(await readFile(join(paths.extension, 'manifest.json'), 'utf8'));
  const native = persistHost ? await persistentHost(paths, platform) : paths.native;
  const host = JSON.stringify({ name: NATIVE_HOST, description: 'UltraGo desktop connection', path: native, type: 'stdio', allowed_origins: [`chrome-extension://${extensionId(manifest.key)}/`] });
  if (platform === 'darwin') {
    const directory = macHostDirectory(home);
    await mkdir(directory, { recursive: true });
    await writeAtomically(join(directory, `${NATIVE_HOST}.json`), host, 0o644);
    return;
  }
  const file = join(paths.userData, 'native-host.json');
  await writeAtomically(file, host, 0o600);
  await run('reg.exe', ['ADD', `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST}`, '/ve', '/t', 'REG_SZ', '/d', file, '/f'], { windowsHide: true, timeout: 15_000 });
}
