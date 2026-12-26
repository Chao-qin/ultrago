#!/usr/bin/env node

import { PRODUCT_INPUT_SCHEMA, PRODUCT_PREPROCESS_OUTPUT_SCHEMA, PREPROCESS_CONFIG_SCHEMA } from './sync-product-preprocess-flow.mjs';
import { BUSINESS_OUTCOME_SCHEMA } from '../packages/shared/dist/flow-business-outcome.js';

const FLOW_NAME = '商品预处理与发布';
const CAPTURE_BOOK_NAME = '1688-offer-snatch';
const RESOLVE_CATEGORY_BOOK_NAME = 'doudian-resolve-category';
const PUBLISH_BOOK_NAME = 'doudian-publish-canonical';
const DEFAULT_CONSOLE_URL = process.env.CONSOLE_URL || 'http://127.0.0.1:8790';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** Old canvas positions that would collide with the new category-branch nodes;
 *  migrate only the exact legacy defaults so manual layout changes survive. */
const LEGACY_POSITIONS = {
  'script-preprocess': [{ x: 600, y: 0 }, { x: 1600, y: 0 }],
  'branch-ready': [{ x: 900, y: 0 }, { x: 1900, y: 0 }],
  'book-publish': [{ x: 1200, y: -100 }, { x: 2200, y: -100 }],
  'merge-business-outcome': [{ x: 1500, y: 0 }, { x: 2500, y: 0 }],
  'flow-business-outcome': [{ x: 1800, y: 0 }, { x: 2800, y: 0 }],
};

function ensureNode(graph, id, type, position) {
  const existing = graph.nodes.find((node) => node.id === id);
  if (existing) {
    const legacy = LEGACY_POSITIONS[id];
    if (legacy && existing.position?.x === legacy[0].x && existing.position?.y === legacy[0].y) {
      existing.position = clone(legacy[1]);
    }
    return existing;
  }
  const created = { id, type, position, config: {} };
  graph.nodes.push(created);
  return created;
}

export function syncProductPreprocessPublishGraph(graph, { capture, publish, resolveCategory }) {
  if (!capture?.id) throw new Error(`找不到采集 book「${CAPTURE_BOOK_NAME}」`);
  if (!resolveCategory?.id) throw new Error(`找不到类目解析 book「${RESOLVE_CATEGORY_BOOK_NAME}」`);
  if (!publish?.id) throw new Error(`找不到发布 book「${PUBLISH_BOOK_NAME}」`);
  const next = clone(graph);
  next.nodes ??= [];
  next.edges ??= [];
  const retired = new Set(['book-publish-draft', 'script-outcome-publish', 'script-outcome-draft', 'script-outcome-fallback', 'flow-output', 'transform-fallback-category']);
  next.nodes = next.nodes.filter((node) => !retired.has(node.id));

  const input = ensureNode(next, 'flow-input', 'flowInput', { x: 0, y: 0 });
  const captureNode = ensureNode(next, 'book-capture', 'book', { x: 300, y: 0 });
  const resolveNode = ensureNode(next, 'resolve-category', 'book', { x: 600, y: 0 });
  const categoryBranch = ensureNode(next, 'branch-category', 'branch', { x: 900, y: 0 });
  const resolvedTransform = ensureNode(next, 'transform-resolved-category', 'transform', { x: 1200, y: -150 });
  const mergeCategory = ensureNode(next, 'merge-category', 'merge', { x: 1350, y: 0 });
  const preprocess = ensureNode(next, 'script-preprocess', 'script', { x: 1600, y: 0 });
  const branch = ensureNode(next, 'branch-ready', 'branch', { x: 1900, y: 0 });
  const publishNode = ensureNode(next, 'book-publish', 'book', { x: 2200, y: -100 });
  const merge = ensureNode(next, 'merge-business-outcome', 'merge', { x: 2500, y: 0 });
  const output = ensureNode(next, 'flow-business-outcome', 'flowOutput', { x: 2800, y: 0 });

  input.label = '商品预处理与发布入参';
  input.config = {
    params: [
      { name: 'offerUrl', portId: 'p-offer-url', required: true, description: '1688 商品详情页 URL', schema: { type: 'string', minLength: 1 } },
      { name: 'profile', portId: 'p-profile', required: true, schemaRef: { name: 'shop-profile' } },
      { name: 'category', portId: 'p-category', required: false, schema: clone(PRODUCT_INPUT_SCHEMA.properties.category) },
      { name: 'preprocessConfig', portId: 'p-preprocess-config', required: false, description: '商品预处理策略配置：从 product-preprocess-config SchemaRecord 选择；省略时使用默认策略。', schemaRef: { name: 'product-preprocess-config', version: 2 } },
      { name: 'model', portId: 'p-model', required: false, description: '可选：本次运行使用的网关模型 id（网关 /v1/models 里的，例如 gpt-5.6-terra）。留空则由脚本按网关模型表自动选择。', schema: { type: 'string', 'x-bcp-options-source': 'llm-models' } },
    ],
  };
  captureNode.label = '1688 商品采集';
  captureNode.config = { bookId: capture.id, mode: 'auto', resumePolicy: 'retry' };
  resolveNode.label = '抖店精确类目';
  resolveNode.config = { bookId: resolveCategory.id, mode: 'auto', resumePolicy: 'retry' };
  categoryBranch.label = '抖店类目是否解析成功';
  categoryBranch.config = {
    cases: [{ id: 'resolved', label: '使用抖店真实类目', left: '$.ok', op: 'isTrue' }],
    otherwise: true,
  };
  resolvedTransform.label = '提取真实类目';
  resolvedTransform.config = {
    outputs: [{ id: 'category', label: 'category', expr: '$.category', schema: clone(PRODUCT_INPUT_SCHEMA.properties.category) }],
  };
  mergeCategory.label = '采用类目';
  mergeCategory.config = { inputs: [{ id: 'resolved', label: '抖店真实类目' }, { id: 'fallback', label: '回退原类目' }] };
  preprocess.label = '商品预处理';
  preprocess.config = {
    command: ['python3', '.claude/skills/product-preprocess/scripts/preprocess_wrapper.py'],
    timeoutMs: 600_000,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['raw', 'profile'],
      properties: {
        raw: clone(PRODUCT_INPUT_SCHEMA.properties.raw),
        profile: { 'x-bcp-schema-ref': { name: 'shop-profile' } },
        category: clone(PRODUCT_INPUT_SCHEMA.properties.category),
        preprocessConfig: clone(PREPROCESS_CONFIG_SCHEMA),
        model: { type: 'string' },
      },
    },
    outputSchema: clone(PRODUCT_PREPROCESS_OUTPUT_SCHEMA),
  };
  branch.label = '是否具备填表条件';
  branch.config = {
    cases: [{ id: 'draftable', label: '具备填表条件', left: '$.publication.canDraft', op: 'isTrue' }],
    otherwise: true,
  };
  publishNode.label = '抖店发布或存草稿';
  publishNode.config = { bookId: publish.id, mode: 'auto', constants: { mode: 'auto' }, resumePolicy: 'verify-before-retry' };
  merge.label = '业务结果';
  merge.config = { inputs: [{ id: 'completed' }, { id: 'stopped' }] };
  output.label = '业务结果';
  output.config = { portId: 'value', schema: clone(BUSINESS_OUTCOME_SCHEMA) };

  const managedTargets = new Set([
    captureNode.id, resolveNode.id, categoryBranch.id, resolvedTransform.id, mergeCategory.id,
    preprocess.id, branch.id, publishNode.id, merge.id, output.id,
  ]);
  for (const edge of next.edges) {
    if (retired.has(edge.target) || managedTargets.has(edge.target)) continue;
    if (retired.has(edge.source)) {
      throw new Error(`自定义连线 ${edge.id} 来自将被移除的节点 ${edge.source}，请先手动调整连线`);
    }
    if ((edge.source === branch.id && edge.sourceHandle === 'ready')
      || (edge.source === input.id && ['p-out-file', 'p-persist'].includes(edge.sourceHandle))) {
      throw new Error(`自定义连线 ${edge.id} 使用将被移除的端口 ${edge.sourceHandle}，请先手动调整连线`);
    }
  }
  const replacements = {
    'book-publish-draft': { source: publishNode.id, sourceHandle: 'outputs' },
    'script-outcome-publish': { source: publishNode.id, sourceHandle: 'outputs', srcPath: '$.outcome' },
    'script-outcome-draft': { source: publishNode.id, sourceHandle: 'outputs', srcPath: '$.outcome' },
    'script-outcome-fallback': { source: branch.id, sourceHandle: 'otherwise', srcPath: '$.outcome' },
    'flow-output': { source: preprocess.id, sourceHandle: 'output' },
  };
  next.edges = next.edges.filter((edge) => !retired.has(edge.source) && !retired.has(edge.target) && !managedTargets.has(edge.target)).map((edge) => {
    const replacement = replacements[edge.source];
    if (!replacement) return edge;
    const srcPath = replacement.srcPath ? `${replacement.srcPath}${(edge.srcPath ?? '$').slice(1)}` : edge.srcPath;
    return { ...edge, ...replacement, ...(srcPath ? { srcPath } : {}) };
  });
  const wire = (id, source, sourceHandle, target, targetHandle, srcPath) => ({
    id, source: source.id, sourceHandle, target: target.id, targetHandle, kind: 'data', ...(srcPath ? { srcPath } : {}),
  });
  next.edges.push(
    wire('edge-offer-url', input, 'p-offer-url', captureNode, 'offerUrl'),
    wire('edge-raw', captureNode, 'outputs', preprocess, 'raw'),
    wire('edge-profile', input, 'p-profile', preprocess, 'profile'),
    wire('edge-category-fallback-data', input, 'p-category', mergeCategory, 'fallback'),
    wire('edge-preprocess-config', input, 'p-preprocess-config', preprocess, 'preprocessConfig'),
    wire('edge-model-script-preprocess', input, 'p-model', preprocess, 'model'),
    wire('edge-resolve-title', captureNode, 'outputs', resolveNode, 'title', '$.title'),
    wire('edge-resolve-images', captureNode, 'outputs', resolveNode, 'mainImages', '$.mainImages'),
    wire('edge-resolve-result', resolveNode, 'outputs', categoryBranch, 'input'),
    wire('edge-category-resolved', categoryBranch, 'resolved', resolvedTransform, 'input'),
    wire('edge-resolved-to-merge', resolvedTransform, 'category', mergeCategory, 'resolved'),
    wire('edge-category-to-preprocess', mergeCategory, 'output', preprocess, 'category'),
    wire('edge-preprocess-ready', preprocess, 'output', branch, 'input'),
    wire('edge-product', branch, 'draftable', publishNode, 'product', '$.canonical'),
    wire('edge-publication', branch, 'draftable', publishNode, 'publication', '$.publication'),
    wire('edge-completed', publishNode, 'outputs', merge, 'completed', '$.outcome'),
    wire('edge-stopped', branch, 'otherwise', merge, 'stopped', '$.outcome'),
    wire('edge-business-outcome', merge, 'output', output, 'value'),
  );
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
  if (!capture || !resolveCategory || !publish) {
    throw new Error(`未索引采集、类目解析或发布 book（${CAPTURE_BOOK_NAME} / ${RESOLVE_CATEGORY_BOOK_NAME} / ${PUBLISH_BOOK_NAME}），请先重新扫描 books`);
  }
  const matches = flows.filter((flow) => flow.name === FLOW_NAME);
  if (matches.length > 1) throw new Error(`找到 ${matches.length} 个「${FLOW_NAME}」flow，不确定该同步哪一个，请先清理`);
  let flow = matches[0];
  let created = false;
  if (!flow) {
    if (dryRun) return { id: null, name: FLOW_NAME, created: true, changed: true, graph: syncProductPreprocessPublishGraph({ nodes: [], edges: [] }, { capture, publish, resolveCategory }) };
    flow = await requestJson(baseUrl, '/api/flows', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: FLOW_NAME, description: '采集与预处理商品，由发布 book 选择发布或草稿并核验回执', graphJson: JSON.stringify({ nodes: [], edges: [] }) }),
    });
    created = true;
  }
  const graph = JSON.parse(flow.graphJson);
  const updatedGraph = syncProductPreprocessPublishGraph(graph, { capture, publish, resolveCategory });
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
