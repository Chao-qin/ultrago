/**
 * Current node contracts and wiring for the product preprocess/publish flow.
 *
 * Topology only describes what the managed graph should look like today.
 * Legacy graph cleanup lives in publish-flow-migration.mjs; schema definitions
 * live in publish-flow-schemas.mjs.
 */
import { PRODUCT_INPUT_SCHEMA, PRODUCT_PREPROCESS_OUTPUT_SCHEMA, PREPROCESS_CONFIG_SCHEMA } from './sync-product-preprocess-flow.mjs';
import { BUSINESS_OUTCOME_SCHEMA } from '../packages/shared/dist/flow-business-outcome.js';
import {
  REVIEW_BUILD_INPUT_SCHEMA,
  REVIEW_CANCEL_INPUT_SCHEMA,
  REVIEW_DOCUMENT_SCHEMA,
  REVIEW_GATE_INPUT_SCHEMA,
  REVIEW_GATE_OUTPUT_SCHEMA,
  REVIEW_POLICY_INPUT_SCHEMA,
  REVIEW_POLICY_OUTPUT_SCHEMA,
  REVIEW_REVALIDATE_INPUT_SCHEMA,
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

export function applyTopology(graph, { capture, publish, preview, resolveCategory }) {
  const input = ensureNode(graph, 'flow-input', 'flowInput', { x: 0, y: 0 });
  const captureNode = ensureNode(graph, 'book-capture', 'book', { x: 300, y: 0 });
  const resolveNode = ensureNode(graph, 'resolve-category', 'book', { x: 600, y: 0 });
  const categoryBranch = ensureNode(graph, 'branch-category', 'branch', { x: 900, y: 0 });
  const resolvedTransform = ensureNode(graph, 'transform-resolved-category', 'transform', { x: 1200, y: -150 });
  const mergeCategory = ensureNode(graph, 'merge-category', 'merge', { x: 1350, y: 0 });
  const preprocess = ensureNode(graph, 'script-preprocess', 'script', { x: 1600, y: 0 });
  const branch = ensureNode(graph, 'branch-ready', 'branch', { x: 1900, y: 0 });
  const reviewPolicy = ensureNode(graph, 'script-review-policy', 'script', { x: 1750, y: -150 });
  const reviewModeBranch = ensureNode(graph, 'branch-review-mode', 'branch', { x: 2100, y: 100 });
  const previewNode = ensureNode(graph, 'book-preview', 'book', { x: 2200, y: -200 });
  const buildReview = ensureNode(graph, 'script-build-review', 'script', { x: 2500, y: -200 });
  const reviewGate = ensureNode(graph, 'script-review-gate', 'script', { x: 2800, y: -350 });
  const reviewPauseBranch = ensureNode(graph, 'branch-review-pause', 'branch', { x: 2950, y: -350 });
  const mergeAutoDecision = ensureNode(graph, 'merge-auto-decision', 'merge', { x: 3400, y: 250 });
  const mergeReviewDecision = ensureNode(graph, 'merge-review-decision', 'merge', { x: 3600, y: 100 });
  const reviewNode = ensureNode(graph, 'review-confirm', 'review', { x: 2800, y: -200 });
  const decisionBranch = ensureNode(graph, 'branch-review-decision', 'branch', { x: 3100, y: -200 });
  const cancelOutcome = ensureNode(graph, 'script-cancel-outcome', 'script', { x: 3400, y: 120 });
  const revalidate = ensureNode(graph, 'script-revalidate', 'script', { x: 3400, y: -200 });
  const publishNode = ensureNode(graph, 'book-publish', 'book', { x: 3700, y: -100 });
  const packageResult = ensureNode(graph, 'script-route-platform-result', 'script', { x: 4000, y: -100 });
  const lateCheckBranch = ensureNode(graph, 'branch-platform-check', 'branch', { x: 4250, y: -100 });
  const lateBuild = ensureNode(graph, 'script-build-platform-review', 'script', { x: 4400, y: -420 });
  const lateReview = ensureNode(graph, 'review-platform-check', 'review', { x: 4600, y: -300 });
  const lateDecision = ensureNode(graph, 'branch-platform-decision', 'branch', { x: 4900, y: -300 });
  const lateCancel = ensureNode(graph, 'script-cancel-platform-review', 'script', { x: 5200, y: 80 });
  const lateRevalidate = ensureNode(graph, 'script-revalidate-platform-review', 'script', { x: 5200, y: -300 });
  const latePublish = ensureNode(graph, 'book-publish-after-platform-review', 'book', { x: 5500, y: -300 });
  const merge = ensureNode(graph, 'merge-business-outcome', 'merge', { x: 5800, y: 0 });
  const output = ensureNode(graph, 'flow-business-outcome', 'flowOutput', { x: 6100, y: 0 });

  input.label = '商品预处理与发布入参';
  input.config = {
    params: [
      { name: 'offerUrl', portId: 'p-offer-url', required: true, description: '1688 商品详情页 URL', schema: { type: 'string', minLength: 1 } },
      { name: 'profile', portId: 'p-profile', required: true, schemaRef: { name: 'shop-profile' } },
      // 分类实际不由人工填写（自动解析/类目解析 book 兜底），只在画布保留端口与连线。
      { name: 'category', portId: 'p-category', required: false, schema: { ...clone(PRODUCT_INPUT_SCHEMA.properties.category), 'x-bcp-hidden': true } },
      { name: 'preprocessConfig', portId: 'p-preprocess-config', required: false, description: '商品预处理策略配置：从 product-preprocess-config SchemaRecord 选择；省略时使用默认策略。', schemaRef: { name: 'product-preprocess-config', version: 3 } },
      { name: 'model', portId: 'p-model', required: false, description: '可选：本次运行使用的网关模型 id（网关 /v1/models 里的，例如 gpt-5.6-terra）。留空则由脚本按网关模型表自动选择。', schema: { type: 'string', 'x-bcp-options-source': 'llm-models' } },
      { name: 'uploadVideo', portId: 'p-upload-video', required: false, default: false, description: '是否连同商品主图视频一起上传到抖店；默认 false，不上传视频。', schema: { type: 'boolean', default: false } },
      { name: 'reviewMode', portId: 'p-review-mode', required: false, default: 'off', description: '审阅策略：off 默认跳过预检和审阅，按 publication.canPublish 自动决定发布或草稿；onIssues 预检但仅有 issues 时暂停，无 issues 自动继续；always 每次预检并暂停。', schema: { type: 'string', enum: ['always', 'onIssues', 'off'], default: 'off' } },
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
        uploadVideo: { type: 'boolean', default: false },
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
  reviewModeBranch.label = '审阅策略是否跳过审阅';
  reviewModeBranch.config = {
    cases: [{ id: 'off', label: '跳过预检与审阅', left: '$.reviewMode', op: 'eq', right: 'off' }],
    otherwise: true,
  };
  previewNode.label = '抖店填表预检（不保存）';
  // Preview never submits: explicit draft avoids any publish-eligibility mode calculation in preview.
  previewNode.config = { bookId: preview.id, mode: 'auto', constants: { mode: 'draft' }, resumePolicy: 'verify-before-retry' };
  buildReview.label = '生成审阅文档';
  buildReview.config = {
    command: ['python3', '.claude/skills/product-preprocess/scripts/review_pipeline.py', 'build'],
    timeoutMs: 120_000,
    inputSchema: clone(REVIEW_BUILD_INPUT_SCHEMA),
    outputSchema: clone(REVIEW_DOCUMENT_SCHEMA),
  };
  reviewGate.label = '判定是否需要人工审阅';
  reviewGate.config = {
    command: ['python3', '.claude/skills/product-preprocess/scripts/review_pipeline.py', 'gate'],
    timeoutMs: 60_000,
    inputSchema: clone(REVIEW_GATE_INPUT_SCHEMA),
    outputSchema: clone(REVIEW_GATE_OUTPUT_SCHEMA),
  };
  reviewPauseBranch.label = '是否需要人工审阅';
  reviewPauseBranch.config = {
    cases: [{ id: 'review', label: '暂停人工审阅', left: '$.pause', op: 'isTrue' }],
    otherwise: true,
  };
  reviewNode.label = '人工审阅确认';
  reviewNode.config = {
    title: '商品审阅确认',
    description: '核对表单预检问题；可修改标题、SKU 价格/库存和类目属性，图片/类目/质量报告/来源资质/店铺配置不可修改。继续发布前会校验当前内容。仅保存草稿时请选择「保存草稿」。',
    documentSchemaRef: { name: 'canonical-product', version: 10 },
    validatorNodeId: revalidate.id,
    immutablePaths: [
      '/category',
      '/images',
      '/qualityReport',
      '/source',
      '/qualifications',
      '/preprocessConfig',
      '/brand',
      '/listing',
      '/shipping',
      '/afterSale',
      '/pricing',
      '/specs',
      '/schemaVersion',
    ],
  };
  decisionBranch.label = '审阅决定是否取消';
  decisionBranch.config = {
    cases: [{ id: 'cancel', label: '取消发布', left: '$.decision', op: 'eq', right: 'cancel' }],
    otherwise: true,
  };
  cancelOutcome.label = '生成取消结果';
  cancelOutcome.config = {
    command: ['python3', '.claude/skills/product-preprocess/scripts/review_pipeline.py', 'cancel'],
    timeoutMs: 60_000,
    inputSchema: clone(REVIEW_CANCEL_INPUT_SCHEMA),
    outputSchema: clone(BUSINESS_OUTCOME_SCHEMA),
  };
  revalidate.label = '校验编辑数据并重算发布条件';
  revalidate.config = {
    command: ['python3', '.claude/skills/product-preprocess/scripts/review_pipeline.py', 'revalidate'],
    timeoutMs: 180_000,
    inputSchema: clone(REVIEW_REVALIDATE_INPUT_SCHEMA),
    outputSchema: clone(REVIEW_REVALIDATE_OUTPUT_SCHEMA),
  };
  mergeAutoDecision.label = '自动落点来源';
  mergeAutoDecision.config = { inputs: [{ id: 'off', label: '跳过审阅' }, { id: 'autoPass', label: '无问题自动继续' }] };
  mergeReviewDecision.label = '采用审阅决定';
  mergeReviewDecision.config = { inputs: [{ id: 'reviewed', label: '人工审阅' }, { id: 'auto', label: '自动落点' }] };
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
  lateBuild.label = '整理抖店检查结果';
  lateBuild.config = clone(buildReview.config);
  lateReview.label = '抖店检查补填';
  lateReview.config = {
    ...clone(reviewNode.config),
    title: '抖店检查补填',
    description: '商品还未发布或保存草稿。请处理下方问题，再选择继续发布、保存草稿或取消。',
    validatorNodeId: lateRevalidate.id,
  };
  lateDecision.label = '补填后是否取消';
  lateDecision.config = clone(decisionBranch.config);
  lateCancel.label = '取消本次发布';
  lateCancel.config = clone(cancelOutcome.config);
  lateRevalidate.label = '校验补填后的商品';
  lateRevalidate.config = clone(revalidate.config);
  latePublish.label = '提交补填后的商品';
  latePublish.config = { ...publishNode.config, constants: { checkErrorPolicy: 'review' } };
  merge.label = '业务结果';
  merge.config = { inputs: [{ id: 'completed' }, { id: 'stopped' }, { id: 'cancelled' }, { id: 'afterPlatformReview' }, { id: 'platformCancelled' }] };
  output.label = '业务结果';
  output.config = { portId: 'value', schema: clone(BUSINESS_OUTCOME_SCHEMA) };

  const managedTargets = new Set([
    captureNode.id, resolveNode.id, categoryBranch.id, resolvedTransform.id, mergeCategory.id,
    preprocess.id, branch.id, reviewPolicy.id, reviewModeBranch.id, previewNode.id, buildReview.id,
    reviewGate.id, reviewPauseBranch.id, reviewNode.id, decisionBranch.id, mergeAutoDecision.id,
    mergeReviewDecision.id, cancelOutcome.id, revalidate.id, publishNode.id, packageResult.id, lateCheckBranch.id, lateBuild.id, lateReview.id,
    lateDecision.id, lateCancel.id, lateRevalidate.id, latePublish.id, merge.id, output.id,
  ]);
  return {
    nodes: {
      input, captureNode, resolveNode, categoryBranch, resolvedTransform, mergeCategory,
      preprocess, branch, reviewPolicy, reviewModeBranch, previewNode, buildReview, reviewGate,
      reviewPauseBranch, reviewNode, decisionBranch, mergeAutoDecision, mergeReviewDecision,
      cancelOutcome, revalidate, publishNode, packageResult, lateCheckBranch, lateBuild, lateReview,
      lateDecision, lateCancel, lateRevalidate, latePublish, merge, output,
    },
    managedTargets,
  };
}

export function appendTopologyEdges(graph, nodes) {
  const {
    input, captureNode, resolveNode, categoryBranch, resolvedTransform, mergeCategory,
    preprocess, branch, reviewPolicy, reviewModeBranch, previewNode, buildReview, reviewGate,
    reviewPauseBranch, reviewNode, decisionBranch, mergeAutoDecision, mergeReviewDecision,
    cancelOutcome, revalidate, publishNode, packageResult, lateCheckBranch, lateBuild, lateReview,
    lateDecision, lateCancel, lateRevalidate, latePublish, merge, output,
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
    wire('edge-upload-video-param', input, 'p-upload-video', preprocess, 'uploadVideo'),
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
    wire('edge-mode-off-auto', reviewModeBranch, 'off', mergeAutoDecision, 'off'),
    wire('edge-mode-preview-product', reviewModeBranch, 'otherwise', previewNode, 'product', '$.document'),
    wire('edge-mode-preview-publication', reviewModeBranch, 'otherwise', previewNode, 'publication', '$.publication'),
    wire('edge-mode-build-review-canonical', reviewModeBranch, 'otherwise', buildReview, 'canonical', '$.document'),
    wire('edge-mode-build-review-publication', reviewModeBranch, 'otherwise', buildReview, 'publication', '$.publication'),
    wire('edge-mode-gate-review-mode', reviewModeBranch, 'otherwise', reviewGate, 'reviewMode', '$.reviewMode'),
    wire('edge-mode-gate-publication', reviewModeBranch, 'otherwise', reviewGate, 'publication', '$.publication'),
    wire('edge-build-review-preview', previewNode, 'outputs', buildReview, 'preview'),
    wire('edge-gate-envelope', buildReview, 'output', reviewGate, 'envelope'),
    wire('edge-gate-to-pause', reviewGate, 'output', reviewPauseBranch, 'input'),
    wire('edge-pause-review', reviewPauseBranch, 'review', reviewNode, 'input'),
    wire('edge-pause-auto', reviewPauseBranch, 'otherwise', mergeAutoDecision, 'autoPass'),
    wire('edge-review-result', reviewNode, 'result', decisionBranch, 'input'),
    wire('edge-cancel-note', decisionBranch, 'cancel', cancelOutcome, 'note', '$.note'),
    wire('edge-review-proceed', decisionBranch, 'otherwise', mergeReviewDecision, 'reviewed'),
    wire('edge-auto-to-review-decision', mergeAutoDecision, 'output', mergeReviewDecision, 'auto'),
    wire('edge-review-decision-document', mergeReviewDecision, 'output', revalidate, 'document', '$.document'),
    wire('edge-review-decision-decision', mergeReviewDecision, 'output', revalidate, 'decision', '$.decision'),
    wire('edge-revalidate-canonical', revalidate, 'output', publishNode, 'product', '$.canonical'),
    wire('edge-revalidate-publication', revalidate, 'output', publishNode, 'publication', '$.publication'),
    wire('edge-revalidate-mode', revalidate, 'output', publishNode, 'mode', '$.mode'),
    wire('edge-cancelled', cancelOutcome, 'output', merge, 'cancelled'),
    wire('edge-revalidate-review-mode', mergeReviewDecision, 'output', revalidate, 'reviewMode', '$.reviewMode'),
    wire('edge-publish-check-policy', revalidate, 'output', publishNode, 'checkErrorPolicy', '$.checkErrorPolicy'),
    wire('edge-publish-platform-result', publishNode, 'outputs', packageResult, 'receipt'),
    wire('edge-platform-result-product', revalidate, 'output', packageResult, 'canonical', '$.canonical'),
    wire('edge-platform-result-eligibility', revalidate, 'output', packageResult, 'publication', '$.publication'),
    wire('edge-platform-check-branch', packageResult, 'output', lateCheckBranch, 'input'),
    wire('edge-completed', lateCheckBranch, 'otherwise', merge, 'completed', '$.receipt.outcome'),
    wire('edge-late-review-preview', lateCheckBranch, 'review', lateBuild, 'preview', '$.receipt'),
    wire('edge-late-review-product', lateCheckBranch, 'review', lateBuild, 'canonical', '$.canonical'),
    wire('edge-late-review-publication', lateCheckBranch, 'review', lateBuild, 'publication', '$.publication'),
    wire('edge-late-review-envelope', lateBuild, 'output', lateReview, 'input'),
    wire('edge-late-decision', lateReview, 'result', lateDecision, 'input'),
    wire('edge-late-cancel', lateDecision, 'cancel', lateCancel, 'note', '$.note'),
    wire('edge-late-document', lateDecision, 'otherwise', lateRevalidate, 'document', '$.document'),
    wire('edge-late-revalidate-decision', lateDecision, 'otherwise', lateRevalidate, 'decision', '$.decision'),
    wire('edge-late-publish-product', lateRevalidate, 'output', latePublish, 'product', '$.canonical'),
    wire('edge-late-publish-publication', lateRevalidate, 'output', latePublish, 'publication', '$.publication'),
    wire('edge-late-publish-mode', lateRevalidate, 'output', latePublish, 'mode', '$.mode'),
    wire('edge-late-completed', latePublish, 'outputs', merge, 'afterPlatformReview', '$.outcome'),
    wire('edge-late-cancelled', lateCancel, 'output', merge, 'platformCancelled'),
    wire('edge-stopped', branch, 'otherwise', merge, 'stopped', '$.outcome'),
    wire('edge-business-outcome', merge, 'output', output, 'value'),
  );
}
