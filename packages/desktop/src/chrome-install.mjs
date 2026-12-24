import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

export async function extensionArgs(platform, home, env, url) {
  const root = platform === 'darwin'
    ? join(home, 'Library', 'Application Support', 'Google', 'Chrome')
    : platform === 'win32' && env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Google', 'Chrome', 'User Data');
  if (!root) return [url];
  try {
    const { profile } = JSON.parse(await readFile(join(root, 'Local State'), 'utf8'));
    const name = profile.last_used;
    const entry = profile.info_cache?.[name];
    // Never create a profile from stale metadata or guess another user's profile.
    if (typeof name === 'string' && /^(Default|Profile [0-9]+)$/.test(name)
        && entry && !entry.is_omitted && !entry.signin_required
        && (await stat(join(root, name, 'Preferences'))).isFile()) {
      return [`--profile-directory=${name}`, url];
    }
  } catch {
    // First run, unreadable state or removed profile: let Chrome choose.
  }
  return [url];
}
