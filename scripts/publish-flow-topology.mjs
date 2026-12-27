/**
 * Current node contracts and wiring for the product preprocess/publish flow.
 *
 * Topology only describes what the managed graph should look like today.
 * Legacy graph cleanup lives in publish-flow-migration.mjs; schema definitions
 * live in publish-flow-schemas.mjs. The shared review/refine chain now lives in
 * the reusable「商品审阅补填」subflow (publish-review-flow-topology.mjs); the
 * parent flow embeds it twice via `flow` nodes.
 */
import { PRODUCT_INPUT_SCHEMA, PRODUCT_PREPROCESS_OUTPUT_SCHEMA, PREPROCESS_CONFIG_SCHEMA } from './sync-product-preprocess-flow.mjs';
import { BUSINESS_OUTCOME_SCHEMA } from '../packages/shared/dist/flow-business-outcome.js';
import {
  FIRST_REVIEW_DESCRIPTION,
  FIRST_REVIEW_TITLE,
  LATE_REVIEW_DESCRIPTION,
  LATE_REVIEW_TITLE,
  REVIEW_RESULT_PORT,
} from './publish-review-flow-topology.mjs';
import {
  REVIEW_POLICY_INPUT_SCHEMA,
  REVIEW_POLICY_OUTPUT_SCHEMA,
  REVIEW_REVALIDATE_OUTPUT_SCHEMA,
} from './publish-flow-schemas.mjs';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function ensureNode(graph, id, type, position) {
  const existing = graph.nodes.find((node) => node.id === id);
  if (existing) return existing;
  const created = { id, type, position, config: {} };
  graph.nodes.push(created);
  return created;
}

export function applyTopology(graph, { capture, publish, preview, resolveCategory, reviewFlow }) {
  if (!reviewFlow?.id) throw new Error('找不到审阅补填子流程');
  const input = ensureNode(graph, 'flow-input', 'flowInput', { x: 0, y: 0 });
  const captureNode = ensureNode(graph, 'book-capture', 'book', { x: 0, y: 0 });
  const resolveNode = ensureNode(graph, 'resolve-category', 'book', { x: 0, y: 0 });
  const categoryBranch = ensureNode(graph, 'branch-category', 'branch', { x: 0, y: 0 });
  const resolvedTransform = ensureNode(graph, 'transform-resolved-category', 'transform', { x: 0, y: 0 });
  const mergeCategory = ensureNode(graph, 'merge-category', 'merge', { x: 0, y: 0 });
  const preprocess = ensureNode(graph, 'script-preprocess', 'script', { x: 0, y: 0 });
  const reviewPolicy = ensureNode(graph, 'script-review-policy', 'script', { x: 0, y: 0 });
  const branch = ensureNode(graph, 'branch-ready', 'branch', { x: 0, y: 0 });
  const reviewModeBranch = ensureNode(graph, 'branch-review-mode', 'branch', { x: 0, y: 0 });
  const previewNode = ensureNode(graph, 'book-preview', 'book', { x: 0, y: 0 });
  const reviewSubflow = ensureNode(graph, 'review-subflow', 'flow', { x: 0, y: 0 });
  const reviewOutcomeBranch = ensureNode(graph, 'branch-review-outcome', 'branch', { x: 0, y: 0 });
  const publishNode = ensureNode(graph, 'book-publish', 'book', { x: 0, y: 0 });
  const packageResult = ensureNode(graph, 'script-route-platform-result', 'script', { x: 0, y: 0 });
  const lateCheckBranch = ensureNode(graph, 'branch-platform-check', 'branch', { x: 0, y: 0 });
  const lateReviewSubflow = ensureNode(graph, 'late-review-subflow', 'flow', { x: 0, y: 0 });
  const lateOutcomeBranch = ensureNode(graph, 'branch-late-review-outcome', 'branch', { x: 0, y: 0 });
  const latePublish = ensureNode(graph, 'book-publish-after-platform-review', 'book', { x: 0, y: 0 });
  const merge = ensureNode(graph, 'merge-business-outcome', 'merge', { x: 0, y: 0 });
  const output = ensureNode(graph, 'flow-business-outcome', 'flowOutput', { x: 0, y: 0 });

  input.label = '商品预处理与发布入参';
  input.config = {
    params: [
      { name: 'offerUrl', portId: 'p-offer-url', required: true, description: '1688 商品详情页 URL', schema: { type: 'string', minLength: 1 } },
      { name: 'profile', portId: 'p-profile', required: true, schemaRef: { name: 'shop-profile' } },
      // 分类实际不由人工填写（自动解析/类目解析 book 兜底），只在画布保留端口与连线。
      { name: 'category', portId: 'p-category', required: false, schema: { ...clone(PRODUCT_INPUT_SCHEMA.properties.category), 'x-bcp-hidden': true } },
      { name: 'preprocessConfig', portId: 'p-preprocess-config', required: false, description: '商品预处理策略配置：从 product-preprocess-config SchemaRecord 选择；省略时使用默认策略。', schemaRef: { name: 'product-preprocess-config', version: 3 } },
      { name: 'model', portId: 'p-model', required: false, description: '可选：本次运行使用的网关模型 id（网关 /v1/models 里的，例如 gpt-5.6-terra）。留空则由脚本按网关模型表自动选择。', schema: { type: 'string', 'x-bcp-options-source': 'llm-models' } },
      { name: 'reviewMode', portId: 'p-review-mode', required: false, default: 'always', description: '审阅策略：always 每次预检并暂停（默认）；onIssues 预检但仅有 issues 时暂停，无 issues 自动继续；off 跳过预检和审阅，按 publication.canPublish 自动决定发布或草稿。', schema: { type: 'string', enum: ['always', 'onIssues', 'off'], default: 'always' } },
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
  reviewPolicy.label = '解析审阅策略与自动落点';
  reviewPolicy.config = {
    command: ['python3', '.claude/skills/product-preprocess/scripts/review_pipeline.py', 'prepare'],
    timeoutMs: 60_000,
    inputSchema: clone(REVIEW_POLICY_INPUT_SCHEMA),
    outputSchema: clone(REVIEW_POLICY_OUTPUT_SCHEMA),
  };
  reviewModeBranch.label = '审阅策略是否跳过预检';
  reviewModeBranch.config = {
    cases: [{ id: 'off', label: '跳过预检', left: '$.reviewMode', op: 'eq', right: 'off' }],
    otherwise: true,
  };
  previewNode.label = '抖店填表预检（不保存）';
  // Preview never submits: explicit draft avoids any publish-eligibility mode calculation in preview.
  previewNode.config = { bookId: preview.id, mode: 'auto', constants: { mode: 'draft' }, resumePolicy: 'verify-before-retry' };
  reviewSubflow.label = '审阅补填';
  reviewSubflow.config = {
    flowId: reviewFlow.id,
    constants: { title: FIRST_REVIEW_TITLE, description: FIRST_REVIEW_DESCRIPTION },
  };
  reviewOutcomeBranch.label = '审阅决定是否取消';
  reviewOutcomeBranch.config = {
    cases: [{ id: 'cancel', label: '取消发布', left: '$.status', op: 'eq', right: 'cancelled' }],
    otherwise: true,
  };
  publishNode.label = '抖店发布或存草稿';
  publishNode.config = { bookId: publish.id, mode: 'auto', resumePolicy: 'verify-before-retry' };
  packageResult.label = '关联填写检查结果与本次商品';
  packageResult.config = {
    language: 'ts',
    source: 'return { ...params, needsReview: params.receipt.needsReview === true };',
    inputSchema: {
      type: 'object', required: ['canonical', 'publication', 'receipt'],
      properties: {
        canonical: clone(REVIEW_REVALIDATE_OUTPUT_SCHEMA.properties.canonical),
        publication: clone(REVIEW_REVALIDATE_OUTPUT_SCHEMA.properties.publication),
        receipt: { type: 'object', properties: { needsReview: { type: 'boolean' }, outcome: clone(BUSINESS_OUTCOME_SCHEMA) } },
      },
    },
    outputSchema: { type: 'object' },
  };
  lateCheckBranch.label = '提交前检查是否要求补填';
  lateCheckBranch.config = {
    cases: [{ id: 'review', label: '返回人工补填', left: '$.needsReview', op: 'isTrue' }],
    otherwise: true,
  };
  lateReviewSubflow.label = '抖店检查补填';
  lateReviewSubflow.config = {
    flowId: reviewFlow.id,
    constants: { title: LATE_REVIEW_TITLE, description: LATE_REVIEW_DESCRIPTION, reviewMode: 'always' },
  };
  lateOutcomeBranch.label = '补填后是否取消';
  lateOutcomeBranch.config = {
    cases: [{ id: 'cancel', label: '取消本次发布', left: '$.status', op: 'eq', right: 'cancelled' }],
    otherwise: true,
  };
  latePublish.label = '提交补填后的商品';
  latePublish.config = { ...publishNode.config, constants: { checkErrorPolicy: 'review' } };
  merge.label = '业务结果';
  merge.config = { inputs: [{ id: 'completed' }, { id: 'stopped' }, { id: 'cancelled' }, { id: 'afterPlatformReview' }, { id: 'platformCancelled' }] };
  output.label = '业务结果';
  output.config = { portId: 'value', schema: clone(BUSINESS_OUTCOME_SCHEMA) };

  const managedTargets = new Set([
    captureNode.id, resolveNode.id, categoryBranch.id, resolvedTransform.id, mergeCategory.id,
    preprocess.id, branch.id, reviewPolicy.id, reviewModeBranch.id, previewNode.id, reviewSubflow.id,
    reviewOutcomeBranch.id, publishNode.id, packageResult.id, lateCheckBranch.id, lateReviewSubflow.id,
    lateOutcomeBranch.id, latePublish.id, merge.id, output.id,
  ]);
  return {
    nodes: {
      input, captureNode, resolveNode, categoryBranch, resolvedTransform, mergeCategory,
      preprocess, branch, reviewPolicy, reviewModeBranch, previewNode, reviewSubflow,
      reviewOutcomeBranch, publishNode, packageResult, lateCheckBranch, lateReviewSubflow,
      lateOutcomeBranch, latePublish, merge, output,
    },
    managedTargets,
  };
}

export function appendTopologyEdges(graph, nodes) {
  const {
    input, captureNode, resolveNode, categoryBranch, resolvedTransform, mergeCategory,
    preprocess, branch, reviewPolicy, reviewModeBranch, previewNode, reviewSubflow,
    reviewOutcomeBranch, publishNode, packageResult, lateCheckBranch, lateReviewSubflow,
    lateOutcomeBranch, latePublish, merge, output,
  } = nodes;
  const wire = (id, source, sourceHandle, target, targetHandle, srcPath) => ({
    id, source: source.id, sourceHandle, target: target.id, targetHandle, kind: 'data', ...(srcPath ? { srcPath } : {}),
  });
  graph.edges.push(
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
    wire('edge-review-mode-param', input, 'p-review-mode', reviewPolicy, 'reviewMode'),
    wire('edge-policy-canonical', preprocess, 'output', reviewPolicy, 'canonical', '$.canonical'),
    wire('edge-policy-publication', preprocess, 'output', reviewPolicy, 'publication', '$.publication'),
    wire('edge-policy-outcome', preprocess, 'output', reviewPolicy, 'outcome', '$.outcome'),
    wire('edge-policy-to-branch', reviewPolicy, 'output', branch, 'input'),
    wire('edge-branch-draftable-mode', branch, 'draftable', reviewModeBranch, 'input'),
    wire('edge-mode-preview-product', reviewModeBranch, 'otherwise', previewNode, 'product', '$.document'),
    wire('edge-mode-preview-publication', reviewModeBranch, 'otherwise', previewNode, 'publication', '$.publication'),
    wire('edge-review-subflow-canonical', branch, 'draftable', reviewSubflow, 'canonical', '$.document'),
    wire('edge-review-subflow-publication', branch, 'draftable', reviewSubflow, 'publication', '$.publication'),
    wire('edge-review-subflow-mode', branch, 'draftable', reviewSubflow, 'reviewMode', '$.reviewMode'),
    wire('edge-review-subflow-preview', previewNode, 'outputs', reviewSubflow, 'preview'),
    wire('edge-review-subflow-outcome', reviewSubflow, REVIEW_RESULT_PORT, reviewOutcomeBranch, 'input'),
    wire('edge-review-outcome-cancel', reviewOutcomeBranch, 'cancel', merge, 'cancelled'),
    wire('edge-review-outcome-product', reviewOutcomeBranch, 'otherwise', publishNode, 'product', '$.canonical'),
    wire('edge-review-outcome-publication', reviewOutcomeBranch, 'otherwise', publishNode, 'publication', '$.publication'),
    wire('edge-review-outcome-mode', reviewOutcomeBranch, 'otherwise', publishNode, 'mode', '$.mode'),
    wire('edge-review-outcome-check-policy', reviewOutcomeBranch, 'otherwise', publishNode, 'checkErrorPolicy', '$.checkErrorPolicy'),
    wire('edge-review-outcome-result-product', reviewOutcomeBranch, 'otherwise', packageResult, 'canonical', '$.canonical'),
    wire('edge-review-outcome-result-publication', reviewOutcomeBranch, 'otherwise', packageResult, 'publication', '$.publication'),
    wire('edge-publish-platform-result', publishNode, 'outputs', packageResult, 'receipt'),
    wire('edge-platform-check-branch', packageResult, 'output', lateCheckBranch, 'input'),
    wire('edge-completed', lateCheckBranch, 'otherwise', merge, 'completed', '$.receipt.outcome'),
    wire('edge-late-review-canonical', lateCheckBranch, 'review', lateReviewSubflow, 'canonical', '$.canonical'),
    wire('edge-late-review-publication', lateCheckBranch, 'review', lateReviewSubflow, 'publication', '$.publication'),
    wire('edge-late-review-preview', lateCheckBranch, 'review', lateReviewSubflow, 'preview', '$.receipt'),
    wire('edge-late-review-outcome', lateReviewSubflow, REVIEW_RESULT_PORT, lateOutcomeBranch, 'input'),
    wire('edge-late-outcome-cancel', lateOutcomeBranch, 'cancel', merge, 'platformCancelled'),
    wire('edge-late-outcome-product', lateOutcomeBranch, 'otherwise', latePublish, 'product', '$.canonical'),
    wire('edge-late-outcome-publication', lateOutcomeBranch, 'otherwise', latePublish, 'publication', '$.publication'),
    wire('edge-late-outcome-mode', lateOutcomeBranch, 'otherwise', latePublish, 'mode', '$.mode'),
    wire('edge-late-completed', latePublish, 'outputs', merge, 'afterPlatformReview', '$.outcome'),
    wire('edge-stopped', branch, 'otherwise', merge, 'stopped', '$.outcome'),
    wire('edge-business-outcome', merge, 'output', output, 'value'),
  );
}
