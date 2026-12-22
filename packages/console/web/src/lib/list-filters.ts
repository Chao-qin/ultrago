/**
 * 列表页的搜索 + 已删除开关，住在 URL 上。
 *
 * 与运行记录同一个理由：只要它们还在组件 state 里，「进详情再返回」就会
 * 静默重置筛选 —— 回到的是同一个路径，但不是你离开时的那一屏。也顺带让
 * 链接可分享、刷新不丢。
 *
 * 解析宽容、序列化省略默认值：URL 是外部输入，手改的 `?deleted=1&search=`
 * 不能让页面报错，也不该把 `?search=&deleted=0` 堆进地址栏。
 */
export interface ListFilters {
  search: string;
  includeDeleted: boolean;
}

export function parseListFilters(params: URLSearchParams): ListFilters {
  return {
    search: params.get('search') ?? '',
    includeDeleted: params.get('deleted') === '1',
  };
}

/** `extra` carries page-specific switches (Books' 显示已禁用) in the same URL. */
export function toListSearch(filters: ListFilters, extra: Record<string, string | undefined> = {}): string {
  const params = new URLSearchParams();
  if (filters.search) params.set('search', filters.search);
  if (filters.includeDeleted) params.set('deleted', '1');
  for (const [key, value] of Object.entries(extra)) if (value) params.set(key, value);
  return params.toString();
}

export function listHref(path: string, filters: ListFilters, extra: Record<string, string | undefined> = {}): string {
  const search = toListSearch(filters, extra);
  return search ? `${path}?${search}` : path;
}