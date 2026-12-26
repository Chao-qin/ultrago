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
    preview: {
      type: 'object',
      additionalProperties: true,
      required: ['ok', 'checkErrors', 'missingRequired', 'formSnapshot'],
    },
  },
};

export const REVIEW_REVALIDATE_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['document', 'decision'],
  properties: {
    document: { 'x-bcp-schema-ref': { name: 'canonical-product', version: 10 } },
    decision: { type: 'string', enum: ['publish', 'draft'] },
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
    validation: { type: 'object', additionalProperties: true },
  },
};

export const REVIEW_CANCEL_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { note: { type: 'string' } },
};
