/**
 * Topology for the reusable「商品审阅补填」subflow.
 *
 * One child flow owns the review gate, the human review node and the
 * revalidate/cancel branches so the publish flow can invoke the same contract
 * from both the first review and the late platform-check review instead of
 * keeping two copies of the same chain.
 */
import { layoutFlowGraph } from './publish-flow-layout.mjs';
import { BUSINESS_OUTCOME_SCHEMA } from '../packages/shared/dist/flow-business-outcome.js';
import {
  REVIEW_BUILD_INPUT_SCHEMA,
  REVIEW_CANCEL_INPUT_SCHEMA,
  REVIEW_DOCUMENT_SCHEMA,
  REVIEW_GATE_INPUT_SCHEMA,
  REVIEW_GATE_OUTPUT_SCHEMA,
  REVIEW_RESULT_SCHEMA,
  REVIEW_REVALIDATE_INPUT_SCHEMA,
  REVIEW_REVALIDATE_OUTPUT_SCHEMA,
} from './publish-flow-schemas.mjs';
import { PRODUCT_PREPROCESS_OUTPUT_SCHEMA } from './sync-product-preprocess-flow.mjs';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export const REVIEW_FLOW_NAME = '商品审阅补填';
export const REVIEW_FLOW_DESCRIPTION = '生成审阅文档、按策略暂停人工审阅，并输出取消结果或重校验后的发布数据';
export const REVIEW_RESULT_PORT = '审阅结果';

export const FIRST_REVIEW_TITLE = '商品审阅确认';
export const FIRST_REVIEW_DESCRIPTION =
  '核对表单预检问题；可修改标题、SKU 价格/库存和类目属性，图片/类目/质量报告/来源资质/店铺配置不可修改。继续发布前会校验当前内容。仅保存草稿时请选择「保存草稿」。';
export const LATE_REVIEW_TITLE = '抖店检查补填';
export const LATE_REVIEW_DESCRIPTION = '商品还未发布或保存草稿。请处理下方问题，再选择继续发布、保存草稿或取消。';

export const REVIEW_IMMUTABLE_PATHS = [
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
];

export function buildProductReviewGraph() {
  const node = (id, type, label, config = {}) => ({ id, type, label, position: { x: 0, y: 0 }, config });
  const nodes = [
    node('flow-input', 'flowInput', '审阅补填入参', {
      params: [
        {
          name: 'canonical',
          required: true,
          description: '待审阅的 canonical 商品文档',
          schemaRef: { name: 'canonical-product', version: 10 },
        },
        {
          name: 'publication',
          required: true,
          description: '预处理发布条件',
          schema: clone(PRODUCT_PREPROCESS_OUTPUT_SCHEMA.properties.publication),
        },
        {
          name: 'preview',
          required: false,
          default: {},
          description: '填表预检回执；跳过预检时可省略',
          schema: { type: 'object', additionalProperties: true },
        },
        {
          name: 'reviewMode',
          required: false,
          default: 'always',
          description: '审阅策略：always 每次暂停；onIssues 仅有问题才暂停；off 跳过人工审阅',
          schema: { type: 'string', enum: ['always', 'onIssues', 'off'], default: 'always' },
        },
        {
          name: 'title',
          required: false,
          default: FIRST_REVIEW_TITLE,
          description: '审阅卡片标题；省略时用脚本默认标题',
          schema: { type: 'string' },
        },
        {
          name: 'description',
          required: false,
          description: '审阅卡片说明；省略时由脚本按本次问题生成',
          schema: { type: 'string' },
        },
      ],
    }),
    node('script-build-review', 'script', '生成审阅文档', {
      command: ['python3', '.claude/skills/product-preprocess/scripts/review_pipeline.py', 'build'],
      timeoutMs: 120_000,
      inputSchema: clone(REVIEW_BUILD_INPUT_SCHEMA),
      outputSchema: clone(REVIEW_DOCUMENT_SCHEMA),
    }),
    node('script-review-gate', 'script', '判定是否需要人工审阅', {
      command: ['python3', '.claude/skills/product-preprocess/scripts/review_pipeline.py', 'gate'],
      timeoutMs: 60_000,
      inputSchema: clone(REVIEW_GATE_INPUT_SCHEMA),
      outputSchema: clone(REVIEW_GATE_OUTPUT_SCHEMA),
    }),
    node('branch-review-pause', 'branch', '是否需要人工审阅', {
      cases: [{ id: 'review', label: '暂停人工审阅', left: '$.pause', op: 'isTrue' }],
      otherwise: true,
    }),
    node('review-confirm', 'review', '人工审阅确认', {
      documentSchemaRef: { name: 'canonical-product', version: 10 },
      validatorNodeId: 'script-revalidate',
      immutablePaths: clone(REVIEW_IMMUTABLE_PATHS),
    }),
    node('branch-review-decision', 'branch', '审阅决定是否取消', {
      cases: [{ id: 'cancel', label: '取消发布', left: '$.decision', op: 'eq', right: 'cancel' }],
      otherwise: true,
    }),
    node('script-cancel-outcome', 'script', '生成取消结果', {
      command: ['python3', '.claude/skills/product-preprocess/scripts/review_pipeline.py', 'cancel'],
      timeoutMs: 60_000,
      inputSchema: clone(REVIEW_CANCEL_INPUT_SCHEMA),
      outputSchema: clone(BUSINESS_OUTCOME_SCHEMA),
    }),
    node('merge-review-decision', 'merge', '采用审阅决定', {
      inputs: [{ id: 'reviewed', label: '人工审阅' }, { id: 'auto', label: '自动落点' }],
    }),
    node('script-revalidate', 'script', '校验编辑数据并重算发布条件', {
      command: ['python3', '.claude/skills/product-preprocess/scripts/review_pipeline.py', 'revalidate'],
      timeoutMs: 180_000,
      inputSchema: clone(REVIEW_REVALIDATE_INPUT_SCHEMA),
      outputSchema: clone(REVIEW_REVALIDATE_OUTPUT_SCHEMA),
    }),
    node('merge-result', 'merge', '审阅结果', {
      inputs: [{ id: 'cancelled', label: '已取消' }, { id: 'proceed', label: '继续发布或存草稿' }],
    }),
    node('flow-output', 'flowOutput', REVIEW_RESULT_PORT, {
      portId: 'result',
      schema: clone(REVIEW_RESULT_SCHEMA),
    }),
  ];

  const wire = (id, source, sourceHandle, target, targetHandle, srcPath) => ({
    id, source, sourceHandle, target, targetHandle, kind: 'data', ...(srcPath ? { srcPath } : {}),
  });
  const edges = [
    wire('review-edge-canonical-build', 'flow-input', 'canonical', 'script-build-review', 'canonical'),
    wire('review-edge-publication-build', 'flow-input', 'publication', 'script-build-review', 'publication'),
    wire('review-edge-preview-build', 'flow-input', 'preview', 'script-build-review', 'preview'),
    wire('review-edge-title-build', 'flow-input', 'title', 'script-build-review', 'title'),
    wire('review-edge-description-build', 'flow-input', 'description', 'script-build-review', 'description'),
    wire('review-edge-publication-gate', 'flow-input', 'publication', 'script-review-gate', 'publication'),
    wire('review-edge-mode-gate', 'flow-input', 'reviewMode', 'script-review-gate', 'reviewMode'),
    wire('review-edge-mode-revalidate', 'flow-input', 'reviewMode', 'script-revalidate', 'reviewMode'),
    wire('review-edge-envelope-gate', 'script-build-review', 'output', 'script-review-gate', 'envelope'),
    wire('review-edge-gate-pause', 'script-review-gate', 'output', 'branch-review-pause', 'input'),
    wire('review-edge-pause-review', 'branch-review-pause', 'review', 'review-confirm', 'input'),
    wire('review-edge-pause-auto', 'branch-review-pause', 'otherwise', 'merge-review-decision', 'auto'),
    wire('review-edge-review-decision', 'review-confirm', 'result', 'branch-review-decision', 'input'),
    wire('review-edge-cancel-note', 'branch-review-decision', 'cancel', 'script-cancel-outcome', 'note', '$.note'),
    wire('review-edge-proceed-decision', 'branch-review-decision', 'otherwise', 'merge-review-decision', 'reviewed'),
    wire('review-edge-decision-document', 'merge-review-decision', 'output', 'script-revalidate', 'document', '$.document'),
    wire('review-edge-decision-decision', 'merge-review-decision', 'output', 'script-revalidate', 'decision', '$.decision'),
    wire('review-edge-cancelled-result', 'script-cancel-outcome', 'output', 'merge-result', 'cancelled'),
    wire('review-edge-proceed-result', 'script-revalidate', 'output', 'merge-result', 'proceed'),
    wire('review-edge-result-output', 'merge-result', 'output', 'flow-output', 'value'),
  ];

  const graph = { nodes, edges };
  layoutFlowGraph(graph);
  return graph;
}
