import type { ParamSchemaFragment } from './param-runtime.js';
import { readPath } from './flow-branch.js';
import { portOutputKey } from './flow-ports.js';
import type { FlowNode } from './flow-types.js';

export type BusinessOutcomeStatus = string;

export interface BusinessOutcome {
  status: BusinessOutcomeStatus;
  label?: string;
  level?: 'success' | 'warning' | 'error' | 'info';
  reason: string;
  missingRequired: string[];
  resourceId?: string;
  resourceUrl?: string;
  receiptUrl?: string;
  nodeId?: string;
  runId?: string;
}

export const BUSINESS_OUTCOME_SCHEMA: ParamSchemaFragment = {
  type: 'object',
  'x-bcp-business-outcome': true,
  required: ['status', 'reason', 'missingRequired'],
  properties: {
    status: { type: 'string', minLength: 1 },
    label: { type: 'string' },
    level: { type: 'string', enum: ['success', 'warning', 'error', 'info'] },
    reason: { type: 'string', minLength: 1 },
    missingRequired: { type: 'array', items: { type: 'string' } },
    resourceId: { type: 'string' },
    resourceUrl: { type: 'string', pattern: '^https?://' },
    receiptUrl: { type: 'string', pattern: '^https?://' },
  },
};

interface NodeRow {
  nodeId: string;
  status: string;
  inputJson?: unknown;
  outputJson?: unknown;
  runId?: string | null;
  startedAt?: string | Date | null;
  iteration?: number | null;
}

interface OutcomeRun {
  status: string;
  graphSnapshot: unknown;
  nodes?: readonly NodeRow[];
}

function object(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null;
}

function parseObject(value: unknown): Record<string, unknown> | null {
  for (let depth = 0; depth < 3 && typeof value === 'string'; depth += 1) {
    if (value.length > 1_000_000) return null;
    try { value = JSON.parse(value); }
    catch { return null; }
  }
  const parsed = object(value);
  return parsed && !('$ref' in parsed) ? parsed : null;
}

function nonempty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function safeUrl(value: unknown): string | undefined {
  const text = nonempty(value);
  if (!text) return undefined;
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined;
  } catch { return undefined; }
}

function readOutcome(value: unknown): BusinessOutcome | null {
  const parsed = parseObject(value);
  const status = nonempty(parsed?.status);
  const reason = nonempty(parsed?.reason);
  const pending = parsed?.missingRequired;
  if (!status || !reason || !Array.isArray(pending) || !pending.every((item) => typeof item === 'string')) return null;
  const outcome: BusinessOutcome = {
    status, reason,
    missingRequired: [...new Set(pending.slice(0, 1000).map(nonempty).filter((item): item is string => !!item))],
  };
  for (const key of ['label', 'resourceId'] as const) {
    const text = nonempty(parsed?.[key]);
    if (text) outcome[key] = text;
  }
  for (const key of ['resourceUrl', 'receiptUrl'] as const) {
    const url = safeUrl(parsed?.[key]);
    if (url) outcome[key] = url;
  }
  const level = parsed?.level;
  if (level === 'success' || level === 'warning' || level === 'error' || level === 'info') outcome.level = level;
  return outcome;
}

function isOutcomeSchema(value: unknown): boolean {
  const schema = object(value);
  if (schema?.['x-bcp-business-outcome'] === true) return true;
  // 历史快照没有角色标注，仍可按同一份结构契约识别出参。
  const required = schema?.required;
  const properties = object(schema?.properties);
  return schema?.type === 'object' && Array.isArray(required)
    && ['status', 'reason', 'missingRequired'].every((key) => required.includes(key))
    && object(properties?.status)?.type === 'string'
    && object(properties?.reason)?.type === 'string'
    && object(properties?.missingRequired)?.type === 'array';
}

function uncertain(reason: string, row?: NodeRow): BusinessOutcome {
  return {
    status: 'needs_verification', label: '待核验', level: 'warning', reason, missingRequired: [],
    ...(row ? { nodeId: row.nodeId, ...(row.runId ? { runId: row.runId } : {}) } : {}),
  };
}

export function summarizeFlowRun(run: OutcomeRun): BusinessOutcome | null {
  if (!['success', 'failed', 'cancelled'].includes(run.status)) return null;
  const graph = parseObject(run.graphSnapshot);
  if (!Array.isArray(graph?.nodes) || !Array.isArray(graph.edges)) return null;
  const nodes = graph.nodes.map(object).filter((node): node is Record<string, unknown> => !!node);
  const edges = graph.edges.map(object).filter((edge): edge is Record<string, unknown> => !!edge);
  const outputs = nodes.filter((node) => node.type === 'flowOutput' && isOutcomeSchema(object(node.config)?.schema));
  const rows = run.nodes ?? [];
  const protectedRows = rows.filter((row) => nodes.some((node) =>
    node.id === row.nodeId && object(node.config)?.resumePolicy === 'verify-before-retry',
  ) && (row.status === 'success' || row.status === 'running' || !!row.startedAt || !!row.runId));
  if (!outputs.length && !protectedRows.length) return null;

  type EdgeValueState = 'defined' | 'undefined' | 'no-output' | 'unknown';
  const edgeValueState = (edge: Record<string, unknown>): EdgeValueState => {
    const source = nodes.find((candidate) => candidate.id === edge.source);
    if (!source || typeof edge.sourceHandle !== 'string') return 'no-output';
    const sourceRows = rows.filter((candidate) => candidate.nodeId === edge.source && candidate.status === 'success');
    if (sourceRows.length === 0) return 'no-output';
    let sawUnknown = false;
    for (const row of sourceRows) {
      let parsed: unknown = row.outputJson ?? '{}';
      if (typeof parsed === 'string') {
        if (parsed.length > 1_000_000) { sawUnknown = true; continue; }
        try { parsed = JSON.parse(parsed); } catch { sawUnknown = true; continue; }
      }
      const output = object(parsed);
      if (!output) { sawUnknown = true; continue; }
      if ('$ref' in output) { sawUnknown = true; continue; }
      const raw = output[portOutputKey(source as unknown as FlowNode, edge.sourceHandle)];
      const value = typeof edge.srcPath === 'string' ? readPath(raw, edge.srcPath) : raw;
      if (value !== undefined) return 'defined';
    }
    return sawUnknown ? 'unknown' : 'undefined';
  };

  const found: Array<{ outcome: BusinessOutcome; row: NodeRow }> = [];
  const visit = (nodeId: unknown, handle: unknown, path: unknown, seen: Set<unknown>): boolean => {
    if (typeof nodeId !== 'string' || typeof handle !== 'string' || seen.has(nodeId)) return false;
    const node = nodes.find((candidate) => candidate.id === nodeId);
    if (!node) return false;
    const next = new Set(seen).add(nodeId);
    let hasEvidence = false;
    // 汇合和出参只转交数据；沿连线保留原始生产者，才能关联正确的运行回执。
    if (node.type === 'flowOutput') {
      for (const edge of edges.filter((candidate) => candidate.target === nodeId && candidate.kind !== 'order')) {
        const upstream = typeof edge.srcPath === 'string' ? edge.srcPath : '$';
        const downstream = typeof path === 'string' ? path : '$';
        hasEvidence = visit(edge.source, edge.sourceHandle, `${upstream}${downstream.slice(1)}`, next) || hasEvidence;
      }
    } else if (node.type === 'merge') {
      // mergeValue picks the first declared input whose resolved value is not
      // undefined; follow only that producer so inactive ports cannot leak a
      // second business outcome into the summary.
      const config = object(node.config);
      const declared = Array.isArray(config?.inputs) && config.inputs.length > 0 ? config.inputs : null;
      const ports = declared
        ? declared.map((input) => object(input)?.id).filter((id): id is string => typeof id === 'string')
        : ['a', 'b'];
      const byPort = new Map(ports.flatMap((portId) => {
        const edge = edges.find((candidate) =>
          candidate.target === nodeId && candidate.targetHandle === portId && candidate.kind !== 'order');
        return edge ? [[portId, edge] as const] : [];
      }));
      const constants = object(config?.constants);
      const traverse = (edge: Record<string, unknown>) => {
        const upstream = typeof edge.srcPath === 'string' ? edge.srcPath : '$';
        const downstream = typeof path === 'string' ? path : '$';
        hasEvidence = visit(edge.source, edge.sourceHandle, `${upstream}${downstream.slice(1)}`, next) || hasEvidence;
      };
      let selectedPort: string | null | undefined;
      for (const row of rows.filter((candidate) => candidate.nodeId === nodeId && candidate.status === 'success')) {
        if (row.inputJson === undefined || row.inputJson === null) continue;
        let inputs: unknown = row.inputJson;
        if (typeof inputs === 'string') {
          if (inputs.length > 1_000_000) continue;
          try { inputs = JSON.parse(inputs); } catch { continue; }
        }
        const parsedInputs = object(inputs);
        if (!parsedInputs) continue;
        // The runner persisted the exact resolved inputs; replay mergeValue's
        // first-defined-port rule instead of guessing from upstream rows.
        selectedPort = ports.find((portId) => parsedInputs[portId] !== undefined) ?? null;
        break;
      }
      if (selectedPort !== undefined) {
        const edge = selectedPort === null ? undefined : byPort.get(selectedPort);
        // A skipped/failed direct upstream had no output to overwrite a same-port
        // constant; leave the outcome on the merge's own product instead of
        // attributing it to an ancestor along an inactive wire.
        const upstreamRan = edge && rows.some((row) => row.nodeId === edge.source && row.status === 'success');
        if (edge && upstreamRan) traverse(edge);
      } else if (declared || byPort.size > 0) {
        for (const portId of ports) {
          const edge = byPort.get(portId);
          const constant = constants?.[portId];
          if (edge) {
            const state = edgeValueState(edge);
            if (state === 'defined') {
              traverse(edge);
              break;
            }
            // A successful upstream (even with an undefined projection) still
            // overwrites a same-port constant in resolveInputs; only a skipped/
            // failed upstream lets the constant stand.
            if (state === 'unknown') break;
            if (state === 'no-output' && constant !== undefined) break;
            continue;
          }
          if (constant !== undefined) break;
        }
      } else {
        // Older graphs/contract fixtures may use arbitrary merge port names
        // without a declared inputs list; preserve wire-order relay there.
        for (const edge of edges.filter((candidate) => candidate.target === nodeId && candidate.kind !== 'order')) {
          traverse(edge);
        }
      }
    }
    if (hasEvidence) return true;
    for (const row of rows.filter((candidate) => candidate.nodeId === nodeId && candidate.status === 'success')) {
      const outputKey = portOutputKey(node as unknown as FlowNode, handle);
      const value = parseObject(row.outputJson)?.[outputKey];
      const result = readOutcome(typeof path === 'string' ? readPath(value, path) : value);
      if (result) {
        hasEvidence = true;
        // A routing script can forward an intact book receipt through a branch.
        // Require a unique wired producer and identical persisted values at each hop.
        let producer = row;
        if (node.type === 'branch' && path === '$.receipt.outcome' && result.resourceId) {
          const incoming = (target: string, port: string) => edges.filter((edge) =>
            edge.target === target && edge.targetHandle === port && edge.kind !== 'order' &&
            (!edge.srcPath || edge.srcPath === '$'));
          const routes = incoming(nodeId, 'input');
          const route = routes.length === 1 && routes[0]?.sourceHandle === 'output' ? routes[0].source : null;
          if (typeof route === 'string' && nodes.some((n) => n.id === route && n.type === 'script')) {
            const scripts = rows.filter((r) => r.nodeId === route && r.status === 'success');
            const receipts = incoming(route, 'receipt');
            const source = receipts.length === 1 && receipts[0]?.sourceHandle === 'outputs' ? receipts[0].source : null;
            const books = protectedRows.filter((r) => r.nodeId === source && r.status === 'success');
            const book = books.length === 1 ? books[0] : undefined;
            if (book && scripts.length === 1 &&
                JSON.stringify(parseObject(scripts[0]?.outputJson)?.output) === JSON.stringify(value) &&
                JSON.stringify(parseObject(book.outputJson)?.outputs) === JSON.stringify(object(value)?.receipt)) {
              producer = book;
            }
          }
        }
        const identified = { ...result, nodeId: producer.nodeId, ...(producer.runId ? { runId: producer.runId } : {}) };
        if (!found.some((candidate) => candidate.row === producer && JSON.stringify(candidate.outcome) === JSON.stringify(identified))) {
          found.push({ outcome: identified, row: producer });
        }
      }
    }
    return hasEvidence;
  };
  for (const output of outputs) visit(output.id, 'value', undefined, new Set());

  const unverified = protectedRows.find((row) => !found.some((candidate) => candidate.row === row));
  if (unverified) return uncertain('操作可能已发生，但缺少可读取的业务结果；重试前请核验外部状态', unverified);
  if (found.length === 1) return found[0]!.outcome;
  if (found.length > 1) {
    return {
      status: 'multiple', label: '多项业务结果', level: 'info', missingRequired: [],
      reason: found.map(({ outcome }) => `${outcome.label ?? outcome.status}：${outcome.reason}`).join('；'),
    };
  }
  if (run.status !== 'success') {
    return { status: 'failed', label: '业务失败', level: 'error', reason: '运行未完成，且未发现需要核验的外部操作', missingRequired: [] };
  }
  return uncertain('缺少可读取的业务结果，无法确认实际落点');
}
