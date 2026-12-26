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
  const previewNode = ensureNode(graph, 'book-preview', 'book', { x: 2200, y: -200 });
  const buildReview = ensureNode(graph, 'script-build-review', 'script', { x: 2500, y: -200 });
  const reviewNode = ensureNode(graph, 'review-confirm', 'review', { x: 2800, y: -200 });
  const decisionBranch = ensureNode(graph, 'branch-review-decision', 'branch', { x: 3100, y: -200 });
  const cancelOutcome = ensureNode(graph, 'script-cancel-outcome', 'script', { x: 3400, y: 120 });
  const revalidate = ensureNode(graph, 'script-revalidate', 'script', { x: 3400, y: -200 });
  const publishNode = ensureNode(graph, 'book-publish', 'book', { x: 3700, y: -100 });
  const merge = ensureNode(graph, 'merge-business-outcome', 'merge', { x: 4000, y: 0 });
  const output = ensureNode(graph, 'flow-business-outcome', 'flowOutput', { x: 4300, y: 0 });

  input.label = '商品预处理与发布入参';
  input.config = {
    params: [
      { name: 'offerUrl', portId: 'p-offer-url', required: true, description: '1688 商品详情页 URL', schema: { type: 'string', minLength: 1 } },
      { name: 'profile', portId: 'p-profile', required: true, schemaRef: { name: 'shop-profile' } },
      // 分类实际不由人工填写（自动解析/类目解析 book 兜底），只在画布保留端口与连线。
      { name: 'category', portId: 'p-category', required: false, schema: { ...clone(PRODUCT_INPUT_SCHEMA.properties.category), 'x-bcp-hidden': true } },
      { name: 'preprocessConfig', portId: 'p-preprocess-config', required: false, description: '商品预处理策略配置：从 product-preprocess-config SchemaRecord 选择；省略时使用默认策略。', schemaRef: { name: 'product-preprocess-config', version: 3 } },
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
  reviewNode.label = '人工审阅确认';
  reviewNode.config = {
    title: '商品审阅确认',
    description: '核对表单预检问题；可修改标题、SKU 价格/库存和类目属性，图片/类目/质量报告/来源资质/店铺配置不可修改。确认后会重新校验并重跑发布 book（不重做采集与预处理）；不满足发布条件会自动降级为草稿。',
    documentSchemaRef: { name: 'canonical-product', version: 10 },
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
  publishNode.label = '抖店发布或存草稿';
  publishNode.config = { bookId: publish.id, mode: 'auto', resumePolicy: 'verify-before-retry' };
  merge.label = '业务结果';
  merge.config = { inputs: [{ id: 'completed' }, { id: 'stopped' }, { id: 'cancelled' }] };
  output.label = '业务结果';
  output.config = { portId: 'value', schema: clone(BUSINESS_OUTCOME_SCHEMA) };

  const managedTargets = new Set([
    captureNode.id, resolveNode.id, categoryBranch.id, resolvedTransform.id, mergeCategory.id,
    preprocess.id, branch.id, previewNode.id, buildReview.id, reviewNode.id, decisionBranch.id,
    cancelOutcome.id, revalidate.id, publishNode.id, merge.id, output.id,
  ]);
  return {
    nodes: {
      input, captureNode, resolveNode, categoryBranch, resolvedTransform, mergeCategory,
      preprocess, branch, previewNode, buildReview, reviewNode, decisionBranch,
      cancelOutcome, revalidate, publishNode, merge, output,
    },
    managedTargets,
  };
}

export function appendTopologyEdges(graph, nodes) {
  const {
    input, captureNode, resolveNode, categoryBranch, resolvedTransform, mergeCategory,
    preprocess, branch, previewNode, buildReview, reviewNode, decisionBranch,
    cancelOutcome, revalidate, publishNode, merge, output,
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
    wire('edge-preprocess-ready', preprocess, 'output', branch, 'input'),
    wire('edge-preview-product', branch, 'draftable', previewNode, 'product', '$.canonical'),
    wire('edge-preview-publication', branch, 'draftable', previewNode, 'publication', '$.publication'),
    wire('edge-build-review-canonical', branch, 'draftable', buildReview, 'canonical', '$.canonical'),
    wire('edge-build-review-publication', branch, 'draftable', buildReview, 'publication', '$.publication'),
    wire('edge-build-review-preview', previewNode, 'outputs', buildReview, 'preview'),
    wire('edge-review-document', buildReview, 'output', reviewNode, 'input'),
    wire('edge-review-result', reviewNode, 'result', decisionBranch, 'input'),
    wire('edge-cancel-note', decisionBranch, 'cancel', cancelOutcome, 'note', '$.note'),
    wire('edge-revalidate-canonical', revalidate, 'output', publishNode, 'product', '$.canonical'),
    wire('edge-revalidate-publication', revalidate, 'output', publishNode, 'publication', '$.publication'),
    wire('edge-revalidate-mode', revalidate, 'output', publishNode, 'mode', '$.mode'),
    wire('edge-review-proceed', decisionBranch, 'otherwise', revalidate, 'document', '$.document'),
    wire('edge-review-proceed-decision', decisionBranch, 'otherwise', revalidate, 'decision', '$.decision'),
    wire('edge-cancelled', cancelOutcome, 'output', merge, 'cancelled'),
    wire('edge-completed', publishNode, 'outputs', merge, 'completed', '$.outcome'),
    wire('edge-stopped', branch, 'otherwise', merge, 'stopped', '$.outcome'),
    wire('edge-business-outcome', merge, 'output', output, 'value'),
  );
}
