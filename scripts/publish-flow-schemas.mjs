/**
 * Inline schemas owned by the product preprocess/publish flow.
 *
 * Kept separate from topology and legacy migration so a schema change is
 * reviewable without scanning node wiring, and vice versa.
 */
import { PRODUCT_PREPROCESS_OUTPUT_SCHEMA } from './sync-product-preprocess-flow.mjs';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export const REVIEW_DOCUMENT_SCHEMA = {
  type: 'object',
  required: ['document'],
  additionalProperties: true,
  properties: {
    title: { type: 'string' },
    description: { type: 'string' },
    document: { type: 'object' },
    fields: { type: 'array', items: { type: 'object', required: ['name', 'schema'] } },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        required: ['severity', 'message'],
        additionalProperties: true,
        properties: {
          path: { type: 'string' },
          label: { type: 'string' },
          severity: { enum: ['error', 'warning', 'info'] },
          source: { type: 'string' },
          message: { type: 'string' },
        },
      },
    },
    meta: { type: 'object', additionalProperties: true },
    allowedActions: { type: 'array', items: { type: 'string' } },
  },
};

export const REVIEW_BUILD_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['canonical', 'publication', 'preview'],
  properties: {
    canonical: { 'x-bcp-schema-ref': { name: 'canonical-product', version: 10 } },
    publication: clone(PRODUCT_PREPROCESS_OUTPUT_SCHEMA.properties.publication),
    // `preview` comes from the pre-publish book when a review is gated; a flow
    // that skips the preview still builds a review envelope from the canonical
    // document alone, so only the object shape is required.
    preview: {
      type: 'object',
      additionalProperties: true,
    },
    title: { type: 'string' },
    description: { type: 'string' },
  },
};

export const REVIEW_REVALIDATE_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['document', 'decision'],
  properties: {
    document: { 'x-bcp-schema-ref': { name: 'canonical-product', version: 10 } },
    decision: { type: 'string', enum: ['publish', 'draft'] },
    reviewMode: { type: 'string', enum: ['always', 'onIssues', 'off'] },
  },
};

export const REVIEW_REVALIDATE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['canonical', 'publication', 'mode', 'downgraded', 'validation'],
  properties: {
    canonical: { 'x-bcp-schema-ref': { name: 'canonical-product', version: 10 } },
    publication: clone(PRODUCT_PREPROCESS_OUTPUT_SCHEMA.properties.publication),
    mode: { type: 'string', enum: ['publish', 'draft'] },
    downgraded: { type: 'boolean' },
    checkErrorPolicy: { enum: ['draft', 'review'] },
    ok: { type: 'boolean' },
    message: { type: 'string' },
    validation: { type: 'object', additionalProperties: true },
  },
};

const REVIEW_MODE_SCHEMA = { type: 'string', enum: ['always', 'onIssues', 'off'] };

export const REVIEW_POLICY_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['canonical', 'publication', 'outcome'],
  properties: {
    reviewMode: { ...REVIEW_MODE_SCHEMA, default: 'always' },
    canonical: clone(PRODUCT_PREPROCESS_OUTPUT_SCHEMA.properties.canonical),
    publication: clone(PRODUCT_PREPROCESS_OUTPUT_SCHEMA.properties.publication),
    outcome: clone(PRODUCT_PREPROCESS_OUTPUT_SCHEMA.properties.outcome),
  },
};

export const REVIEW_POLICY_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['reviewMode', 'document', 'publication', 'outcome', 'decision'],
  properties: {
    reviewMode: REVIEW_MODE_SCHEMA,
    document: clone(PRODUCT_PREPROCESS_OUTPUT_SCHEMA.properties.canonical),
    publication: clone(PRODUCT_PREPROCESS_OUTPUT_SCHEMA.properties.publication),
    outcome: clone(PRODUCT_PREPROCESS_OUTPUT_SCHEMA.properties.outcome),
    decision: { type: 'string', enum: ['publish', 'draft'] },
  },
};

export const REVIEW_GATE_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['envelope', 'reviewMode', 'publication'],
  properties: {
    envelope: { type: 'object', additionalProperties: true },
    reviewMode: REVIEW_MODE_SCHEMA,
    publication: clone(PRODUCT_PREPROCESS_OUTPUT_SCHEMA.properties.publication),
  },
};

export const REVIEW_GATE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  required: ['document', 'issues', 'pause', 'decision', 'reviewMode'],
  properties: {
    document: { 'x-bcp-schema-ref': { name: 'canonical-product', version: 10 } },
    issues: { type: 'array', items: { type: 'object', additionalProperties: true } },
    pause: { type: 'boolean' },
    decision: { type: 'string', enum: ['publish', 'draft'] },
    reviewMode: REVIEW_MODE_SCHEMA,
  },
};

export const REVIEW_CANCEL_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { note: { type: 'string' } },
};

/** Output of the shared review subflow: a cancelled business outcome, or the
 *  revalidated publish inputs (`canonical` / `publication` / `mode` / policy). */
export const REVIEW_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    status: { type: 'string' },
    label: { type: 'string' },
    level: { type: 'string' },
    reason: { type: 'string' },
    missingRequired: { type: 'array', items: { type: 'string' } },
    canonical: clone(PRODUCT_PREPROCESS_OUTPUT_SCHEMA.properties.canonical),
    publication: clone(PRODUCT_PREPROCESS_OUTPUT_SCHEMA.properties.publication),
    mode: { type: 'string', enum: ['publish', 'draft'] },
    downgraded: { type: 'boolean' },
    checkErrorPolicy: { enum: ['draft', 'review'] },
    ok: { type: 'boolean' },
    message: { type: 'string' },
    validation: { type: 'object', additionalProperties: true },
  },
};
