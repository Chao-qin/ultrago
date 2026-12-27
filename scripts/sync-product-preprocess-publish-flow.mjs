#!/usr/bin/env node

import { applyTopology, appendTopologyEdges } from './publish-flow-topology.mjs';
import { layoutFlowGraph } from './publish-flow-layout.mjs';
import { migrateLegacyEdges, migrateLegacyPositions, removeRetiredNodes } from './publish-flow-migration.mjs';
import { syncProductReviewFlow } from './sync-product-review-flow.mjs';

const FLOW_NAME = '商品预处理与发布';
const CAPTURE_BOOK_NAME = '1688-offer-snatch';
const RESOLVE_CATEGORY_BOOK_NAME = 'doudian-resolve-category';
const PUBLISH_BOOK_NAME = 'doudian-publish-canonical';
const PUBLISH_PREVIEW_BOOK_NAME = 'doudian-publish-preview';
const DEFAULT_CONSOLE_URL = process.env.CONSOLE_URL || 'http://127.0.0.1:8790';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function syncProductPreprocessPublishGraph(graph, { capture, publish, preview, resolveCategory, reviewFlow }) {
  if (!capture?.id) throw new Error(`找不到采集 book「${CAPTURE_BOOK_NAME}」`);
  if (!resolveCategory?.id) throw new Error(`找不到类目解析 book「${RESOLVE_CATEGORY_BOOK_NAME}」`);
  if (!publish?.id) throw new Error(`找不到发布 book「${PUBLISH_BOOK_NAME}」`);
  if (!preview?.id) throw new Error(`找不到发布预检 book「${PUBLISH_PREVIEW_BOOK_NAME}」`);
  if (!reviewFlow?.id) throw new Error('找不到审阅补填子流程');
  const next = clone(graph);
  next.nodes ??= [];
  next.edges ??= [];
  removeRetiredNodes(next);
  migrateLegacyPositions(next);
  const { nodes, managedTargets } = applyTopology(next, { capture, publish, preview, resolveCategory, reviewFlow });
  migrateLegacyEdges(next, nodes, managedTargets);
  appendTopologyEdges(next, nodes);
  layoutFlowGraph(next, new Set([...managedTargets, nodes.input.id]));
  return next;
}

async function requestJson(baseUrl, path, init) {
  const response = await fetch(new URL(path, `${baseUrl.replace(/\/$/, '')}/`), init);
  const text = await response.text();
  const body = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`${init?.method || 'GET'} ${path} ${response.status}: ${JSON.stringify(body)}`);
  return body;
}

export async function syncProductPreprocessPublishFlow({ baseUrl = DEFAULT_CONSOLE_URL, dryRun = false } = {}) {
  const [flows, books] = await Promise.all([requestJson(baseUrl, '/api/flows'), requestJson(baseUrl, '/api/books')]);
  const capture = books.find((candidate) => candidate.name === CAPTURE_BOOK_NAME);
  const resolveCategory = books.find((candidate) => candidate.name === RESOLVE_CATEGORY_BOOK_NAME);
  const publish = books.find((candidate) => candidate.name === PUBLISH_BOOK_NAME);
  const preview = books.find((candidate) => candidate.name === PUBLISH_PREVIEW_BOOK_NAME);
  if (!capture || !resolveCategory || !publish || !preview) {
    throw new Error(`未索引采集、类目解析、发布或预检 book（${CAPTURE_BOOK_NAME} / ${RESOLVE_CATEGORY_BOOK_NAME} / ${PUBLISH_BOOK_NAME} / ${PUBLISH_PREVIEW_BOOK_NAME}），请先重新扫描 books`);
  }
  const syncedReviewFlow = await syncProductReviewFlow({ baseUrl, dryRun });
  const reviewFlow = { id: syncedReviewFlow.id ?? '__review-flow-pending__' };
  const matches = flows.filter((flow) => flow.name === FLOW_NAME);
  if (matches.length > 1) throw new Error(`找到 ${matches.length} 个「${FLOW_NAME}」flow，不确定该同步哪一个，请先清理`);
  let flow = matches[0];
  let created = false;
  if (!flow) {
    if (dryRun) return { id: null, name: FLOW_NAME, created: true, changed: true, graph: syncProductPreprocessPublishGraph({ nodes: [], edges: [] }, { capture, publish, preview, resolveCategory, reviewFlow }) };
    flow = await requestJson(baseUrl, '/api/flows', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: FLOW_NAME, description: '采集与预处理商品，由发布 book 选择发布或草稿并核验回执', graphJson: JSON.stringify({ nodes: [], edges: [] }) }),
    });
    created = true;
  }
  const graph = JSON.parse(flow.graphJson);
  const updatedGraph = syncProductPreprocessPublishGraph(graph, { capture, publish, preview, resolveCategory, reviewFlow });
  const changed = JSON.stringify(graph) !== JSON.stringify(updatedGraph);
  if (dryRun) return { id: flow.id, name: flow.name, created, changed, graph: updatedGraph };
  if (!changed) return { id: flow.id, name: flow.name, created, changed: false };
  const updated = await requestJson(baseUrl, `/api/flows/${encodeURIComponent(flow.id)}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ graphJson: JSON.stringify(updatedGraph) }),
  });
  return { id: updated.id, name: updated.name, created, changed: true };
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const urlIndex = process.argv.indexOf('--url');
  const baseUrl = urlIndex >= 0 ? process.argv[urlIndex + 1] : DEFAULT_CONSOLE_URL;
  syncProductPreprocessPublishFlow({ baseUrl, dryRun: process.argv.includes('--dry-run') })
    .then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`))
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
