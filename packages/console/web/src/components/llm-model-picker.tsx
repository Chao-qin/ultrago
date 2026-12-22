import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BcpSelect } from './BcpSelect';
import { api } from '../lib/api';

/**
 * 网关模型的选项控件，给「本次运行用哪个模型」这类参数用。
 *
 * 它替掉的是一个裸文本输入：模型 id 是网关当前提供的值（`/v1/models`），
 * 让人手打等于把 2026-12-22 那次 404 的成因（名字写错/渠道已删）重新交回给
 * 人记。选项直接来自 console 已经代理的渠道表，`down` 的渠道置灰并在标签上
 * 写明原因 —— 当前部署里三条渠道的 key 都是 401，置灰比"能选但一发就报错"
 * 诚实。
 *
 * 留空是**合法且推荐**的：脚本会先问网关有哪些模型，再按回退链挑一个可用档。
 * 只有"我明确要这个模型"时才需要选。
 */

const HEALTH_LABEL: Record<string, string> = {
  ok: '可用',
  down: '不可用',
  unknown: '未探测',
};

export function LlmModelPicker({
  value,
  onChange,
  disabled,
}: {
  value?: string;
  onChange?: (value?: string) => void;
  disabled?: boolean;
}) {
  const channels = useQuery({
    queryKey: ['llm-channels'],
    queryFn: () => api.listLlmChannels(),
    // 渠道健康是一次真实上游探测，别每敲一次表单就重打一轮。
    staleTime: 60_000,
  });

  const options = useMemo(() => {
    const seen = new Set<string>();
    return (channels.data ?? [])
      .filter((channel) => (seen.has(channel.id) ? false : (seen.add(channel.id), true)))
      .map((channel) => ({
        value: channel.id,
        label: `${channel.id} · ${HEALTH_LABEL[channel.health] ?? channel.health}`,
        disabled: channel.health === 'down',
      }));
  }, [channels.data]);

  return (
    <BcpSelect
      allowClear
      value={value}
      onChange={(next?: string) => onChange?.(next || undefined)}
      loading={channels.isPending}
      disabled={disabled}
      style={{ width: '100%' }}
      placeholder="留空 = 自动选择（先问网关，再按回退链挑可用档）"
      options={options}
      notFoundContent={channels.isError ? '读不到网关模型表，请检查 LLM 网关' : '网关没有提供模型'}
    />
  );
}