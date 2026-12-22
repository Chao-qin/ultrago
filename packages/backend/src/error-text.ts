/**
 * Readable text for anything thrown.
 *
 * `String(error)` on a plain object yields `[object Object]`, which is what
 * every failed browser step recorded: the browser layer throws
 * `{ code, message }` (a BrowserError), not an `Error`. A full flow run then
 * failed at step 0 with the reason「[object Object]」on the run detail page —
 * the one place a user goes to find out why.
 */
export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message) {
      return typeof code === 'string' && code ? `${code}: ${message}` : message;
    }
    try {
      const json = JSON.stringify(error);
      if (json) return json.length > 2_000 ? `${json.slice(0, 2_000)}…` : json;
    } catch {
      /* fall through to String() */
    }
  }
  return String(error);
}
