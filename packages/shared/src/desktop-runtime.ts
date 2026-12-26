export function runtimePort(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('port must be an integer between 0 and 65535');
  }
  return port;
}

let active = false;
const activationCallbacks = new Set<() => void>();
const control = typeof process === 'undefined' ? undefined : (process as unknown as { parentPort?: { on(name: string, callback: (event: { data: { type?: string } }) => void): void } }).parentPort;
control?.on('message', ({ data }) => {
  if (data?.type === 'activate') {
    active = true;
    for (const callback of activationCallbacks) callback();
    activationCallbacks.clear();
  }
});

export function desktopRuntimeActive(): boolean {
  return typeof process === 'undefined' || process.env.BCP_DESKTOP !== '1' || active;
}

export function desktopAfterActivation(callback: () => void): () => void {
  if (desktopRuntimeActive()) callback();
  else activationCallbacks.add(callback);
  return () => { activationCallbacks.delete(callback); };
}

export function desktopReady(service: string, endpoints: Record<string, string>): void {
  if (typeof process === 'undefined' || process.env.BCP_DESKTOP !== '1') return;
  const parent = (process as unknown as { parentPort?: { postMessage(message: unknown): void } }).parentPort;
  if (!parent) throw new Error('desktop service requires its coordinator');
  parent.postMessage({ type: 'ready', version: 1, generation: process.env.BCP_DESKTOP_GENERATION, service, endpoints });
}

/** Constant-time string comparison without node:crypto, which the extension that also loads this file lacks. */
function sameSecret(actual: string | undefined, expected: string): boolean {
  if (typeof actual !== 'string' || actual.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < expected.length; index++) difference |= actual.charCodeAt(index) ^ expected.charCodeAt(index);
  return difference === 0;
}

function isPublicApiPath(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    // Decode first so `%2e%2e` cannot hide a traversal behind the prefix.
    const path = decodeURIComponent(rawUrl.split('?')[0]).toLowerCase();
    if (path.includes('\\') || path.includes('//')) return false;
    if (path.split('/').some((segment) => segment === '.' || segment === '..')) return false;
    return path === '/api/v1' || path.startsWith('/api/v1/');
  } catch {
    return false;
  }
}

export function desktopHttpGuard(
  req: { headers: { authorization?: string }; url?: string },
  res: { statusCode: number; end(body: string): unknown },
  next: () => void,
): void {
  if (typeof process !== 'undefined' && process.env.BCP_DESKTOP === '1') {
    // The public API carries its own per-key auth in PublicApiGuard, so it must
    // reach the console without the desktop launch token. Only that namespace
    // is exempt; every other route stays behind the desktop credential.
    const publicApi = isPublicApiPath(req.url);
    if (!publicApi && (
      !process.env.BCP_DESKTOP_TOKEN || !sameSecret(req.headers.authorization, `Bearer ${process.env.BCP_DESKTOP_TOKEN}`)
    )) {
      res.statusCode = 401;
      res.end('Unauthorized');
      return;
    }
  }
  next();
}
