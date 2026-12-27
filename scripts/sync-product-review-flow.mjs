#!/usr/bin/env node

import {
  REVIEW_FLOW_DESCRIPTION,
  REVIEW_FLOW_NAME,
  buildProductReviewGraph,
} from './publish-review-flow-topology.mjs';

const DEFAULT_CONSOLE_URL = process.env.CONSOLE_URL || 'http://127.0.0.1:8790';

async function requestJson(baseUrl, path, init) {
  const response = await fetch(new URL(path, `${baseUrl.replace(/\/$/, '')}/`), init);
  const text = await response.text();
  const body = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`${init?.method || 'GET'} ${path} ${response.status}: ${JSON.stringify(body)}`);
  return body;
}

/** Ensure the shared「商品审阅补填」subflow exists and matches the repo graph. */
export async function syncProductReviewFlow({ baseUrl = DEFAULT_CONSOLE_URL, dryRun = false } = {}) {
  const flows = await requestJson(baseUrl, '/api/flows');
  const matches = flows.filter((flow) => flow.name === REVIEW_FLOW_NAME);
  if (matches.length > 1) throw new Error(`找到 ${matches.length} 个「${REVIEW_FLOW_NAME}」flow，不确定该同步哪一个，请先清理`);
  const existing = matches[0];
  const graph = buildProductReviewGraph();

  if (!existing) {
    if (dryRun) {
      return { id: null, name: REVIEW_FLOW_NAME, created: true, changed: true, graph };
    }
    const created = await requestJson(baseUrl, '/api/flows', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: REVIEW_FLOW_NAME,
        description: REVIEW_FLOW_DESCRIPTION,
        graphJson: JSON.stringify(graph),
      }),
    });
    return { id: created.id, name: created.name, created: true, changed: true, graph };
  }

  const patch = {};
  const currentGraph = JSON.parse(existing.graphJson);
  if (JSON.stringify(currentGraph) !== JSON.stringify(graph)) patch.graphJson = JSON.stringify(graph);
  if ((existing.description ?? null) !== REVIEW_FLOW_DESCRIPTION) patch.description = REVIEW_FLOW_DESCRIPTION;
  const changed = Object.keys(patch).length > 0;
  if (!changed || dryRun) {
    return { id: existing.id, name: existing.name, created: false, changed, graph };
  }
  const updated = await requestJson(baseUrl, `/api/flows/${encodeURIComponent(existing.id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
  return { id: updated.id, name: updated.name, created: false, changed: true, graph };
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const urlIndex = process.argv.indexOf('--url');
  const baseUrl = urlIndex >= 0 ? process.argv[urlIndex + 1] : DEFAULT_CONSOLE_URL;
  syncProductReviewFlow({ baseUrl, dryRun: process.argv.includes('--dry-run') })
    .then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`))
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
