import { RUN_STATUS_FILTERS } from '@bcp/shared';

/**
 * 运行记录列表的筛选条件。
 *
 * 它们原本住在组件 state 里，于是「点进一次运行详情再返回」会丢掉 tab、搜索
 * 词和类型筛选 —— 返回按钮回到的是同一个页面，但不是你离开时的那个页面。
 * 挪到 URL 上以后：返回可以带着筛选回来、链接可以分享、刷新不丢。
 *
 * 解析比序列化宽容：URL 是外部输入（手改、旧链接、别人贴的），非法值必须被
 * 忽略而不是让整页报错。序列化则省掉默认值，避免地址栏里堆 `?tab=all&page=1`。
 */
export const RUN_TARGET_TYPES = ['book', 'script', 'flow'] as const;
export type RunTargetType = (typeof RUN_TARGET_TYPES)[number];

export const RUN_PAGE_SIZES = [10, 25, 50, 100] as const;
const DEFAULT_PAGE_SIZE = 25;
const DEFAULT_TAB = RUN_STATUS_FILTERS[0].key;
const TABS = new Set<string>(RUN_STATUS_FILTERS.map((item) => item.key));

export interface RunListFilters {
  tab: string;
  search: string;
  targetType: RunTargetType | undefined;
  includeDeleted: boolean;
  page: number;
  pageSize: number;
}

export function parseRunFilters(params: URLSearchParams): RunListFilters {
  const tab = params.get('tab');
  const type = params.get('type');
  const page = Number(params.get('page'));
  const pageSize = Number(params.get('pageSize'));
  return {
    tab: tab && TABS.has(tab) ? tab : DEFAULT_TAB,
    search: params.get('search') ?? '',
    targetType: RUN_TARGET_TYPES.includes(type as RunTargetType) ? (type as RunTargetType) : undefined,
    includeDeleted: params.get('deleted') === '1',
    page: Number.isInteger(page) && page > 0 ? page : 1,
    pageSize: (RUN_PAGE_SIZES as readonly number[]).includes(pageSize) ? pageSize : DEFAULT_PAGE_SIZE,
  };
}

export function toRunSearch(filters: RunListFilters): string {
  const params = new URLSearchParams();
  if (filters.tab !== DEFAULT_TAB) params.set('tab', filters.tab);
  if (filters.search) params.set('search', filters.search);
  if (filters.targetType) params.set('type', filters.targetType);
  if (filters.includeDeleted) params.set('deleted', '1');
  if (filters.page > 1) params.set('page', String(filters.page));
  if (filters.pageSize !== DEFAULT_PAGE_SIZE) params.set('pageSize', String(filters.pageSize));
  return params.toString();
}

/** The list URL for these filters — also the `backTo` a detail page returns to. */
export function runListHref(filters: RunListFilters): string {
  const search = toRunSearch(filters);
  return search ? `/runs?${search}` : '/runs';
}

/** Flow runs have their own list; book/script runs share the run history. */
export function runDetailHref(id: string, source: string | undefined): string {
  return source === 'flow' ? `/flow-runs/${id}` : `/runs/${id}`;
}