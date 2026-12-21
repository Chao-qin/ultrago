import { useLocation } from 'react-router-dom';

/**
 * Where a detail page's 返回 goes, and what the button calls it.
 *
 * Default is the logical parent list (`/flow-runs`, `/runs`, `/books`). A page
 * that knows a more specific origin — 定时任务 linking to a Book, the flow
 * editor opening a run, the dashboard linking to a failed run — hands the
 * detail page `state.backTo` / `state.backLabel`, and that wins. The label
 * travels with the target so the button never says「返回 Books」while actually
 * going back to 定时任务.
 *
 * Only a real in-app path is accepted. A stale or malformed state must never
 * turn 返回 into a dead end or a reload of the same page, which is exactly what
 * `nav(-1)` did when a detail page was opened directly from a link.
 */
export interface BackTarget {
  to: string;
  label: string;
}

export function resolveBackTarget(
  pathname: string,
  search: string,
  state: unknown,
  fallback: BackTarget,
): BackTarget {
  const from = (state as { backTo?: unknown; backLabel?: unknown } | null)?.backTo;
  if (typeof from !== 'string' || !from.startsWith('/')) return fallback;
  // `//evil.example` starts at the current origin but still reads like a path;
  // treat it as malformed rather than letting the router interpret it.
  if (from.startsWith('//')) return fallback;
  if (from === `${pathname}${search}`) return fallback;
  const label = (state as { backLabel?: unknown } | null)?.backLabel;
  return {
    to: from,
    label: typeof label === 'string' && label.trim() ? label.trim() : fallback.label,
  };
}

export function useBackTarget(fallback: BackTarget): BackTarget {
  const location = useLocation();
  return resolveBackTarget(location.pathname, location.search, location.state, fallback);
}