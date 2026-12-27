import assert from 'node:assert/strict';
import test from 'node:test';
import { syncProductPreprocessPublishFlow, syncProductPreprocessPublishGraph } from './sync-product-preprocess-publish-flow.mjs';
import { buildProductReviewGraph } from './publish-review-flow-topology.mjs';
import { PRODUCT_PREPROCESS_OUTPUT_SCHEMA } from './sync-product-preprocess-flow.mjs';

const books = { capture: { id: 'capture' }, resolveCategory: { id: 'resolve-category' }, publish: { id: 'publish' }, preview: { id: 'preview' }, reviewFlow: { id: 'review-flow' } };

test('listing graph embeds the shared review subflow twice and exposes only the final output', () => {
  const graph = syncProductPreprocessPublishGraph({ nodes: [], edges: [] }, books);
  assert.equal(graph.nodes.length, 21);
  assert.equal(graph.nodes.filter((node) => node.type === 'script').length, 3);
  assert.equal(graph.nodes.filter((node) => node.type === 'review').length, 0);
  assert.equal(graph.nodes.filter((node) => node.type === 'flow').length, 2);
  assert.equal(graph.nodes.filter((node) => node.type === 'flowOutput').length, 1);
  assert.deepEqual(graph.nodes.filter((node) => node.type === 'book').map((node) => node.config.bookId), ['capture', 'resolve-category', 'preview', 'publish', 'publish']);
  const input = graph.nodes.find((node) => node.type === 'flowInput');
  assert.deepEqual(input.config.params.map((param) => param.name), ['offerUrl', 'profile', 'category', 'preprocessConfig', 'model', 'reviewMode']);
  const reviewMode = input.config.params.find((param) => param.name === 'reviewMode');
  assert.deepEqual(reviewMode.schema.enum, ['always', 'onIssues', 'off']);
  assert.equal(reviewMode.default, 'always');
  assert.ok(graph.nodes.some((node) => node.id === 'script-review-policy'));
  assert.ok(graph.nodes.some((node) => node.id === 'branch-review-mode'));
  assert.ok(graph.edges.some((edge) => edge.source === 'branch-ready' && edge.sourceHandle === 'draftable' && edge.target === 'branch-review-mode'));
  assert.ok(graph.edges.some((edge) => edge.source === 'script-review-policy' && edge.target === 'branch-ready'));
  const publish = graph.nodes.find((node) => node.config.bookId === 'publish');
  assert.equal(publish.config.mode, 'auto');
  assert.equal(publish.config.resumePolicy, 'verify-before-retry');
  assert.equal(graph.edges.find((edge) => edge.target === publish.id && edge.targetHandle === 'publication').srcPath, '$.publication');
  for (const subflow of graph.nodes.filter((node) => node.type === 'flow')) {
    assert.equal(subflow.config.flowId, 'review-flow');
  }
  assert.ok(graph.edges.some((edge) => edge.source === 'branch-platform-check'
    && edge.sourceHandle === 'review' && edge.target === 'late-review-subflow'));
  assert.ok(graph.edges.some((edge) => edge.source === 'branch-late-review-outcome'
    && edge.sourceHandle === 'otherwise' && edge.target === 'book-publish-after-platform-review'));

  const reviewGraph = buildProductReviewGraph();
  assert.equal(reviewGraph.nodes.filter((node) => node.type === 'review').length, 1);
  assert.equal(reviewGraph.nodes.filter((node) => node.type === 'script').length, 4);
  const review = reviewGraph.nodes.find((node) => node.type === 'review');
  for (const path of ['/category', '/images', '/qualityReport']) {
    assert.ok(review.config.immutablePaths.includes(path));
  }
  assert.equal(review.config.validatorNodeId, 'script-revalidate');
});

test('preprocess output contains one product and references the existing canonical contract', () => {
  assert.deepEqual(PRODUCT_PREPROCESS_OUTPUT_SCHEMA.required, ['canonical', 'publication', 'outcome']);
  assert.equal(PRODUCT_PREPROCESS_OUTPUT_SCHEMA.properties.addv2, undefined);
  assert.equal(PRODUCT_PREPROCESS_OUTPUT_SCHEMA.properties.doudianValues, undefined);
  assert.deepEqual(PRODUCT_PREPROCESS_OUTPUT_SCHEMA.properties.canonical.anyOf[0], { 'x-bcp-schema-ref': { name: 'canonical-product', version: 10 } });
});

test('sync retires the former outcome scripts and stays idempotent', () => {
  const graph = syncProductPreprocessPublishGraph({
    nodes: [
      { id: 'book-publish-draft', type: 'book', config: {} },
      { id: 'script-outcome-publish', type: 'script', config: {} },
      { id: 'script-outcome-draft', type: 'script', config: {} },
      { id: 'script-outcome-fallback', type: 'script', config: {} },
      { id: 'flow-output', type: 'flowOutput', config: {} },
      { id: 'custom', type: 'transform', config: { expression: '$' } },
    ], edges: [],
  }, books);
  assert.equal(graph.nodes.length, 22);
  assert.deepEqual(graph.nodes.find((node) => node.id === 'custom').config, { expression: '$' });
  assert.deepEqual(syncProductPreprocessPublishGraph(graph, books), graph);
});

test('migration refuses custom wires whose old branch or input meaning cannot be preserved', () => {
  for (const [source, sourceHandle] of [['branch-ready', 'ready'], ['flow-input', 'p-out-file'], ['flow-input', 'p-persist'], ['transform-fallback-category', 'category']]) {
    assert.throws(() => syncProductPreprocessPublishGraph({ nodes: [], edges: [{ id: 'custom-wire', source, sourceHandle, target: 'custom-node', targetHandle: 'input' }] }, books), /custom-wire/);
  }
});

test('managed nodes are laid out in columns without collisions while custom nodes keep their position', () => {
  const legacy = {
    nodes: [
      { id: 'script-preprocess', type: 'script', position: { x: 600, y: 0 }, config: {} },
      { id: 'branch-ready', type: 'branch', position: { x: 900, y: 0 }, config: {} },
      { id: 'book-publish', type: 'book', position: { x: 1200, y: -100 }, config: {} },
      { id: 'custom', type: 'transform', position: { x: 777, y: 777 }, config: {} },
    ],
    edges: [],
  };
  const graph = syncProductPreprocessPublishGraph(legacy, books);
  const pos = (id) => graph.nodes.find((node) => node.id === id).position;
  assert.deepEqual(pos('custom'), { x: 777, y: 777 });
  assert.ok(pos('script-preprocess').x < pos('branch-ready').x);
  assert.ok(pos('branch-ready').x < pos('book-publish').x);
  const managed = graph.nodes.filter((node) => node.id !== 'custom');
  for (const node of managed) {
    assert.ok(Number.isFinite(node.position.x) && Number.isFinite(node.position.y));
  }
  // Same column (same x) nodes must be vertically separated; different columns
  // are 360px apart, wider than the 300px card limit.
  const columns = new Map();
  for (const node of managed) {
    const key = node.position.x;
    if (!columns.has(key)) columns.set(key, []);
    columns.get(key).push(node);
  }
  for (const column of columns.values()) {
    column.sort((a, b) => a.position.y - b.position.y);
    for (let index = 1; index < column.length; index += 1) {
      const previous = column[index - 1];
      const current = column[index];
      assert.ok(current.position.y - previous.position.y >= 120,
        `${previous.id} and ${current.id} collide in column x=${current.position.x}`);
    }
  }
});

test('sync refuses an ambiguous parent flow before touching the review subflow', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    calls.push(`${init?.method ?? 'GET'} ${path}`);
    if (path === '/api/flows') {
      return Response.json([
        { id: 'p1', name: '商品预处理与发布', graphJson: '{"nodes":[],"edges":[]}' },
        { id: 'p2', name: '商品预处理与发布', graphJson: '{"nodes":[],"edges":[]}' },
      ]);
    }
    if (path === '/api/books') {
      return Response.json([
        { id: 'b1', name: '1688-offer-snatch' },
        { id: 'b2', name: 'doudian-resolve-category' },
        { id: 'b3', name: 'doudian-publish-canonical' },
        { id: 'b4', name: 'doudian-publish-preview' },
      ]);
    }
    return Response.json({ message: 'unexpected write' }, { status: 500 });
  };
  try {
    await assert.rejects(() => syncProductPreprocessPublishFlow({ baseUrl: 'http://console.test' }), /找到 2 个/);
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual(calls.sort(), ['GET /api/books', 'GET /api/flows']);
});
