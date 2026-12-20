#!/usr/bin/env node
/**
 * 同步「商品抓取」流程到 Console（从原版 agentchrome Console 数据库迁移）。
 *
 * 原版 db 里这条流程是「1688 原始抓取」book 的单节点包装：
 * flowInput(商品链接 / 出参jsonpath) → book(1688-offer-snatch) → flowOutput。
 * 它原本只存在于 console.db（flow definitions are not in git），开源版的新库没有它，
 * 这里按 repo-over-DB 的约定把它写成可重复执行的同步脚本。
 *
 * bookId 不能写死：新库的 Book 行由 filesync 重新生成，id 每次不同，所以按 book 名
 * 查当前库里的 id 再接线。
 */
const FLOW_NAME = '商品抓取';
const CAPTURE_BOOK_NAME = '1688-offer-snatch';
const DEFAULT_CONSOLE_URL = process.env.CONSOLE_URL || 'http://127.0.0.1:8790';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function syncSnatchGraph(graph, { capture } = {}) {
  if (!capture?.id) throw new Error(`找不到采集 book「${CAPTURE_BOOK_NAME}」`);
  const next = clone(graph);
  next.nodes ??= [];
  next.edges ??= [];

  const ensure = (id, type, position, create = true) => {
    let node = next.nodes.find((candidate) => candidate.id === id);
    if (!node && create) {
      node = { id, type, position, config: {} };
      next.nodes.push(node);
    }
    return node;
  };

  const inputId = 'flowInput-7dg3qi';
  const bookId = 'book-uxhvbh';
  const outputId = 'flowOutput-436ggv';
  const input = ensure(inputId, 'flowInput', { x: 99, y: -62 });
  const book = ensure(bookId, 'book', { x: 414.33333333333337, y: -6.666666666666686 });
  const output = ensure(outputId, 'flowOutput', { x: 764, y: 187 });

  input.config = {
    ...input.config,
    params: [
      { name: '商品链接', portId: 'pxtwj9wpw', required: false, schema: { type: 'string' } },
      { name: '出参jsonpath', portId: 'p823tikrg', required: false, schema: { type: 'string' } },
    ],
  };
  delete input.label;

  book.label = '1688商品抓取';
  book.config = { ...book.config, bookId: capture.id };

  output.label = '1688抓取出参';
  output.config = {
    ...output.config,
    schemaRef: { name: 'book-input-1688-offer-snatch' },
    portId: outputId,
  };

  const managed = new Set([inputId, bookId, outputId]);
  next.edges = next.edges.filter((edge) => !managed.has(edge.source) && !managed.has(edge.target));
  next.edges.push(
    {
      id: `xy-edge__${inputId}pxtwj9wpw-${bookId}offerUrl`,
      source: inputId,
      sourceHandle: 'pxtwj9wpw',
      target: bookId,
      targetHandle: 'offerUrl',
      kind: 'data',
    },
    {
      id: `xy-edge__${inputId}p823tikrg-${bookId}outFile`,
      source: inputId,
      sourceHandle: 'p823tikrg',
      target: bookId,
      targetHandle: 'outFile',
      kind: 'data',
    },
    {
      id: `xy-edge__${bookId}outputs-${outputId}value`,
      source: bookId,
      sourceHandle: 'outputs',
      target: outputId,
      targetHandle: 'value',
      kind: 'data',
    },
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

export async function syncSnatchFlow({ baseUrl = DEFAULT_CONSOLE_URL, dryRun = false } = {}) {
  const [flows, books] = await Promise.all([requestJson(baseUrl, '/api/flows'), requestJson(baseUrl, '/api/books')]);
  const capture = books.find((candidate) => candidate.name === CAPTURE_BOOK_NAME);
  if (!capture) throw new Error(`未索引采集 book「${CAPTURE_BOOK_NAME}」，请先重新扫描 books`);
  const matches = flows.filter((flow) => flow.name === FLOW_NAME);
  if (matches.length > 1) throw new Error(`找到 ${matches.length} 个「${FLOW_NAME}」flow，不确定该同步哪一个，请先清理`);
  let flow = matches[0];
  let created = false;
  if (!flow) {
    if (dryRun) {
      return {
        id: null,
        name: FLOW_NAME,
        created: true,
        changed: true,
        graph: syncSnatchGraph({ nodes: [], edges: [] }, { capture }),
      };
    }
    flow = await requestJson(baseUrl, '/api/flows', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: FLOW_NAME,
        description: '',
        graphJson: JSON.stringify({ nodes: [], edges: [] }),
      }),
    });
    created = true;
  }
  const graph = JSON.parse(flow.graphJson);
  const updatedGraph = syncSnatchGraph(graph, { capture });
  const changed = JSON.stringify(graph) !== JSON.stringify(updatedGraph);
  if (dryRun) return { id: flow.id, name: flow.name, created, changed, graph: updatedGraph };
  if (!changed) return { id: flow.id, name: flow.name, created, changed: false };
  const updated = await requestJson(baseUrl, `/api/flows/${encodeURIComponent(flow.id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ graphJson: JSON.stringify(updatedGraph) }),
  });
  return { id: updated.id, name: updated.name, created, changed: true };
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const urlIndex = process.argv.indexOf('--url');
  const baseUrl = urlIndex >= 0 ? process.argv[urlIndex + 1] : DEFAULT_CONSOLE_URL;
  syncSnatchFlow({ baseUrl, dryRun: process.argv.includes('--dry-run') })
    .then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`))
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
