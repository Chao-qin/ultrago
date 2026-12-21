#!/usr/bin/env node
/**
 * 把原版 agentchrome Console 数据库里的历史流程（Flow）导入当前 UltraGo Console。
 *
 * 数据源：`resource/legacy/flows.json`（从原版 agentchrome 的
 * resource/db/console.db 导出，含 3 条在用 + 12 条已软删流程）。
 *
 * 背景：Flow 定义只存在 Console 数据库里、不在 git；开源版的新库是空的，旧的
 * 在库流程只能靠这份快照 + 本脚本搬过来。规则与其它 seed/sync 脚本一致：
 *   - 只新增缺失的，不覆盖当前库里已有的同名流程；
 *   - 原库里软删的流程照原样建出来后再 DELETE（保持「已删除」而不是复活一堆旧实验）；
 *   - 原库的 bookId 是旧库主键，按 book 名解析成当前库的 Book id 后再接线。
 *
 * 用法：
 *   node scripts/import-legacy-flows.mjs [--url http://127.0.0.1:8790] [--dry-run] [--skip-deleted]
 */
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LEGACY_FILE = resolve(ROOT, 'resource/legacy/flows.json');
const DEFAULT_CONSOLE_URL = process.env.CONSOLE_URL || 'http://127.0.0.1:8790';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** 把一条旧流程解析成可 POST 的形态：bookId 按 bookRefs 里的书名换成当前库 id。 */
export function resolveLegacyFlow(flow, booksByName) {
  const graph = clone(flow.graph ?? { nodes: [], edges: [] });
  graph.nodes ??= [];
  graph.edges ??= [];
  for (const node of graph.nodes) {
    if (node.type !== 'book') continue;
    const bookName = flow.bookRefs?.[node.id];
    if (!bookName) throw new Error(`流程「${flow.name}」的 book 节点 ${node.id} 缺少 bookRefs 映射`);
    const book = booksByName.get(bookName);
    if (!book) throw new Error(`流程「${flow.name}」引用的 book「${bookName}」不在当前库里，请先 rescan books`);
    node.config = { ...(node.config ?? {}), bookId: book.id };
  }
  return {
    name: flow.name,
    description: flow.description ?? null,
    graphJson: JSON.stringify(graph),
    enabled: flow.enabled !== false,
    tags: flow.tags ?? null,
    deleted: Boolean(flow.deleted),
  };
}

/** 算出要创建哪些流程；测试直接拿这个纯函数断言，不碰网络。 */
export function planLegacyImport({ legacy, existingFlows, books, includeDeleted = true }) {
  const booksByName = new Map(books.map((book) => [book.name, book]));
  const existingNames = new Set(existingFlows.map((flow) => flow.name));
  const actions = [];
  for (const flow of legacy) {
    if (flow.deleted && !includeDeleted) {
      actions.push({ action: 'skip', name: flow.name, reason: 'deleted' });
      continue;
    }
    if (existingNames.has(flow.name)) {
      actions.push({ action: 'skip', name: flow.name, reason: 'already-exists' });
      continue;
    }
    actions.push({ action: 'create', flow: resolveLegacyFlow(flow, booksByName) });
  }
  return actions;
}

export function loadLegacyFlows(file = LEGACY_FILE) {
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(doc.flows)) throw new Error(`${file}: missing flows[]`);
  return doc.flows;
}

async function requestJson(baseUrl, path, init) {
  const response = await fetch(new URL(path, `${baseUrl.replace(/\/$/, '')}/`), init);
  const text = await response.text();
  const body = text ? JSON.parse(text) : null;
  if (!response.ok) {
    throw new Error(`${init?.method || 'GET'} ${path} ${response.status}: ${typeof body === 'string' ? body : JSON.stringify(body)}`);
  }
  return body;
}

export async function importLegacyFlows({
  baseUrl = DEFAULT_CONSOLE_URL,
  dryRun = false,
  includeDeleted = true,
  file = LEGACY_FILE,
} = {}) {
  const legacy = loadLegacyFlows(file);
  const [existingFlows, books] = await Promise.all([
    requestJson(baseUrl, '/api/flows?includeDeleted=true'),
    requestJson(baseUrl, '/api/books'),
  ]);
  const actions = planLegacyImport({ legacy, existingFlows, books, includeDeleted });
  if (dryRun) return { dryRun: true, actions };
  const results = [];
  for (const action of actions) {
    if (action.action === 'skip') {
      results.push(action);
      continue;
    }
    const flow = action.flow;
    const created = await requestJson(baseUrl, '/api/flows', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: flow.name,
        description: flow.description,
        graphJson: flow.graphJson,
        tags: flow.tags,
      }),
    });
    if (flow.deleted) {
      await requestJson(baseUrl, `/api/flows/${encodeURIComponent(created.id)}`, { method: 'DELETE' });
    }
    results.push({ action: 'created', name: flow.name, id: created.id, deleted: flow.deleted });
  }
  return { dryRun: false, results };
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const urlIndex = process.argv.indexOf('--url');
  const baseUrl = urlIndex >= 0 ? process.argv[urlIndex + 1] : DEFAULT_CONSOLE_URL;
  importLegacyFlows({
    baseUrl,
    dryRun: process.argv.includes('--dry-run'),
    includeDeleted: !process.argv.includes('--skip-deleted'),
  })
    .then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`))
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
