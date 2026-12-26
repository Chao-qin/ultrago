/**
 * The console's navigation model — one table, three readers.
 *
 * The sidebar highlight, the breadcrumb trail and `document.title` used to be
 * derived independently, and they disagreed: `/flow-runs/:id` was force-mapped
 * onto the `/flows` menu key, so a flow run claimed to live under 编排 /
 * 流程编排 while the breadcrumb appended a bare「详情」 with no page behind it.
 * A page that is not in the sidebar at all (the flow-run list) had nowhere to
 * be highlighted.
 *
 * Every destination now has one row here. A route is a pattern plus the
 * destination it belongs to, and everything else — the trail, the highlighted
 * item, the title, the default back target — is computed from that. Adding a
 * page means adding a row, not teaching three switch statements about it.
 */
import { matchPath } from 'react-router-dom';

export type NavGroupLabel = '运行' | '编排' | '数据' | '系统';

export interface NavDestination {
  /** Route the destination lives at; doubles as the sidebar/menu key. */
  key: string;
  label: string;
  group: NavGroupLabel;
  description: string;
}

export interface Crumb {
  label: string;
  /** Absent on the current page, on group headings (they are not pages), and
   *  on the unknown-route fallback. */
  to?: string;
}

export interface RouteMatch {
  pathname: string;
  destination: NavDestination | null;
  /** Sidebar key to highlight. Empty string when the route belongs to no page. */
  itemPath: string;
  /** Third crumb: what kind of sub-page this is (详情 / 编辑器 / 新建). */
  detailLabel: string | null;
  isDetail: boolean;
  crumbs: Crumb[];
  /** `document.title` without the ` · RPA Console` suffix. */
  title: string;
}

/**
 * Grouped by what you came here to do, not by what the entity is called.
 *
 * Twelve flat entries meant finding a page was a matter of remembering its
 * position in the list. The four groups answer "am I watching something run,
 * building something to run, looking at what it produced, or configuring the
 * machinery" — which is the question you actually have on the way in.
 */
export const NAV_DESTINATIONS: NavDestination[] = [
  { key: '/', label: '仪表盘', group: '运行', description: '运行态势与关键指标' },
  { key: '/runs', label: '运行记录', group: '运行', description: '追踪执行结果与产物' },
  { key: '/flow-runs', label: '流程运行', group: '运行', description: '查看流程执行状态与诊断' },
  { key: '/browser-events', label: '事件通知', group: '运行', description: '查看通知与待处理事件' },

  { key: '/books', label: 'Books', group: '编排', description: '管理可复用的自动化任务' },
  { key: '/flows', label: '流程编排', group: '编排', description: '在画布中编排自动化流程' },
  { key: '/schedules', label: '定时任务', group: '编排', description: '配置触发时间与执行策略' },
  { key: '/scripts', label: '脚本库', group: '编排', description: '编写、调试与复用脚本' },

  { key: '/schemas', label: 'Schema 契约', group: '数据', description: '管理数据结构与契约版本' },
  { key: '/schema-records', label: 'Schema 数据', group: '数据', description: '查看与整理结构化产物' },
  { key: '/database', label: '数据库', group: '数据', description: '浏览数据库中的实际记录' },

  { key: '/llm', label: 'LLM 网关', group: '系统', description: '监控模型用量与渠道健康' },
  { key: '/api-access', label: '对外 API', group: '系统', description: '管理 /api/v1 的调用密钥与暴露' },
  { key: '/settings', label: '设置', group: '系统', description: '配置外观与工作空间' },
];

export const NAV_GROUPS: Array<{ label: NavGroupLabel; children: NavDestination[] }> = (
  ['运行', '编排', '数据', '系统'] as const
).map((label) => ({ label, children: NAV_DESTINATIONS.filter((item) => item.group === label) }));

interface RouteRule {
  pattern: string;
  itemPath: string;
  detailLabel?: string;
}

/**
 * Ordered most-specific-first where the shapes could collide: `/scripts/new`
 * must be tested before `/scripts/:id`, otherwise the new-script workbench is
 * labelled「编辑脚本」.
 */
const ROUTE_RULES: RouteRule[] = [
  { pattern: '/', itemPath: '/' },
  { pattern: '/runs', itemPath: '/runs' },
  { pattern: '/runs/:id', itemPath: '/runs', detailLabel: '运行详情' },
  { pattern: '/flow-runs', itemPath: '/flow-runs' },
  { pattern: '/flow-runs/:id', itemPath: '/flow-runs', detailLabel: '运行详情' },
  { pattern: '/browser-events', itemPath: '/browser-events' },
  { pattern: '/books', itemPath: '/books' },
  { pattern: '/books/:id', itemPath: '/books', detailLabel: 'Book 详情' },
  { pattern: '/flows', itemPath: '/flows' },
  { pattern: '/flows/:id', itemPath: '/flows', detailLabel: '流程编辑器' },
  { pattern: '/schedules', itemPath: '/schedules' },
  { pattern: '/scripts', itemPath: '/scripts' },
  { pattern: '/scripts/new', itemPath: '/scripts', detailLabel: '新建脚本' },
  { pattern: '/scripts/:id', itemPath: '/scripts', detailLabel: '编辑脚本' },
  { pattern: '/schemas', itemPath: '/schemas' },
  { pattern: '/schema-records', itemPath: '/schema-records' },
  { pattern: '/database', itemPath: '/database' },
  { pattern: '/llm', itemPath: '/llm' },
  { pattern: '/api-access', itemPath: '/api-access' },
  { pattern: '/settings', itemPath: '/settings' },
];

export function destinationOf(key: string): NavDestination | null {
  return NAV_DESTINATIONS.find((item) => item.key === key) ?? null;
}

/** Drop a trailing slash and collapse repeats, so `/flows/abc/` matches. */
function normalizePath(pathname: string): string {
  const collapsed = pathname.replace(/\/{2,}/g, '/');
  if (collapsed.length > 1 && collapsed.endsWith('/')) return collapsed.slice(0, -1);
  return collapsed || '/';
}

export function resolveRoute(pathname: string): RouteMatch {
  const clean = normalizePath(pathname);
  const rule = ROUTE_RULES.find((candidate) => matchPath({ path: candidate.pattern, end: true }, clean));
  const destination = rule ? destinationOf(rule.itemPath) : null;

  if (!rule || !destination) {
    // Unknown route: say so rather than pretending it lives under 编排 — the
    // old fallback labelled every miss「流程运行」, which sent people looking
    // for a page that was never there.
    return {
      pathname: clean,
      destination: null,
      itemPath: '',
      detailLabel: null,
      isDetail: false,
      crumbs: [{ label: 'RPA Console' }, { label: clean }],
      title: clean,
    };
  }

  const detailLabel = rule.detailLabel ?? null;
  const crumbs: Crumb[] = [
    { label: destination.group },
    { label: destination.label, to: destination.key },
  ];
  if (detailLabel) crumbs.push({ label: detailLabel });

  return {
    pathname: clean,
    destination,
    itemPath: destination.key,
    detailLabel,
    isDetail: !!detailLabel,
    crumbs,
    title: detailLabel ? `${detailLabel} · ${destination.label}` : destination.label,
  };
}