import assert from 'node:assert/strict';
import test from 'node:test';
import { BUSINESS_OUTCOME_SCHEMA, summarizeFlowRun } from './flow-business-outcome.js';

const outcome = { status: 'sent', label: '已送达', level: 'success', reason: '服务返回回执', missingRequired: [], resourceId: 'message-1' };
const graph = {
  nodes: [
    { id: 'arbitrary-task', type: 'book', config: { resumePolicy: 'verify-before-retry' } },
    { id: 'result', type: 'flowOutput', config: { portId: 'value', schema: BUSINESS_OUTCOME_SCHEMA } },
  ],
  edges: [{ source: 'arbitrary-task', sourceHandle: 'outputs', srcPath: '$.outcome', target: 'result', targetHandle: 'value' }],
};
const row = (value: unknown = outcome) => ({ nodeId: 'arbitrary-task', status: 'success', runId: 'run-1', outputJson: JSON.stringify({ outputs: { outcome: value } }) });

test('business results follow declared output wires for any book and status', () => {
  const result = summarizeFlowRun({ status: 'success', graphSnapshot: graph, nodes: [row()] });
  assert.equal(result?.status, 'sent');
  assert.equal(result?.resourceId, 'message-1');
  assert.equal(result?.runId, 'run-1');
});

test('renaming every node does not change business classification', () => {
  const renamed = {
    nodes: graph.nodes.map((node) => ({ ...node, id: `new-${node.id}` })),
    edges: graph.edges.map((edge) => ({ ...edge, source: `new-${edge.source}`, target: `new-${edge.target}` })),
  };
  const result = summarizeFlowRun({ status: 'success', graphSnapshot: renamed, nodes: [{ ...row(), nodeId: 'new-arbitrary-task' }] });
  assert.equal(result?.status, 'sent');
});

test('a protected attempted operation without a result requires verification', () => {
  const result = summarizeFlowRun({ status: 'failed', graphSnapshot: graph, nodes: [{ nodeId: 'arbitrary-task', status: 'failed', startedAt: new Date(), runId: 'run-1' }] });
  assert.equal(result?.status, 'needs_verification');
  assert.equal(result?.runId, 'run-1');
});

test('a downstream failure preserves a verified operation result', () => {
  assert.equal(summarizeFlowRun({ status: 'failed', graphSnapshot: graph, nodes: [row()] })?.status, 'sent');
});

test('unstarted failures are not reported as external operations', () => {
  assert.equal(summarizeFlowRun({ status: 'failed', graphSnapshot: graph, nodes: [{ nodeId: 'arbitrary-task', status: 'skipped' }] })?.status, 'failed');
});

test('ordinary outputs and familiar product node names do not opt into business reporting', () => {
  assert.equal(summarizeFlowRun({ status: 'success', graphSnapshot: {
    nodes: [{ id: 'script-preprocess', type: 'script', config: {} }, { id: 'book-publish', type: 'book', config: {} }], edges: [],
  }, nodes: [] }), null);
});

test('active runs do not claim a final result', () => {
  for (const status of ['pending', 'running', 'paused']) {
    assert.equal(summarizeFlowRun({ status, graphSnapshot: graph, nodes: [row()] }), null);
  }
});

test('malformed, offloaded and unsafe outcome evidence is handled conservatively', () => {
  for (const value of [null, { $ref: 'archive.json' }, { status: 'sent' }]) {
    assert.equal(summarizeFlowRun({ status: 'success', graphSnapshot: graph, nodes: [row(value)] })?.status, 'needs_verification');
  }
  const result = summarizeFlowRun({ status: 'success', graphSnapshot: graph, nodes: [row({ ...outcome, resourceUrl: 'javascript:alert(1)', receiptUrl: 'https://example.com/receipt' })] });
  assert.equal(result?.resourceUrl, undefined);
  assert.equal(result?.receiptUrl, 'https://example.com/receipt');
});

test('branch and merge relay business results without scripts or ID conventions', () => {
  const snapshot = {
    nodes: [
      { id: 'choice', type: 'branch', config: {} },
      { id: 'join', type: 'merge', config: {} },
      graph.nodes[1],
    ],
    edges: [
      { source: 'choice', sourceHandle: 'otherwise', srcPath: '$.outcome', target: 'join', targetHandle: 'stopped' },
      { source: 'join', sourceHandle: 'output', target: 'result', targetHandle: 'value' },
    ],
  };
  const result = summarizeFlowRun({ status: 'success', graphSnapshot: snapshot, nodes: [{ nodeId: 'choice', status: 'success', outputJson: JSON.stringify({ otherwise: { outcome: { ...outcome, status: 'needs_input' } } }) }] });
  assert.equal(result?.status, 'needs_input');
});

test('merge traversal composes projections and ignores order edges', () => {
  const snapshot = {
    nodes: [...graph.nodes, { id: 'join', type: 'merge', config: {} }],
    edges: [
      { source: 'arbitrary-task', sourceHandle: 'outputs', target: 'join', targetHandle: 'completed', srcPath: '$.nested', kind: 'data' },
      { source: 'join', sourceHandle: 'output', target: 'result', targetHandle: 'value', srcPath: '$.outcome', kind: 'data' },
      { source: 'order-only', sourceHandle: 'outputs', target: 'join', targetHandle: 'completed', kind: 'order' },
    ],
  };
  const result = summarizeFlowRun({ status: 'success', graphSnapshot: snapshot, nodes: [{ ...row(), outputJson: JSON.stringify({ outputs: { nested: { outcome } } }) }] });
  assert.equal(result?.status, 'sent');
  assert.equal(result?.runId, 'run-1');
});

test('multiple output ports referring to the same outcome do not duplicate it', () => {
  const snapshot = {
    nodes: [...graph.nodes, { ...graph.nodes[1], id: 'result2' }],
    edges: [...graph.edges, { ...graph.edges[0], target: 'result2' }],
  };
  const outputRows = ['result', 'result2'].map((nodeId) => ({ nodeId, status: 'success', outputJson: JSON.stringify({ value: outcome }) }));
  assert.equal(summarizeFlowRun({ status: 'success', graphSnapshot: snapshot, nodes: [row(), ...outputRows] })?.status, 'sent');
});

test('merge follows the first declared input that actually carries a value', () => {
  const first = { ...outcome, status: 'sent', reason: 'first' };
  const second = { ...outcome, status: 'draft_saved', reason: 'second' };
  const snapshot = {
    nodes: [
      { id: 'a', type: 'transform', config: { outputs: [{ id: 'out', label: 'A' }] } },
      { id: 'b', type: 'transform', config: { outputs: [{ id: 'out', label: 'B' }] } },
      { id: 'join', type: 'merge', config: { inputs: [{ id: 'b' }, { id: 'a' }] } },
      { id: 'o', type: 'flowOutput', config: { schema: BUSINESS_OUTCOME_SCHEMA } },
    ],
    edges: [
      { source: 'a', sourceHandle: 'out', target: 'join', targetHandle: 'a' },
      { source: 'b', sourceHandle: 'out', target: 'join', targetHandle: 'b' },
      { source: 'join', sourceHandle: 'output', target: 'o', targetHandle: 'value' },
    ],
  };
  const rows: Array<Record<string, unknown>> = [
    { nodeId: 'a', status: 'success', outputJson: JSON.stringify({ A: first }) },
    { nodeId: 'b', status: 'success', outputJson: JSON.stringify({ B: second }) },
    { nodeId: 'join', status: 'success', inputJson: JSON.stringify({ b: second, a: first }), outputJson: JSON.stringify({ output: second }) },
    { nodeId: 'o', status: 'success', outputJson: JSON.stringify({ value: second }) },
  ];
  assert.equal(summarizeFlowRun({ status: 'success', graphSnapshot: snapshot, nodes: rows as never })?.status, 'draft_saved');
  assert.equal(summarizeFlowRun({ status: 'success', graphSnapshot: snapshot, nodes: rows as never })?.nodeId, 'b');

  // The first declared port has no value (source failed): the executor falls through to a.
  const withFailedFirst: Array<Record<string, unknown>> = rows.filter((row) => row.nodeId !== 'b' && row.nodeId !== 'join');
  withFailedFirst.push({ nodeId: 'b', status: 'failed', outputJson: null });
  withFailedFirst.push({ nodeId: 'join', status: 'success', inputJson: JSON.stringify({ a: first }), outputJson: JSON.stringify({ output: first }) });
  assert.equal(summarizeFlowRun({ status: 'success', graphSnapshot: snapshot, nodes: withFailedFirst as never })?.status, 'sent');
  assert.equal(summarizeFlowRun({ status: 'success', graphSnapshot: snapshot, nodes: withFailedFirst as never })?.nodeId, 'a');
});

test('merge uses persisted resolved inputs to honor wires over constants and offloaded projections', () => {
  const wireOutcome = { ...outcome, status: 'sent', reason: 'from wire' };
  const secondOutcome = { ...outcome, status: 'draft_saved', reason: 'second port' };
  const constantOutcome = { ...outcome, status: 'needs_input', reason: 'from constant' };
  const base = {
    nodes: [
      { id: 'a', type: 'transform', config: { outputs: [{ id: 'out', label: 'A' }] } },
      { id: 'b', type: 'transform', config: { outputs: [{ id: 'out', label: 'B' }] } },
      { id: 'join', type: 'merge', config: { inputs: [{ id: 'a' }, { id: 'b' }], constants: { a: constantOutcome } } },
      { id: 'o', type: 'flowOutput', config: { schema: BUSINESS_OUTCOME_SCHEMA } },
    ],
    edges: [
      { source: 'a', sourceHandle: 'out', target: 'join', targetHandle: 'a' },
      { source: 'b', sourceHandle: 'out', target: 'join', targetHandle: 'b' },
      { source: 'join', sourceHandle: 'output', target: 'o', targetHandle: 'value' },
    ],
  };
  const rows = [
    { nodeId: 'a', status: 'success', outputJson: JSON.stringify({ A: wireOutcome }) },
    { nodeId: 'b', status: 'success', outputJson: JSON.stringify({ B: secondOutcome }) },
    { nodeId: 'join', status: 'success', inputJson: JSON.stringify({ a: wireOutcome, b: secondOutcome }), outputJson: JSON.stringify({ output: wireOutcome }) },
    { nodeId: 'o', status: 'success', outputJson: JSON.stringify({ value: wireOutcome }) },
  ];
  const wired = summarizeFlowRun({ status: 'success', graphSnapshot: base, nodes: rows as never });
  assert.equal(wired?.status, 'sent');
  assert.equal(wired?.nodeId, 'a', 'the edge overwrote the constant and produced the outcome');

  // First input was offloaded and its projection missed: executor persisted
  // only b in resolved inputs, so the summary must follow b's producer.
  const offloadedRows = [
    { nodeId: 'a', status: 'success', outputJson: JSON.stringify({ $ref: 'resource/flow-runs/big.json', bytes: 999 }) },
    { nodeId: 'b', status: 'success', outputJson: JSON.stringify({ B: secondOutcome }) },
    { nodeId: 'join', status: 'success', inputJson: JSON.stringify({ b: secondOutcome }), outputJson: JSON.stringify({ output: secondOutcome }) },
    { nodeId: 'o', status: 'success', outputJson: JSON.stringify({ value: secondOutcome }) },
  ];
  const second = summarizeFlowRun({ status: 'success', graphSnapshot: base, nodes: offloadedRows as never });
  assert.equal(second?.status, 'draft_saved');
  assert.equal(second?.nodeId, 'b');
});

test('merge does not attribute a constant to a skipped upstream merge', () => {
  const ancestorOutcome = { ...outcome, status: 'sent', reason: 'ancestor' };
  const constantOutcome = { ...outcome, status: 'needs_input', reason: 'constant' };
  const snapshot = {
    nodes: [
      { id: 'ancestor', type: 'book', config: {} },
      { id: 'm', type: 'merge', config: { inputs: [{ id: 'a' }, { id: 'b' }] } },
      { id: 'j', type: 'merge', config: { inputs: [{ id: 'a' }, { id: 'b' }], constants: { a: constantOutcome } } },
      { id: 'o', type: 'flowOutput', config: { schema: BUSINESS_OUTCOME_SCHEMA } },
    ],
    edges: [
      { source: 'ancestor', sourceHandle: 'outputs', target: 'm', targetHandle: 'a' },
      { source: 'm', sourceHandle: 'output', target: 'j', targetHandle: 'a' },
      { source: 'j', sourceHandle: 'output', target: 'o', targetHandle: 'value' },
    ],
  };
  const rows = [
    { nodeId: 'ancestor', status: 'success', outputJson: JSON.stringify({ outputs: ancestorOutcome }) },
    { nodeId: 'm', status: 'skipped', outputJson: null },
    { nodeId: 'j', status: 'success', inputJson: JSON.stringify({ a: constantOutcome }), outputJson: JSON.stringify({ output: constantOutcome }) },
    { nodeId: 'o', status: 'success', outputJson: JSON.stringify({ value: constantOutcome }) },
  ];
  const result = summarizeFlowRun({ status: 'success', graphSnapshot: snapshot, nodes: rows as never });
  assert.equal(result?.status, 'needs_input');
  assert.equal(result?.nodeId, 'j');
});

test('transform output labels and frozen flowOutput port ids still resolve the real runner format', () => {
  const snapshot = {
    nodes: [
      { id: 't', type: 'transform', config: { outputs: [{ id: 'outcome', label: '业务结果', expr: 'x' }] } },
      { id: 'o', type: 'flowOutput', config: { portId: 'o', schema: BUSINESS_OUTCOME_SCHEMA } },
    ],
    edges: [{ source: 't', sourceHandle: 'outcome', target: 'o', targetHandle: 'value' }],
  };
  const rows = [
    { nodeId: 't', status: 'success', outputJson: JSON.stringify({ '业务结果': outcome }) },
    { nodeId: 'o', status: 'success', outputJson: JSON.stringify({ value: outcome }) },
  ];
  assert.equal(summarizeFlowRun({ status: 'success', graphSnapshot: snapshot, nodes: rows })?.status, 'sent');

  const direct = {
    nodes: [{ id: 'o', type: 'flowOutput', config: { portId: 'flowOutput-frozen-id', schema: BUSINESS_OUTCOME_SCHEMA } }],
    edges: [],
  };
  assert.equal(
    summarizeFlowRun({ status: 'success', graphSnapshot: direct, nodes: [{ nodeId: 'o', status: 'success', outputJson: JSON.stringify({ value: outcome }) }] })?.status,
    'sent',
  );
});

test('failed run retains a verified draft through a routing script and branch', () => {
  const draft = { ...outcome, status: 'draft_saved' };
  const snapshot = {
    nodes: [...graph.nodes, { id: 'route', type: 'script' }, { id: 'choice', type: 'branch' }],
    edges: [
      { source: 'arbitrary-task', sourceHandle: 'outputs', target: 'route', targetHandle: 'receipt' },
      { source: 'route', sourceHandle: 'output', target: 'choice', targetHandle: 'input' },
      { source: 'choice', sourceHandle: 'otherwise', srcPath: '$.receipt.outcome', target: 'result', targetHandle: 'value' },
    ],
  };
  const forwarded = { receipt: { outcome: draft } };
  const summarize = (original: unknown, routed: unknown) => summarizeFlowRun({
    status: 'failed', graphSnapshot: snapshot, nodes: [
      row(original),
      { nodeId: 'route', status: 'success', outputJson: JSON.stringify({ output: routed }) },
      { nodeId: 'choice', status: 'success', outputJson: JSON.stringify({ otherwise: forwarded }) },
    ],
  });
  const confirmed = summarize(draft, forwarded);
  assert.equal(confirmed?.status, 'draft_saved');
  assert.equal(confirmed?.runId, 'run-1');
  assert.equal(summarize(outcome, forwarded)?.status, 'needs_verification');
  assert.equal(summarize(draft, {})?.status, 'needs_verification');
});
