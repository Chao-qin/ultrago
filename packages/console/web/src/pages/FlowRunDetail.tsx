import { useEffect, useMemo, useRef, useState } from "react";
import { useParams, Link, useSearchParams, useLocation } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Button, Card, Drawer, Form, Input, Space, Spin, Tag, Tooltip, Typography, message } from "antd";
import {
  CalendarOutlined,
  ClockCircleOutlined,
  CloseOutlined,
  EditOutlined,
  FileTextOutlined,
  PlayCircleOutlined,
} from "@ant-design/icons";
import dayjs from "dayjs";
import { api } from "../lib/api";
import { topoOrder } from "@bcp/shared";
import { FLOW_NODE_TYPE_LABELS, flowProductSource, parseFlowGraph } from "../lib/types";
import { ContractTag, PayloadView } from "../components/PayloadView";
import type { FlowNodeRunRow, FlowNodeType, FlowPendingForm, FlowPendingReview, FlowRunRow } from "../lib/types";
import { JsonEditor } from "../components/JsonEditorLazy";
import { ParamFields, SchemaField, paramInitialValues } from "../components/ParamForm";
import { RunStatusTag } from "../components/RunStatusTag";
import { formatBytes, formatDuration } from "../lib/format";
import { PageTable } from "../components/PageTable";
import { PageShell } from '../components/PageShell';
import { ErrorState } from '../components/EmptyState';
import { ContentView } from '../components/content-view';
import { BranchConditions, FlowRunDiagnosisPanel, PhaseTimings, RunErrorNote } from '../components/flow-run-summary';
import { deriveFlowDiagnostics, diagnosticRun } from '../lib/flow-diagnostics';
import { DetailHeader, DetailId } from '../components/detail-header';
import { applyReviewFields, initialReviewFields } from "../lib/review-fields";
import { useBackTarget } from '../lib/use-back-to';

const NODE_STATUS_COLOR: Record<string, string> = {
  pending: "default",
  ready: "blue",
  running: "processing",
  success: "success",
  failed: "error",
  skipped: "warning",
  cancelled: 'default',
};

const NODE_STATUS_LABEL: Record<string, string> = {
  pending: "待运行",
  ready: "就绪",
  running: "运行中",
  success: "成功",
  failed: "失败",
  skipped: "已跳过",
  cancelled: '已取消',
};

const NODE_STATUS_SUMMARY_ORDER = [
  ['success', '成功'],
  ['running', '运行中'],
  ['failed', '失败'],
  ['skipped', '跳过'],
  ['pending', '待运行'],
  ['ready', '就绪'],
  ['cancelled', '已取消'],
] as const;

/** 状态 → Hero 横幅用的语义色 */
const STATUS_TONE: Record<string, { color: string; label: string }> = {
  success: { color: "var(--c-ok)", label: "执行成功" },
  failed: { color: "var(--c-bad)", label: "执行失败" },
  running: { color: "var(--c-info)", label: "运行中" },
  pending: { color: "var(--c-ink-3)", label: "排队中" },
  ready: { color: "var(--c-info)", label: "就绪" },
  cancelled: { color: "var(--c-ink-3)", label: "已取消" },
  skipped: { color: "var(--c-warn)", label: "已跳过" },
  paused: { color: "var(--c-warn)", label: "等待人工处理" },
};

/** 节点状态 → 时间线圆点颜色 */
const NODE_DOT_COLOR: Record<string, string> = {
  success: "var(--c-ok)",
  failed: "var(--c-bad)",
  running: "var(--c-info)",
  skipped: "var(--c-warn)",
  pending: "var(--c-ink-3)",
  ready: "var(--c-info)",
  cancelled: "var(--c-ink-3)",
};

/** 只有还在推进的状态才配呼吸灯。终态（成功/失败/已取消/已跳过）给它一个
 *  静止的点 —— 一个永远在脉冲的「已取消」在说「它还在动」，那是假消息。 */
const LIVE_STATUSES = ["running", "ready", "pending"];

/** List of runs for a flow (or all flows), used from the editor's toolbar. */
export function FlowRuns() {
  const [search] = useSearchParams();
  const location = useLocation();
  const flowId = search.get("flowId") ?? undefined;
  const runs = useQuery({ queryKey: ["flow-runs", flowId], queryFn: () => api.listFlowRuns(flowId), refetchInterval: 3000 });
  // 详情页的返回能带着这里的筛选回来；「流程」这一维在 URL 上，不是组件状态。
  const backTo = `${location.pathname}${location.search}`;
  const flowName = (runs.data ?? []).find((run) => run.flow?.name)?.flow?.name;

  const columns = [
    {
      title: "运行",
      dataIndex: "id",
      render: (id: string, run: FlowRunRow) => (
        <Link to={`/flow-runs/${id}`} state={{ backTo }}>
          <Typography.Text code>{id.slice(0, 8)}</Typography.Text> {run.flow?.name}
        </Link>
      ),
    },
    { title: "状态", dataIndex: "status", width: 110, render: (s: string) => <RunStatusTag status={s} /> },
    { title: "触发", dataIndex: "trigger", width: 90 },
    { title: "开始", dataIndex: "queuedAt", width: 160, render: (t: string) => dayjs(t).format("YYYY-MM-DD HH:mm:ss") },
    { title: "耗时", dataIndex: "durationMs", width: 90, render: (ms: number | null) => formatDuration(ms) },
  ];

  return (
    <PageShell
      title="流程运行"
      subtitle="查看流程执行状态、耗时与诊断详情"
      filters={flowId ? (
        <>
          <span className="console-filter-note">仅显示流程 <strong>{flowName ?? flowId.slice(0, 8)}</strong> 的运行</span>
          <Link className="console-filter-link" to="/flow-runs">查看全部运行</Link>
        </>
      ) : undefined}
    >
      <PageTable rowKey="id" size="middle" query={runs} dataSource={runs.data ?? []} columns={columns} pagination={false}
        empty={{ title: flowId ? '这个流程还没有运行记录' : '还没有运行记录', description: '执行流程后，可以在这里查看运行进度和诊断结果。' }} />
    </PageShell>
  );
}

/** 选出默认聚焦节点：运行中 → 失败 → failedNodeId → null */
function pickDefaultNode(nodes: FlowNodeRunRow[], failedNodeId: string | null): FlowNodeRunRow | null {
  const running = nodes.find((n) => n.status === "running");
  if (running) return running;
  const failed = nodes.find((n) => n.status === "failed");
  if (failed) return failed;
  if (failedNodeId) {
    const byId = nodes.find((n) => n.nodeId === failedNodeId);
    if (byId) return byId;
  }
  return null;
}

function scrollVerticallyToNearest(container: HTMLElement, target: HTMLElement, behavior: ScrollBehavior = 'auto'): void {
  const containerRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const delta = targetRect.top < containerRect.top
    ? targetRect.top - containerRect.top
    : targetRect.bottom > containerRect.bottom
      ? targetRect.bottom - containerRect.bottom
      : 0;
  if (delta !== 0) container.scrollBy({ top: delta, behavior });
}

export function FlowRunDetail() {
  const { id = "" } = useParams();
  const [viewingNode, setViewingNode] = useState<FlowNodeRunRow | null>(null);
  const [viewingProduct, setViewingProduct] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    setViewingNode(null);
    setViewingProduct(false);
    setSelectedNodeId(undefined);
  }, [id]);
  const qc = useQueryClient();
  const run = useQuery({
    queryKey: ["flow-run", id],
    queryFn: () => api.getFlowRun(id),
    refetchInterval: (q) => (["success", "failed", "cancelled"].includes(q.state.data?.status ?? "") ? false : 1500),
  });

  const cancel = useMutation({
    mutationFn: () => api.cancelFlowRun(id),
    onSuccess: () => {
      message.success("已取消");
      qc.invalidateQueries({ queryKey: ["flow-run", id] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const submitForm = useMutation({
    mutationFn: ({ runId, nodeId, values }: { runId: string; nodeId: string; values: Record<string, unknown> }) =>
      api.submitFlowForm(runId, nodeId, values),
    onSuccess: () => {
      message.success("表单已提交，流程继续执行");
      qc.invalidateQueries({ queryKey: ["flow-run", id] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const submitReview = useMutation({
    mutationFn: ({
      runId, nodeId, body,
    }: { runId: string; nodeId: string; body: { action: string; document?: unknown; note?: string } }) =>
      api.submitFlowReview(runId, nodeId, body),
    onSuccess: () => {
      message.success("审阅已提交，流程继续执行");
      qc.invalidateQueries({ queryKey: ["flow-run", id] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const records = useQuery({
    queryKey: ["flow-run-records", id],
    queryFn: () => api.listSchemaRecords({ sourcePrefix: flowProductSource(id) }),
    enabled: !!id,
  });
  const product = (records.data ?? []).find((row) => row.source === flowProductSource(id));

  // 所有 hooks 必须在 early return 之前
  const safeRun = run.data ? diagnosticRun(run.data) : null;
  const model = useMemo(() => (safeRun ? deriveFlowDiagnostics(safeRun) : null), [safeRun]);
  const nodes = safeRun?.nodes ?? [];

  const timingByRowId = useMemo(() => {
    const map = new Map<string, NonNullable<typeof model>['timings'][number]>();
    model?.timings.forEach((t) => map.set(t.key, t));
    return map;
  }, [model]);
  const branchByRowId = useMemo(() => {
    const map = new Map<string, NonNullable<typeof model>['branches'][number]>();
    model?.branches.forEach((b) => map.set(b.key, b));
    return map;
  }, [model]);

  // 默认选中节点（仅首次数据到达时设定）。必须在 early return 之前算出来 ——
  // 下面那个「把选中项滚进可视区」的 effect 要用它，而 hook 不能排在 return 之后。
  const effectiveSelectedId = selectedNodeId === undefined ? (safeRun ? pickDefaultNode(nodes, safeRun.failedNodeId)?.id ?? null : null) : selectedNodeId;

  // 返回永远是一个真实页面，不是 history 里往前退一格：直接打开链接时 nav(-1)
  // 会退出应用，而这条运行的父级是流程运行列表。列表带过来的 `state.backTo`
  // （保留了它自己的筛选）优先。
  const back = useBackTarget({
    to: safeRun?.flowId ? `/flow-runs?flowId=${safeRun.flowId}` : '/flow-runs',
    label: '流程运行',
  });

  const listRef = useRef<HTMLDivElement>(null);
  const diagnosisRef = useRef<HTMLElement>(null);
  const flashTimer = useRef<number | null>(null);
  const [diagnosisFlash, setDiagnosisFlash] = useState(false);
  /**
   * 时间线现在是内部滚动的：12 个节点时，默认选中的那个失败节点很可能不在可视
   * 区里 —— 右侧明明在讲它的详情，左边的列表却看不出选中了谁。
   *
   * `block: 'nearest'` 是关键：已经在视野内就一动不动，用户自己滚到别处也不会
   * 被拽回来。只有"选中项在视口外"这一种情况会触发滚动。
   */
  useEffect(() => {
    if (!effectiveSelectedId) return;
    const container = listRef.current;
    const target = container?.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(effectiveSelectedId)}"]`);
    if (!container || !target) return;
    if (getComputedStyle(container).overflowY !== 'visible' && container.scrollHeight > container.clientHeight + 1) {
      scrollVerticallyToNearest(container, target);
      return;
    }
    const pageViewport = container.closest<HTMLElement>('.console-content');
    if (pageViewport) scrollVerticallyToNearest(pageViewport, target);
  }, [effectiveSelectedId]);

  useEffect(() => () => {
    if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
  }, []);

  const focusMissing = (): void => {
    setSelectedNodeId(null);
    setDiagnosisFlash(false);
    // Wait one frame so switching from a node detail to the diagnosis panel has
    // painted before scrolling/highlighting it.
    window.requestAnimationFrame(() => {
      const target = diagnosisRef.current;
      const pageViewport = target?.closest<HTMLElement>('.console-content');
      if (target && pageViewport) scrollVerticallyToNearest(pageViewport, target, 'smooth');
      setDiagnosisFlash(true);
    });
    if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setDiagnosisFlash(false), 1600);
  };

  if (run.isError && !safeRun) return <ErrorState error={run.error} onRetry={() => run.refetch()} />;
  if (!safeRun || !model) return <Spin tip="正在加载流程运行"><div style={{ minHeight: 120 }} /></Spin>;
  const graph = parseFlowGraph(safeRun.graphSnapshot);
  const labelOf = (nodeId: string) => graph.nodes.find((n) => n.id === nodeId)?.label ?? nodeId;
  // Skipped nodes have no startedAt and the API sorts them by nodeId, which
  // scrambles the pipeline order. Display in graph topology order so the
  // timeline always reads input → steps → output, including skipped rows.
  const topo = topoOrder(graph);
  const nodeRank = new Map((topo ?? graph.nodes.map((n) => n.id)).map((nodeId, index) => [nodeId, index]));
  const orderedNodes = [...nodes].sort((a, b) => (nodeRank.get(a.nodeId) ?? Number.MAX_SAFE_INTEGER) - (nodeRank.get(b.nodeId) ?? Number.MAX_SAFE_INTEGER));
  const nodeStatusCounts = new Map<string, number>();
  orderedNodes.forEach((node) => nodeStatusCounts.set(node.status, (nodeStatusCounts.get(node.status) ?? 0) + 1));
  const nodeStatusSummary = NODE_STATUS_SUMMARY_ORDER.flatMap(([status, label]) => {
    const count = nodeStatusCounts.get(status) ?? 0;
    return count > 0 ? [{ status, label, count }] : [];
  });
  const tone = STATUS_TONE[safeRun.status] ?? STATUS_TONE.pending;

  const selectedNode = nodes.find((n) => n.id === effectiveSelectedId) ?? null;

  const business = model.business;
  const missingCount = business?.missingRequired.length ?? 0;
  const diagnosisToneClass = safeRun.status === 'failed' || business?.level === 'error'
    ? 'is-error'
    : missingCount > 0 || business?.level === 'warning'
      ? 'is-warning'
      : business?.level === 'success'
        ? 'is-success'
        : 'is-info';

  const showCancel =
    !['success', 'failed', 'cancelled'].includes(safeRun.status) ||
    (safeRun.status === 'cancelled' && nodes.some((node) => ['running', 'pending', 'ready'].includes(node.status)));

  return (
    <div className="frd-page">
      {run.isRefetchError && <Alert type="warning" showIcon message="更新失败，当前显示上次获取的数据" action={<Button size="small" onClick={() => void run.refetch()}>重试</Button>} />}
      {/* ── 详情页头 ─────────────────────────────────────────────
          原来这里是一张自己手搓的 Hero：第一行「← 流程名」的链接指向流程编辑器
          （于是从运行列表进来再点返回，回到的是编辑器，永远回不到列表），标题
          与 id 叠在第二行，事实与状态挤在第三行最右侧。现在交给统一的
          DetailHeader：返回写明目的地，身份区只放标题 + 状态 + id，事实紧凑排列。
          标题不再重复面包屑里的名字——面包屑给位置，这里给身份。 */}
      <DetailHeader
        back={back}
        backPlacement="outside"
        title={safeRun.flow?.name ?? '流程运行'}
        subtitle={<><span className="frd-run-id-label">运行 ID</span><DetailId id={id} /></>}
        status={(
          <span className="detail-hero-status" style={{ ['--tone' as string]: tone.color }}>
            <span className={`frd-status-pulse${LIVE_STATUSES.includes(safeRun.status) ? ' is-live' : ''}`} />
            <span className="frd-status-text">
              {safeRun.status === 'failed' && business?.status === 'draft_saved'
                ? '流程失败，草稿已保存'
                : tone.label}
            </span>
          </span>
        )}
        meta={[
          { icon: <PlayCircleOutlined />, label: '触发', value: safeRun.trigger },
          { icon: <CalendarOutlined />, label: '开始', value: dayjs(safeRun.queuedAt).format('MM-DD HH:mm:ss') },
          { icon: <ClockCircleOutlined />, label: '耗时', value: formatDuration(safeRun.durationMs) },
          ...(product ? [{
            icon: <FileTextOutlined />,
            label: '产出',
            value: (
              <button type="button" className="frd-meta-link" onClick={() => setViewingProduct(true)}>
                {formatBytes(product.bytes)} · 查看
              </button>
            ),
          }] : []),
        ]}
        actions={(
          <>
            {missingCount > 0 && (
              <Button size="small" type="primary" onClick={focusMissing}>
                查看待补项 <span className="frd-action-count">{missingCount}</span>
              </Button>
            )}
            {safeRun.failedNodeId && (
              <Link to={`/flows/${safeRun.flowId}?node=${encodeURIComponent(safeRun.failedNodeId)}&tab=io`} state={{ backTo: `/flow-runs/${id}`, backLabel: '流程运行' }}>
                <Button size="small" type="primary" className="frd-primary-action" icon={<EditOutlined />}>编辑失败节点</Button>
              </Link>
            )}
            <Link to={`/flows/${safeRun.flowId}`} state={{ backTo: `/flow-runs/${id}`, backLabel: '流程运行' }}>
              <Button size="small">打开流程</Button>
            </Link>
            {showCancel && (
              <Button size="small" danger loading={cancel.isPending} onClick={() => cancel.mutate()}>
                {safeRun.status === 'cancelled' ? '重试终止节点' : '取消运行'}
              </Button>
            )}
          </>
        )}
      />

      {safeRun.pendingForm && (
        <FlowPendingFormCard
          key={`${safeRun.pendingForm.runId}:${safeRun.pendingForm.nodeId}:${safeRun.pendingForm.iteration ?? 0}`}
          form={safeRun.pendingForm}
          fromSubflow={safeRun.pendingForm.runId !== safeRun.id}
          pending={submitForm.isPending}
          error={submitForm.error?.message}
          onSubmit={(values) => {
            if (safeRun.pendingForm) submitForm.mutate({
              runId: safeRun.pendingForm.runId,
              nodeId: safeRun.pendingForm.nodeId,
              values,
            });
          }}
        />
      )}

      {safeRun.pendingReview && (
        <FlowPendingReviewCard
          key={`${safeRun.pendingReview.runId}:${safeRun.pendingReview.nodeId}:${safeRun.pendingReview.iteration ?? 0}`}
          review={safeRun.pendingReview}
          fromSubflow={safeRun.pendingReview.runId !== safeRun.id}
          pending={submitReview.isPending}
          error={submitReview.error?.message}
          onSubmit={(body) => {
            if (safeRun.pendingReview) submitReview.mutate({
              runId: safeRun.pendingReview.runId,
              nodeId: safeRun.pendingReview.nodeId,
              body,
            });
          }}
        />
      )}

      {records.isError && (
        <Alert
          type="warning"
          showIcon
          message="产出加载失败"
          description={records.error instanceof Error ? records.error.message : String(records.error)}
          action={<Button size="small" onClick={() => void records.refetch()}>重试</Button>}
        />
      )}

      {/* ── 主网格：时间线 + 检视面板 ───────────────────────────── */}
      {/* 运行级错误不在这里另起一条横幅：失败节点的卡片、右侧诊断面板都在讲同一句
          话，重复三遍只会把真正的结论挤下去。它现在折叠在诊断面板里（RunErrorNote）。 */}
      <div className="frd-main-grid">
        {/* 左：执行时间线 */}
        <div className="frd-timeline" id="timeline">
          <div className="frd-timeline-head">
            <span className="frd-timeline-title">执行过程</span>
            <div className="frd-timeline-meta">
              <span className="frd-timeline-count">{orderedNodes.length} 个节点</span>
              <div className="frd-timeline-summary" aria-label="节点状态统计">
                {nodeStatusSummary.map(({ status, label, count }) => (
                  <span className="frd-timeline-summary-item" key={status}>
                    <span
                      className="frd-timeline-summary-dot"
                      style={{ ['--summary-tone' as string]: NODE_DOT_COLOR[status] ?? 'var(--c-ink-3)' }}
                      aria-hidden="true"
                    />
                    <strong>{count}</strong>{label}
                  </span>
                ))}
              </div>
            </div>
          </div>
          <div className="frd-timeline-card">
            <div className="frd-tl-scroll" ref={listRef}>
              <div className="frd-tl-list">
                {orderedNodes.map((node) => {
                  const dotColor = NODE_DOT_COLOR[node.status] ?? 'var(--c-ink-3)';
                  const isActive = node.status === 'running' || node.status === 'failed';
                  const isDone = node.status === 'success';
                  const isFailed = node.status === 'failed';
                  const isRunning = node.status === 'running';
                  const isSkipped = node.status === 'skipped';
                  const isSelected = node.id === effectiveSelectedId;

                  return (
                    <div
                      key={node.id}
                      data-row-id={node.id}
                      className={`frd-tl-item ${isActive ? 'is-active' : ''} ${isDone ? 'is-done' : ''} ${isFailed ? 'is-failed' : ''} ${isRunning ? 'is-running' : ''} ${isSkipped ? 'is-skipped' : ''} ${isSelected ? 'is-selected' : ''}`}
                    >
                      <div className="frd-tl-rail">
                        <span className="frd-tl-dot" style={{ ['--dot-color' as string]: dotColor, borderColor: dotColor }}>
                          {isDone ? '✓' : isFailed ? '!' : isSkipped ? '–' : ''}
                        </span>
                      </div>
                      <div className={`frd-tl-card${isSelected ? ' is-selected' : ''}`}>
                        <button
                          type="button"
                          className="frd-tl-select"
                          aria-pressed={isSelected}
                          onClick={() => setSelectedNodeId(node.id)}
                        >
                          <span className="frd-tl-card-title">
                            <span className="frd-tl-name">{labelOf(node.nodeId)}</span>
                            <Tag bordered={false} className="node-type-tag">
                              {FLOW_NODE_TYPE_LABELS[node.nodeType as FlowNodeType] ?? node.nodeType}
                            </Tag>
                          </span>
                          <span className="frd-tl-card-state">
                            <Tag color={node.nodeType === 'form' && node.status === 'running' && safeRun.status === 'paused' ? 'warning' : (NODE_STATUS_COLOR[node.status] ?? 'default')} bordered={false}>
                              {node.nodeType === 'form' && node.status === 'running' && safeRun.status === 'paused'
                                ? '待填写'
                                : (NODE_STATUS_LABEL[node.status] ?? node.status)}
                            </Tag>
                            {node.durationMs != null && (
                              <span className="frd-tl-duration">{formatDuration(node.durationMs)}</span>
                            )}
                          </span>
                        </button>
                        {(node.inputJson || node.outputJson || node.runId) && (
                          <span className="frd-tl-card-actions">
                            {node.runId && (
                              <Tooltip title="每个 book 节点都是一条真实的 Run，步骤历史与投递都在那里">
                                <Link to={`/runs/${node.runId}`} state={{ backTo: `/flow-runs/${id}` }}>
                                  查看 Run →
                                </Link>
                              </Tooltip>
                            )}
                            {(node.inputJson || node.outputJson) && (
                              <button type="button" className="frd-tl-link" onClick={() => setViewingNode(node)}>
                                查看数据
                              </button>
                            )}
                          </span>
                        )}
                        {node.errorMessage && (
                          <div className={`frd-tl-card-note ${isFailed ? 'is-error' : ''}`}>{node.errorMessage}</div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {/* 右：详情面板 */}
        <aside className="frd-detail-shell" ref={diagnosisRef}>
          <div className="frd-detail-head">
            <span className="frd-detail-title">
              {selectedNode ? (
                <>
                  <span className="frd-tl-name" style={{ fontSize: 13 }}>{labelOf(selectedNode.nodeId)}</span>
                  <Tag bordered={false} className="node-type-tag">
                    {FLOW_NODE_TYPE_LABELS[selectedNode.nodeType as FlowNodeType] ?? selectedNode.nodeType}
                  </Tag>
                </>
              ) : (
                '业务诊断'
              )}
            </span>
            {selectedNode ? (
              <Button size="small" type="text" icon={<CloseOutlined />} onClick={() => setSelectedNodeId(null)} />
            ) : missingCount > 0 ? (
              <span className="frd-detail-count">需要处理 {missingCount} 项</span>
            ) : null}
          </div>
          <div className={selectedNode ? 'frd-detail' : `frd-detail is-diagnosis ${diagnosisToneClass}`}>
            <div className="frd-detail-body">
              {/* 运行级错误挂在面板层而不是「业务诊断」视图里：失败的运行默认会把
                  面板切到出错节点，错误就跟着一起消失了 —— 那正是它最该在的时候。
                  放在这里，节点详情和业务诊断两个视图都盖得住。
                  但节点自己那条错误原样就是运行级错误（线上 30 条失败运行逐条比对，
                  30/30 完全相同），所以选中节点已经在报错时不再重复第二遍。 */}
              {safeRun.errorMessage && !selectedNode?.errorMessage && (
                <RunErrorNote message={safeRun.errorMessage} nodeLabel={model.failedNodeLabel} />
              )}
              {selectedNode ? (
                <NodeDetail
                  node={selectedNode}
                  label={labelOf(selectedNode.nodeId)}
                  timing={timingByRowId.get(selectedNode.id)}
                  branch={branchByRowId.get(selectedNode.id)}
                  onViewData={() => setViewingNode(selectedNode)}
                />
              ) : (
                <FlowRunDiagnosisPanel model={model} highlight={diagnosisFlash} />
              )}
            </div>
          </div>
        </aside>
      </div>

      <Drawer
        width={720}
        open={viewingProduct && !!product}
        onClose={() => setViewingProduct(false)}
        title="流程产出（已脱敏）"
      >
        {product && (
          <Space direction="vertical" style={{ width: "100%" }} size={12}>
            <div className="frd-output-drawer-meta">
              <ContractTag errors={product.schemaErrors} />
              {product.schemaName && <span className="frd-output-badge frd-output-badge--schema">{product.schemaName}@{product.schemaVersion}</span>}
              <span className="frd-output-badge">{formatBytes(product.bytes)}</span>
            </div>
            <PayloadView record={product} chrome="artifact" />
          </Space>
        )}
      </Drawer>

      <Drawer
        width={620}
        open={!!viewingNode}
        onClose={() => setViewingNode(null)}
        title={viewingNode ? `${labelOf(viewingNode.nodeId)} · 节点数据（已脱敏）` : '节点数据（已脱敏）'}
      >
        {viewingNode && (
          <Space direction="vertical" style={{ width: "100%" }} size={12}>
            <Tag color={NODE_STATUS_COLOR[viewingNode.status] ?? "default"}>{NODE_STATUS_LABEL[viewingNode.status] ?? viewingNode.status}</Tag>
            {viewingNode.inputJson && <div><Typography.Text strong>实际输入</Typography.Text><ContentView value={viewingNode.inputJson} contentType="application/json" /></div>}
            {viewingNode.outputJson && <div><Typography.Text strong>实际输出</Typography.Text><ContentView value={viewingNode.outputJson} contentType="application/json" /></div>}
            <Typography.Text type="secondary">运行使用的是该次 FlowRun 的 graph snapshot；修改当前流程不会改变这里的数据。</Typography.Text>
          </Space>
        )}
      </Drawer>
    </div>
  );
}

const REVIEW_SEVERITY_COLOR: Record<string, string> = { error: 'error', warning: 'warning', info: 'processing' };
const REVIEW_SEVERITY_LABEL: Record<string, string> = { error: '错误', warning: '警告', info: '提示' };

function renderFormSnapshot(meta: Record<string, unknown> | null) {
  const snapshot = meta && typeof meta.formSnapshot === 'object' && meta.formSnapshot !== null
    ? meta.formSnapshot as {
      fields?: Array<{ label?: unknown; value?: unknown; kind?: unknown }>;
      title?: unknown;
      url?: unknown;
      capturedAt?: unknown;
      complete?: unknown;
      truncated?: unknown;
      limitations?: unknown;
    }
    : null;
  if (!snapshot) return null;
  const fields = Array.isArray(snapshot.fields) ? snapshot.fields : [];
  const limitations = Array.isArray(snapshot.limitations)
    ? snapshot.limitations.filter((item): item is string => typeof item === 'string')
    : [];
  const truncated = snapshot.complete === false;
  return (
    <details style={{ marginBottom: 12 }}>
      <summary style={{ cursor: 'pointer', fontSize: 12 }}>
        <Typography.Text strong>抖店表单回读（尽力回读，非完整表单）</Typography.Text>
        <Typography.Text type="secondary" style={{ marginLeft: 8 }}>
          {fields.length} 个可见字段{typeof snapshot.title === 'string' && snapshot.title ? ` · 标题：${snapshot.title}` : ''}
          {truncated ? ` · 已截断${typeof snapshot.truncated === 'number' ? ` ${snapshot.truncated} 项` : ''}` : ''}
        </Typography.Text>
      </summary>
      {limitations.length > 0 && (
        <Alert
          type={truncated ? 'warning' : 'info'}
          showIcon
          style={{ marginTop: 8 }}
          message={limitations.join('；')}
        />
      )}
      <div style={{ marginTop: 8, maxHeight: 220, overflow: 'auto', fontSize: 12 }}>
        {fields.length === 0 ? (
          <Typography.Text type="secondary">未回读到可展示的字段（HTML 控件可能不是原生 input/textarea/select）。</Typography.Text>
        ) : (
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr><th style={{ textAlign: 'left' }}>字段</th><th style={{ textAlign: 'left' }}>值</th><th style={{ textAlign: 'left' }}>类型</th></tr>
            </thead>
            <tbody>
              {fields.map((field, index) => (
                <tr key={index}>
                  <td style={{ verticalAlign: 'top', paddingRight: 8 }}>{String(field.label ?? '')}</td>
                  <td style={{ verticalAlign: 'top', paddingRight: 8, wordBreak: 'break-all' }}>{String(field.value ?? '')}</td>
                  <td style={{ verticalAlign: 'top' }}>{String(field.kind ?? '')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </details>
  );
}

function FlowPendingReviewCard({
  review,
  fromSubflow,
  pending,
  error,
  onSubmit,
}: {
  review: FlowPendingReview;
  fromSubflow: boolean;
  pending: boolean;
  error?: string;
  onSubmit: (body: { action: string; document?: unknown; note?: string }) => void;
}) {
  const initialJson = useMemo(() => JSON.stringify(review.document ?? null, null, 2), [review]);
  const [draft, setDraft] = useState(initialJson);
  const [fieldForm] = Form.useForm();
  const fieldSetup = useMemo(() => {
    if (review.fields === undefined) return null;
    try {
      return { values: initialReviewFields(review.document, review.fields), error: null };
    } catch (error) {
      return { values: [], error: error instanceof Error ? error.message : String(error) };
    }
  }, [review.document, review.fields]);
  const [note, setNote] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const parsed = useMemo(() => {
    try { return { ok: true as const, value: JSON.parse(draft) }; }
    catch (e) { return { ok: false as const, message: e instanceof Error ? e.message : String(e) }; }
  }, [draft]);
  const edited = draft !== initialJson;

  const submit = async (action: string) => {
    setLocalError(null);
    if (action === 'cancel') {
      onSubmit({ action, ...(note.trim() ? { note: note.trim() } : {}) });
      return;
    }
    if (review.fields !== undefined) {
      if (fieldSetup?.error) return;
      let values: { values?: unknown[] };
      try { values = await fieldForm.validateFields(); }
      catch { return; }
      try {
        const document = applyReviewFields(review.document, review.fields, values.values ?? []);
        onSubmit({ action, document, ...(note.trim() ? { note: note.trim() } : {}) });
      } catch (error) {
        setLocalError(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    if (!parsed.ok) {
      setLocalError(`JSON 格式无效：${parsed.message}`);
      return;
    }
    onSubmit({ action, ...(edited ? { document: parsed.value } : {}), ...(note.trim() ? { note: note.trim() } : {}) });
  };

  return (
    <Card
      size="small"
      className="frd-form-card"
      title={<Space size={8}><Tag color="warning">{fromSubflow ? '子流程待审阅' : '待审阅'}</Tag><span>{review.title || review.label}</span></Space>}
      style={{ marginBottom: 12 }}
    >
      {review.description && (
        <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>{review.description}</Typography.Paragraph>
      )}
      {(error || localError) && <Alert type="error" showIcon message={error || localError} style={{ marginBottom: 12 }} />}
      {Array.isArray(review.meta?.sideEffects) && review.meta.sideEffects.some((item) => typeof item === 'string') && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="执行记录"
          description={(review.meta.sideEffects as unknown[]).filter((item): item is string => typeof item === 'string').join('；')}
        />
      )}
      {review.actions.length === 0 && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          message="当前审阅信封没有允许的动作（allowedActions 与节点配置无交集），无法提交。"
        />
      )}

      <div style={{ marginBottom: 12 }}>
        <Typography.Text strong>检查发现（{review.issues.length}）</Typography.Text>
        {review.issues.length === 0 ? (
          <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>没有发现阻断项或风险提示。</Typography.Paragraph>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
            {review.issues.map((issue, index) => (
              <div key={index} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 12 }}>
                <Tag color={REVIEW_SEVERITY_COLOR[issue.severity] ?? 'default'} bordered={false} style={{ marginInlineEnd: 0 }}>
                  {REVIEW_SEVERITY_LABEL[issue.severity] ?? issue.severity}
                </Tag>
                <div style={{ flex: 1 }}>
                  {issue.path && <Typography.Text code style={{ marginRight: 6 }}>{issue.path}</Typography.Text>}
                  {issue.label && <Typography.Text strong style={{ marginRight: 6 }}>{issue.label}</Typography.Text>}
                  <Typography.Text>{issue.message}</Typography.Text>
                  {issue.source && <Typography.Text type="secondary" style={{ marginLeft: 6 }}>（{issue.source}）</Typography.Text>}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {edited && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="已修改数据：上方检查发现是原始文档的快照；提交时会校验当前修改。"
        />
      )}

      {renderFormSnapshot(review.meta)}

      <div style={{ marginBottom: 12 }}>
        <Space size={8} style={{ marginBottom: 6 }}>
          <Typography.Text strong>审阅数据</Typography.Text>
          {edited && <Tag color="blue">已修改</Tag>}
          {review.immutablePaths.length > 0 && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              不可修改：{review.immutablePaths.join('、')}
            </Typography.Text>
          )}
        </Space>
        {review.fields === undefined ? (
          <JsonEditor value={draft} onChange={setDraft} expected="object" height={360} ariaLabel="待审阅数据 JSON" />
        ) : fieldSetup?.error ? (
          <Alert type="error" showIcon message={fieldSetup.error} />
        ) : review.fields.length === 0 ? (
          <pre style={{ overflow: "auto" }}>{initialJson}</pre>
        ) : (
          <Form form={fieldForm} layout="vertical" initialValues={fieldSetup ?? undefined} disabled={pending} component={false}>
            {review.fields.map((field, index) => (
              <SchemaField
                key={field.name}
                schema={{ ...field.schema, description: field.description ?? field.schema?.description }}
                name={["values", index]}
                label={typeof field.schema?.title === "string" ? field.schema.title : field.name}
                required={field.required}
              />
            ))}
          </Form>
        )}
      </div>

      <div style={{ marginBottom: 12 }}>
        <Typography.Text type="secondary">备注（可选，记录在审阅结果里）</Typography.Text>
        <Input.TextArea
          value={note}
          onChange={(e) => setNote(e.target.value)}
          autoSize={{ minRows: 1, maxRows: 4 }}
          placeholder="记录本次审阅的补充说明"
          disabled={pending}
        />
      </div>

      <Space wrap>
        {review.actions.map((action) => (
          <Button
            key={action.id}
            type={action.id === review.actions[0]?.id && action.id !== 'cancel' ? 'primary' : 'default'}
            danger={action.id === 'cancel'}
            loading={pending}
            disabled={pending || (action.id !== 'cancel' && !!fieldSetup?.error)}
            title={action.description}
            onClick={() => submit(action.id)}
          >
            {action.label || action.id}
          </Button>
        ))}
      </Space>
    </Card>
  );
}

function FlowPendingFormCard({
  form,
  fromSubflow,
  pending,
  error,
  onSubmit,
}: {
  form: FlowPendingForm;
  fromSubflow: boolean;
  pending: boolean;
  error?: string;
  onSubmit: (values: Record<string, unknown>) => void;
}) {
  const [antdForm] = Form.useForm();
  const initialValues = useMemo(() => ({ values: paramInitialValues(form.fields) }), [form.fields]);
  return (
    <Card
      size="small"
      className="frd-form-card"
      title={<Space size={8}><Tag color="warning">{fromSubflow ? '子流程待填写' : '待填写'}</Tag><span>{form.title || form.label}</span></Space>}
      style={{ marginBottom: 12 }}
    >
      {form.description && (
        <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>{form.description}</Typography.Paragraph>
      )}
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} />}
      <Form
        form={antdForm}
        layout="vertical"
        initialValues={initialValues}
        disabled={pending}
        onFinish={(values) => onSubmit((values.values ?? {}) as Record<string, unknown>)}
      >
        {form.fields.length > 0 ? (
          <ParamFields schema={form.fields} namePrefix={["values"]} />
        ) : (
          <Typography.Paragraph type="secondary">无需填写字段，点击下方按钮继续流程。</Typography.Paragraph>
        )}
        <Button type="primary" htmlType="submit" loading={pending}>提交并继续</Button>
      </Form>
    </Card>
  );
}

/** 节点详情（右侧面板） */
function NodeDetail({
  node, label, timing, branch, onViewData,
}: {
  node: FlowNodeRunRow;
  label: string;
  timing?: ReturnType<typeof deriveFlowDiagnostics>['timings'][number];
  branch?: ReturnType<typeof deriveFlowDiagnostics>['branches'][number];
  onViewData: () => void;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <dl className="frd-detail-meta-grid">
        <dt>状态</dt>
        <dd><Tag color={NODE_STATUS_COLOR[node.status] ?? 'default'} bordered={false}>{NODE_STATUS_LABEL[node.status] ?? node.status}</Tag></dd>
        <dt>类型</dt>
        <dd>{FLOW_NODE_TYPE_LABELS[node.nodeType as FlowNodeType] ?? node.nodeType}</dd>
        {node.durationMs != null && <><dt>耗时</dt><dd>{formatDuration(node.durationMs)}</dd></>}
        {node.startedAt && <><dt>开始</dt><dd>{dayjs(node.startedAt).format('MM-DD HH:mm:ss')}</dd></>}
        {node.finishedAt && <><dt>结束</dt><dd>{dayjs(node.finishedAt).format('MM-DD HH:mm:ss')}</dd></>}
        {(node.inputJson || node.outputJson) && (
          <>
            <dt>数据</dt>
            <dd>
              <Button size="small" type="link" className="frd-detail-data-link" onClick={onViewData}>
                查看输入 / 输出（完整数据 →）
              </Button>
            </dd>
          </>
        )}
      </dl>

      {node.errorMessage && (
        <div style={{ padding: '8px 12px', borderRadius: 6, background: 'color-mix(in srgb, var(--c-bad) 8%, transparent)', borderLeft: '2px solid var(--c-bad)', fontSize: 12, color: 'var(--c-bad)' }}>
          {node.errorMessage}
        </div>
      )}

      {timing && (
        <div>
          <h4 className="frd-detail-section-title">阶段耗时</h4>
          <PhaseTimings timing={timing} />
        </div>
      )}

      {branch && (
        <div>
          <h4 className="frd-detail-section-title">分支判断</h4>
          <BranchConditions branch={branch} />
        </div>
      )}
    </div>
  );
}
