import { useLocation } from 'react-router-dom';

/**
 * Where a detail page's 返回 goes.
 *
 * Default is the logical parent list (`/flow-runs`, `/runs`, `/books`). A list
 * that wants its filters preserved hands the detail page `state.backTo`, and
 * that wins — but only when it is a real in-app path that is not the page you
 * are already on. A stale or malformed state must never turn 返回 into a dead
 * end or a reload of the same page, which is exactly what `nav(-1)` did when a
 * detail page was opened directly from a link.
 */
export function resolveBackTarget(
  pathname: string,
  search: string,
  state: unknown,
  fallback: string,
): string {
  const from = (state as { backTo?: unknown } | null)?.backTo;
  if (typeof from !== 'string' || !from.startsWith('/')) return fallback;
  // `//evil.example` starts at the current origin but still reads like a path;
  // treat it as malformed rather than letting the router interpret it.
  if (from.startsWith('//')) return fallback;
  if (from === `${pathname}${search}`) return fallback;
  return from;
}

export function useBackTo(fallback: string): string {
  const location = useLocation();
  return resolveBackTarget(location.pathname, location.search, location.state, fallback);
}