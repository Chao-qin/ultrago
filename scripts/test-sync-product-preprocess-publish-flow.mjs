import test from "node:test";
import assert from "node:assert/strict";
import { tsImport } from '../packages/shared/node_modules/tsx/dist/esm/api/index.mjs';
import Ajv2020 from '../packages/shared/node_modules/ajv/dist/2020.js';
import { BUSINESS_OUTCOME_SCHEMA } from '../packages/shared/dist/flow-business-outcome.js';
import { getResumeBlockReason } from '../packages/shared/dist/flow-resume-protection.js';
import { syncProductPreprocessPublishGraph } from "./sync-product-preprocess-publish-flow.mjs";
import { PRODUCT_INPUT_SCHEMA } from "./sync-product-preprocess-flow.mjs";
import { REVIEW_RESULT_PORT, buildProductReviewGraph } from "./publish-review-flow-topology.mjs";

const books = {
  capture: { id: "book-capture", name: "1688-offer-snatch" },
  resolveCategory: { id: "book-resolve-category", name: "doudian-resolve-category" },
  publish: { id: "book-publish", name: "doudian-publish-canonical" },
  preview: { id: "book-preview", name: "doudian-publish-preview" },
  reviewFlow: { id: "review-flow" },
};

test('sync selects profile and routes through preview + review before publish', () => {
  const graph = syncProductPreprocessPublishGraph({ nodes: [], edges: [] }, books);
  const input = graph.nodes.find((node) => node.id === 'flow-input');
   assert.deepEqual(input.config.params.map((param) => param.name), ['offerUrl', 'profile', 'category', 'preprocessConfig', 'model', 'reviewMode']);
  assert.deepEqual(input.config.params[2].schema, { ...PRODUCT_INPUT_SCHEMA.properties.category, 'x-bcp-hidden': true });
  const branch = graph.nodes.find((node) => node.id === 'branch-ready');
  assert.deepEqual(branch.config, {
    cases: [{ id: 'draftable', label: '具备填表条件', left: '$.publication.canDraft', op: 'isTrue' }], otherwise: true,
  });
  const publish = graph.nodes.find((node) => node.id === 'book-publish');
  assert.deepEqual(publish.config, { bookId: books.publish.id, mode: 'auto', resumePolicy: 'verify-before-retry' });
  assert.equal(graph.nodes.some((node) => node.id === 'book-publish-draft'), false);
  assert.deepEqual(
    graph.edges.filter((edge) => edge.target === publish.id).map((edge) => [edge.targetHandle, edge.source, edge.srcPath]),
    [['product', 'branch-review-outcome', '$.canonical'], ['publication', 'branch-review-outcome', '$.publication'], ['mode', 'branch-review-outcome', '$.mode'], ['checkErrorPolicy', 'branch-review-outcome', '$.checkErrorPolicy']],
  );
  const preview = graph.nodes.find((node) => node.id === 'book-preview');
  assert.deepEqual(preview.config, { bookId: books.preview.id, mode: 'auto', constants: { mode: 'draft' }, resumePolicy: 'verify-before-retry' });
  const reviewSubflow = graph.nodes.find((node) => node.id === 'review-subflow');
  assert.equal(reviewSubflow.type, 'flow');
  assert.equal(reviewSubflow.config.flowId, books.reviewFlow.id);
  assert.equal(reviewSubflow.config.constants.title, '商品审阅确认');
  const lateReviewSubflow = graph.nodes.find((node) => node.id === 'late-review-subflow');
  assert.equal(lateReviewSubflow.type, 'flow');
  assert.equal(lateReviewSubflow.config.flowId, books.reviewFlow.id);
  assert.equal(lateReviewSubflow.config.constants.title, '抖店检查补填');
  assert.equal(lateReviewSubflow.config.constants.reviewMode, 'always');
  assert.ok(graph.edges.some((edge) => edge.source === 'review-subflow' && edge.sourceHandle === REVIEW_RESULT_PORT && edge.target === 'branch-review-outcome'));
  assert.ok(graph.edges.some((edge) => edge.source === 'late-review-subflow' && edge.sourceHandle === REVIEW_RESULT_PORT && edge.target === 'branch-late-review-outcome'));

  const reviewGraph = buildProductReviewGraph();
  const review = reviewGraph.nodes.find((node) => node.id === 'review-confirm');
  assert.equal(review.type, 'review');
  assert.deepEqual(review.config.documentSchemaRef, { name: 'canonical-product', version: 10 });
  assert.equal(review.config.validatorNodeId, 'script-revalidate');
  for (const path of ['/category', '/images', '/qualityReport', '/source', '/qualifications', '/preprocessConfig', '/brand', '/listing', '/shipping', '/afterSale', '/pricing', '/specs', '/schemaVersion']) {
    assert.ok(review.config.immutablePaths.includes(path), `immutablePaths 缺少 ${path}`);
  }
  const revalidate = reviewGraph.nodes.find((node) => node.id === 'script-revalidate');
  assert.deepEqual(revalidate.config.inputSchema.required, ['document', 'decision']);
  assert.deepEqual(revalidate.config.outputSchema.required, ['canonical', 'publication', 'mode', 'downgraded', 'validation']);
});

test('failed preview/publish attempts cannot be auto-resumed into duplicate side effects', () => {
  const graph = syncProductPreprocessPublishGraph({ nodes: [], edges: [] }, books);
  for (const nodeId of ['book-preview', 'book-publish', 'book-publish-after-platform-review']) {
    const reason = getResumeBlockReason(graph, [{ nodeId, nodeType: 'book', status: 'failed', startedAt: new Date().toISOString() }]);
    assert.match(reason ?? '', /禁止自动重试/, nodeId);
  }
  assert.equal(getResumeBlockReason(graph, [{ nodeId: 'book-capture', nodeType: 'book', status: 'failed', startedAt: new Date().toISOString() }]), null);
});

test("sync is idempotent", () => {
  const once = syncProductPreprocessPublishGraph({ nodes: [], edges: [] }, books);
  assert.deepEqual(syncProductPreprocessPublishGraph(once, books), once);
});

const engine = await tsImport('../packages/console/src/flows/flow-exec.ts', import.meta.url);
const { resolvePortsClient } = await tsImport('../packages/console/web/src/lib/flow-ports-client.ts', import.meta.url);

function categoryFromGraph(resolveOutput, params) {
  const graph = syncProductPreprocessPublishGraph({ nodes: [], edges: [] }, books);
  const outputs = new Map([
    ['flow-input', params],
    ['book-capture', { outputs: {} }],
    ['resolve-category', { outputs: resolveOutput }],
  ]);
  const statuses = new Map(graph.nodes.map((node) => [node.id, ['flow-input', 'book-capture', 'resolve-category'].includes(node.id) ? 'success' : 'pending']));
  for (let tick = 0; tick < 20; tick++) {
    for (const id of engine.skippedNodeIds(graph, statuses, engine.branchChoicesOf(graph, outputs))) statuses.set(id, 'skipped');
    const ready = engine.readyNodeIds(graph, statuses);
    if (ready.includes('script-preprocess')) {
      const node = graph.nodes.find((candidate) => candidate.id === 'script-preprocess');
      return { category: engine.resolveInputs(node, graph, outputs).category, statuses };
    }
    if (!ready.length) break;
    for (const id of ready) {
      const node = graph.nodes.find((candidate) => candidate.id === id);
      const input = engine.resolveInputs(node, graph, outputs);
      if (node.type === 'branch') outputs.set(id, { [engine.selectBranch(node.config, input.input)]: input.input });
      else if (node.type === 'transform') {
        outputs.set(id, Object.fromEntries(node.config.outputs.map((out) => [out.label ?? out.id, engine.evalExpr(out.expr, input.input ?? input)])));
      } else if (node.type === 'merge') outputs.set(id, { output: engine.mergeValue(node.config, input) });
      else {
        statuses.set(id, 'pending');
        continue;
      }
      statuses.set(id, 'success');
    }
  }
  throw new Error('category graph did not reach script-preprocess');
}

test('resolved branch wins even when flow-input category is omitted', () => {
  const resolved = { kind: 'fixed', leafId: 1000001522 };
  const result = categoryFromGraph({ ok: true, category: resolved }, { offerUrl: 'https://example.test/offer' });
  assert.deepEqual(result.category, resolved);
  assert.equal(result.statuses.get('transform-resolved-category'), 'success');
  assert.equal(result.statuses.has('transform-fallback-category'), false);
});

test('fallback branch uses flow-input category and tolerates omission', () => {
  const fallback = { kind: 'fixed', leafId: 1000001525 };
  const withCategory = categoryFromGraph({ ok: false }, { offerUrl: 'https://example.test/offer', category: fallback });
  assert.deepEqual(withCategory.category, fallback);
  assert.equal(withCategory.statuses.get('transform-resolved-category'), 'skipped');

  const withoutCategory = categoryFromGraph({ ok: false }, { offerUrl: 'https://example.test/offer' });
  assert.equal(withoutCategory.category, undefined);
  assert.equal(withoutCategory.statuses.get('merge-category'), 'success');
});
const validateOutcome = new Ajv2020({ strict: false }).compile(BUSINESS_OUTCOME_SCHEMA);

function executeAfterPreprocessing(preprocess, bookReceipt, {
  decision = 'publish',
  editedDocument,
  reviewMode = 'always',
  issues = [],
  lateDecision = 'publish',
  lateEditedDocument,
  lateReceipt,
} = {}) {
  const graph = syncProductPreprocessPublishGraph({ nodes: [], edges: [] }, books);
  const outputs = new Map([
    ['flow-input', { reviewMode }],
    ['script-preprocess', { output: preprocess }],
  ]);
  const settledUpstream = ['flow-input', 'book-capture', 'resolve-category', 'branch-category', 'transform-resolved-category', 'merge-category', 'script-preprocess'];
  const statuses = new Map(graph.nodes.map((node) => [node.id, settledUpstream.includes(node.id) ? 'success' : 'pending']));
  const calledBooks = [];
  const previewReceipt = { ok: true, requestedMode: 'draft', mode: 'draft', checkErrors: [], missingRequired: [], formSnapshot: { url: 'https://fxg.jinritemai.com/ffa/g/create', title: '商品', fields: [], capturedAt: '2026-01-01T00:00:00.000Z' } };
  const reviewDocument = editedDocument ?? preprocess.canonical;
  const reviewRuns = [];

  const runReviewSubflow = (inputs, isLate) => {
    const childGraph = buildProductReviewGraph();
    const childOutputs = new Map([['flow-input', inputs]]);
    const childStatuses = new Map(childGraph.nodes.map((node) => [node.id, node.id === 'flow-input' ? 'success' : 'pending']));
    for (let tick = 0; tick < childGraph.nodes.length + 4; tick += 1) {
      for (const id of engine.skippedNodeIds(childGraph, childStatuses, engine.branchChoicesOf(childGraph, childOutputs))) childStatuses.set(id, 'skipped');
      const ready = engine.readyNodeIds(childGraph, childStatuses);
      if (!ready.length) break;
      for (const id of ready) {
        const node = childGraph.nodes.find((candidate) => candidate.id === id);
        const nodeInput = engine.resolveInputs(node, childGraph, childOutputs);
        if (node.type === 'branch') childOutputs.set(id, { [engine.selectBranch(node.config, nodeInput.input)]: nodeInput.input });
        else if (node.type === 'review') {
          const document = isLate ? lateEditedDocument ?? nodeInput.input.document : reviewDocument;
          const result = { decision: isLate ? lateDecision : decision, document, edits: [], note: '' };
          childOutputs.set(id, { result, ...result });
        } else if (node.type === 'script') {
          if (id === 'script-build-review') {
            childOutputs.set(id, { output: { title: nodeInput.title || '商品审阅确认', description: nodeInput.description, document: nodeInput.canonical, issues: isLate ? nodeInput.preview?.checkErrors ?? [] : issues, allowedActions: ['publish', 'draft', 'cancel'] } });
          } else if (id === 'script-review-gate') {
            const envelope = nodeInput.envelope;
            const mode = nodeInput.reviewMode || 'always';
            const pause = mode === 'always' || (mode === 'onIssues' && envelope.issues.length > 0);
            childOutputs.set(id, { output: { ...envelope, reviewMode: mode, pause, decision: nodeInput.publication?.canPublish === true ? 'publish' : 'draft' } });
          } else if (id === 'script-revalidate') {
            const canPublish = preprocess.publication.canPublish === true;
            const chosen = nodeInput.decision;
            const mode = chosen === 'publish' && canPublish ? 'publish' : 'draft';
            childOutputs.set(id, { output: { canonical: nodeInput.document, publication: preprocess.publication, mode, checkErrorPolicy: nodeInput.reviewMode === 'off' ? 'draft' : 'review', downgraded: chosen === 'publish' && !canPublish, validation: {} } });
          } else if (id === 'script-cancel-outcome') {
            childOutputs.set(id, { output: { status: 'cancelled', label: '已取消', level: 'info', reason: '人工审阅取消发布', missingRequired: [] } });
          } else assert.fail(`unexpected child script node: ${id}`);
        } else if (node.type === 'merge') childOutputs.set(id, { output: engine.mergeValue(node.config, nodeInput) });
        else if (node.type === 'flowOutput') childOutputs.set(id, { value: nodeInput.value });
        else assert.fail(`unexpected child runnable node: ${node.type}`);
        childStatuses.set(id, 'success');
      }
    }
    reviewRuns.push({ isLate, title: inputs.title ?? null, reviewStatus: childStatuses.get('review-confirm'), outputs: childOutputs });
    return childOutputs.get('flow-output')?.value;
  };

  for (let tick = 0; tick < graph.nodes.length + 4; tick += 1) {
    for (const id of engine.skippedNodeIds(graph, statuses, engine.branchChoicesOf(graph, outputs))) statuses.set(id, 'skipped');
    const ready = engine.readyNodeIds(graph, statuses);
    if (!ready.length) break;
    for (const id of ready) {
      const node = graph.nodes.find((candidate) => candidate.id === id);
      const input = engine.resolveInputs(node, graph, outputs);
      if (node.type === 'branch') outputs.set(id, { [engine.selectBranch(node.config, input.input)]: input.input });
      else if (node.type === 'book') {
        calledBooks.push({ id, input });
        if (id === 'book-preview') outputs.set(id, { outputs: previewReceipt, status: 'success' });
        else outputs.set(id, { outputs: id === 'book-publish' ? bookReceipt : lateReceipt, status: 'success' });
      } else if (node.type === 'flow') {
        const isLate = node.id === 'late-review-subflow';
        const result = runReviewSubflow(input, isLate);
        outputs.set(id, { [REVIEW_RESULT_PORT]: result });
      } else if (node.type === 'script') {
        if (id === 'script-review-policy') {
          const mode = input.reviewMode || 'always';
          outputs.set(id, { output: { reviewMode: mode, document: preprocess.canonical, publication: preprocess.publication, outcome: preprocess.outcome, decision: preprocess.publication.canPublish === true ? 'publish' : 'draft' } });
        } else if (id === 'script-route-platform-result') {
          outputs.set(id, { output: { ...input, needsReview: input.receipt.needsReview === true } });
        } else assert.fail(`unexpected script node: ${id}`);
      } else if (node.type === 'merge') outputs.set(id, { output: engine.mergeValue(node.config, input) });
      else if (node.type === 'flowOutput') outputs.set(id, { value: input.value });
      else assert.fail(`unexpected runnable node: ${node.type}`);
      statuses.set(id, 'success');
    }
  }
  return { graph, outputs, statuses, calledBooks, reviewRuns };
}

for (const [name, publication, options, expectedBooks, expectedStatus] of [
  ['cannot fill form', { canPublish: false, canDraft: false, missingRequired: ['营业资质'] }, {}, [], 'needs_input'],
  ['blocked', { canPublish: false, canDraft: false, missingRequired: [] }, {}, [], 'blocked'],
  ['publish receipt', { canPublish: true, canDraft: true, missingRequired: [] }, { decision: 'publish' }, ['book-preview', 'book-publish'], 'published'],
  ['draft receipt', { canPublish: false, canDraft: true, missingRequired: ['营业资质'] }, { decision: 'draft' }, ['book-preview', 'book-publish'], 'draft_saved'],
  ['uncertain receipt', { canPublish: true, canDraft: true, missingRequired: [] }, { decision: 'publish' }, ['book-preview', 'book-publish'], 'needs_verification'],
  ['review cancelled', { canPublish: true, canDraft: true, missingRequired: [] }, { decision: 'cancel' }, ['book-preview'], 'cancelled'],
]) test(`real graph reaches business exit: ${name}`, () => {
  const outcome = { status: expectedStatus, reason: name, missingRequired: publication.missingRequired };
  const preprocess = { canonical: { title: '商品' }, publication, outcome };
  const result = executeAfterPreprocessing(preprocess, { outcome }, options);
  assert.deepEqual(result.calledBooks.map((call) => call.id), expectedBooks);
  if (expectedBooks.includes('book-publish')) {
    const publishCall = result.calledBooks.find((call) => call.id === 'book-publish');
    const expectedMode = options.decision === 'publish' && publication.canPublish === true ? 'publish' : 'draft';
    assert.deepEqual(publishCall.input, { product: { title: '商品' }, publication, mode: expectedMode, checkErrorPolicy: 'review' });
  }
  assert.equal(result.statuses.get('flow-business-outcome'), 'success');
  assert.equal(validateOutcome(result.outputs.get('flow-business-outcome')?.value), true, JSON.stringify(validateOutcome.errors));
  if (options.decision === 'cancel') {
    assert.equal(result.outputs.get('flow-business-outcome')?.value.status, 'cancelled');
  } else if (expectedStatus === 'needs_input' || expectedStatus === 'blocked') {
    assert.deepEqual(result.outputs.get('flow-business-outcome')?.value, outcome);
  }
  assert.equal(result.graph.nodes.some((node) => node.id === 'flow-output'), false);
});

test('edited canonical from review flows into publish book after revalidate', () => {
  const publication = { canPublish: true, canDraft: true, missingRequired: [] };
  const preprocess = { canonical: { title: { text: '原标题' } }, publication, outcome: { status: 'ready', reason: 'ok', missingRequired: [] } };
  const edited = { title: { text: '人工修改后的标题' } };
  const result = executeAfterPreprocessing(preprocess, { outcome: { status: 'published', reason: 'ok', missingRequired: [] } }, { decision: 'publish', editedDocument: edited });
  const publishCall = result.calledBooks.find((call) => call.id === 'book-publish');
  assert.deepEqual(publishCall.input.product, edited);
  assert.equal(publishCall.input.mode, 'publish');
});

test('review publish decision is downgraded to draft when publication is not publishable', () => {
  const publication = { canPublish: false, canDraft: true, missingRequired: ['缺少必填属性'] };
  const preprocess = { canonical: { title: { text: '商品' } }, publication, outcome: { status: 'needs_input', reason: '缺项', missingRequired: ['缺少必填属性'] } };
  const result = executeAfterPreprocessing(preprocess, { outcome: { status: 'draft_saved', reason: 'ok', missingRequired: [] } }, { decision: 'publish' });
  const publishCall = result.calledBooks.find((call) => call.id === 'book-publish');
  assert.equal(publishCall.input.mode, 'draft');
  const revalidate = result.reviewRuns[0].outputs.get('script-revalidate');
  assert.equal(revalidate.output.mode, 'draft');
  assert.equal(revalidate.output.downgraded, true);
});

test('reviewMode off skips preview and review and uses publication auto decision', () => {
  for (const canPublish of [true, false]) {
    const publication = { canPublish, canDraft: true, missingRequired: canPublish ? [] : ['缺少必填属性'] };
    const preprocess = { canonical: { title: { text: '商品' } }, publication, outcome: { status: 'ready', reason: 'ok', missingRequired: publication.missingRequired } };
    const result = executeAfterPreprocessing(preprocess, { outcome: { status: canPublish ? 'published' : 'draft_saved', reason: 'ok', missingRequired: [] } }, { reviewMode: 'off', decision: 'publish' });
    assert.deepEqual(result.calledBooks.map((call) => call.id), ['book-publish']);
    assert.equal(result.calledBooks[0].input.mode, canPublish ? 'publish' : 'draft');
    assert.equal(result.reviewRuns[0].reviewStatus, 'skipped');
  }
});

test('reviewMode onIssues only pauses when issues exist', () => {
  const publication = { canPublish: true, canDraft: true, missingRequired: [] };
  const preprocess = { canonical: { title: { text: '商品' } }, publication, outcome: { status: 'ready', reason: 'ok', missingRequired: [] } };
  const clean = executeAfterPreprocessing(preprocess, { outcome: { status: 'published', reason: 'ok', missingRequired: [] } }, { reviewMode: 'onIssues', issues: [], decision: 'cancel' });
  assert.deepEqual(clean.calledBooks.map((call) => call.id), ['book-preview', 'book-publish']);
  assert.equal(clean.reviewRuns[0].reviewStatus, 'skipped');
  assert.equal(clean.outputs.get('flow-business-outcome')?.value.status, 'published');

  const flagged = executeAfterPreprocessing(preprocess, { outcome: { status: 'published', reason: 'ok', missingRequired: [] } }, { reviewMode: 'onIssues', issues: [{ severity: 'warning', message: '需确认' }], decision: 'cancel' });
  assert.equal(flagged.reviewRuns[0].reviewStatus, 'success');
  assert.deepEqual(flagged.calledBooks.map((call) => call.id), ['book-preview']);
  assert.equal(flagged.outputs.get('flow-business-outcome')?.value.status, 'cancelled');
});

test('reviewMode always pauses even without issues', () => {
  const publication = { canPublish: true, canDraft: true, missingRequired: [] };
  const preprocess = { canonical: { title: { text: '商品' } }, publication, outcome: { status: 'ready', reason: 'ok', missingRequired: [] } };
  const result = executeAfterPreprocessing(preprocess, { outcome: { status: 'published', reason: 'ok', missingRequired: [] } }, { reviewMode: 'always', issues: [], decision: 'draft' });
  assert.equal(result.reviewRuns[0].reviewStatus, 'success');
  assert.equal(result.outputs.get('book-publish').outputs.outcome.status, 'published');
});

test('a late platform issue goes through the second canvas review and publishes with the edited document', () => {
  const publication = { canPublish: true, canDraft: true, missingRequired: [] };
  const preprocess = { canonical: { title: { text: '商品' } }, publication, outcome: { status: 'ready', reason: 'ok', missingRequired: [] } };
  const lateIssue = { needsReview: true, checkErrors: ['玩具类型必填'], outcome: { status: 'needs_input', reason: '缺项', missingRequired: ['玩具类型必填'] } };
  const edited = { title: { text: '补填后的商品' } };
  const published = { status: 'published', reason: 'ok', missingRequired: [] };
  const result = executeAfterPreprocessing(preprocess, lateIssue, { reviewMode: 'onIssues', lateEditedDocument: edited, lateReceipt: { outcome: published } });
  assert.deepEqual(result.reviewRuns.map((run) => [run.title, run.reviewStatus]), [['商品审阅确认', 'skipped'], ['抖店检查补填', 'success']]);
  assert.equal(result.statuses.get('late-review-subflow'), 'success');
  assert.deepEqual(result.calledBooks.map((book) => book.id), ['book-preview', 'book-publish', 'book-publish-after-platform-review']);
  assert.deepEqual(result.calledBooks.at(-1).input, { product: edited, publication, mode: 'publish', checkErrorPolicy: 'review' });
  assert.deepEqual(result.outputs.get('flow-business-outcome').value, published);

  const cancelled = executeAfterPreprocessing(preprocess, lateIssue, { reviewMode: 'onIssues', lateDecision: 'cancel' });
  assert.deepEqual(cancelled.calledBooks.map((book) => book.id), ['book-preview', 'book-publish']);
  assert.equal(cancelled.outputs.get('flow-business-outcome').value.status, 'cancelled');

  const incomplete = executeAfterPreprocessing(preprocess, lateIssue, { reviewMode: 'onIssues', lateReceipt: lateIssue });
  assert.deepEqual(incomplete.outputs.get('flow-business-outcome').value, lateIssue.outcome);
});

test('business exit wires use real resolved ports and shared outcome schema', () => {
  const graph = syncProductPreprocessPublishGraph({ nodes: [], edges: [] }, books);
  const ports = resolvePortsClient(graph, Object.values(books), []);
  const edges = graph.edges.filter((edge) => edge.target === 'merge-business-outcome' || edge.target === 'flow-business-outcome' || edge.source === 'merge-business-outcome');
  assert.equal(edges.length, 6);
  for (const edge of edges) {
    assert.ok(ports.get(edge.source).some((port) => port.id === edge.sourceHandle && port.direction === 'out'), edge.id);
    assert.ok(ports.get(edge.target).some((port) => port.id === edge.targetHandle && port.direction === 'in'), edge.id);
  }
  const output = graph.nodes.find((node) => node.id === 'flow-business-outcome');
  assert.equal(output.label, '业务结果');
  assert.equal(output.config.schema.required.includes('missingRequired'), true);
});
