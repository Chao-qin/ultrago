import { reviewFieldPath, type ParamSpec } from "@bcp/shared";

function fieldParent(document: unknown, pointer: string) {
  const path = reviewFieldPath(pointer);
  if (!path) throw new Error(`无法定位审阅字段 ${pointer}`);
  const key = path.pop()!;
  let current = document;
  for (const part of path) {
    if (!current || typeof current !== "object" || !Object.hasOwn(current, part)) {
      throw new Error(`文档缺少审阅字段的上级路径 ${pointer}`);
    }
    current = (current as Record<string, unknown>)[part];
  }
  if (!current || typeof current !== "object"
    || (Array.isArray(current) && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) > current.length))) {
    throw new Error(`无法定位审阅字段 ${pointer}`);
  }
  return { parent: current as Record<string, unknown>, key };
}

export function initialReviewFields(document: unknown, fields: ParamSpec[]): unknown[] {
  return fields.map((field) => {
    const { parent, key } = fieldParent(document, field.name);
    return Object.hasOwn(parent, key) ? parent[key] : undefined;
  });
}

export function applyReviewFields(document: unknown, fields: ParamSpec[], values: unknown[]): unknown {
  const updated = structuredClone(document);
  fields.forEach((field, index) => {
    const { parent, key } = fieldParent(updated, field.name);
    const value = values[index];
    if (value !== undefined) parent[key] = value;
  });
  return updated;
}
