/**
 * The pure rules of a `manual` node: which fields to ask for and what a valid
 * submission looks like.
 *
 * Both sides of the wire need the same answers — the runner at pause/submit
 * time, and the console form that renders the fields — so they live here
 * instead of being spelled twice and drifting.
 */
import { readPath } from "./flow-branch.js";
import type { ManualField, ManualNodeConfig } from "./flow-types.js";
import type { ParamSchemaFragment } from "./param-runtime.js";

/** What actually arrives on the node's `input` port.
 *
 * `resolveInputs` keys a wired value by its port id, so a manual node with an
 * upstream on `input` sees `{ input: <upstream> }`; constants-only nodes have
 * no such key. Branch operands and transform expressions all read the port's
 * value the same way, and a `fieldsFrom` path is written against that value. */
export function manualInputOf(inputs: unknown): unknown {
  if (inputs && typeof inputs === "object" && !Array.isArray(inputs) && Object.hasOwn(inputs, "input")) {
    return (inputs as Record<string, unknown>).input;
  }
  return inputs;
}

/** Normalize a field list from node config or from upstream data.
 *
 * Malformed entries are dropped rather than failing the node: a dynamic list
 * from a script is external data, and one nameless entry must not make the
 * whole form (or the whole run) unusable. Duplicate names keep the first. */
export function normalizeManualFields(value: unknown): ManualField[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const fields: ManualField[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const options = Array.isArray(item.options)
      ? item.options
          .map((option) => (typeof option === "string" ? option : option == null ? "" : String(option)))
          .filter((option) => option.length > 0)
      : undefined;
    fields.push({
      ...item,
      name,
      ...(typeof item.label === "string" && item.label.trim() ? { label: item.label.trim() } : {}),
      ...(options && options.length > 0 ? { options } : {}),
    } as ManualField);
  }
  return fields;
}

/** Resolve the fields this run asks for: `fieldsFrom` (a `$`-path into the
 *  input) wins over the static `fields` list when set. */
export function resolveManualFields(config: ManualNodeConfig | null | undefined, input: unknown): ManualField[] {
  const fieldsFrom = typeof config?.fieldsFrom === "string" ? config.fieldsFrom.trim() : "";
  if (fieldsFrom) return normalizeManualFields(readPath(input, fieldsFrom));
  return normalizeManualFields(config?.fields);
}

function isBlank(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function fieldLabel(field: ManualField): string {
  return field.label || field.name;
}

export interface ManualValidation {
  values: Record<string, unknown>;
  errors: string[];
}

/** Validate a submission against the fields the form showed.
 *
 * Empty optional fields are omitted from the output (so downstream never sees
 * an empty string standing in for "not provided"); empty required fields are
 * an error naming the field. Options are checked against the same list the
 * form rendered, because the submit endpoint is reachable without the form. */
export function validateManualValues(fields: ManualField[], raw: unknown): ManualValidation {
  const errors: string[] = [];
  const values: Record<string, unknown> = {};
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { values, errors: ["填写内容必须是对象"] };
  }
  const input = raw as Record<string, unknown>;
  const known = new Set(fields.map((field) => field.name));
  for (const key of Object.keys(input)) {
    if (!known.has(key)) errors.push(`未知字段：${key}`);
  }
  for (const field of fields) {
    const label = fieldLabel(field);
    let value: unknown = Object.hasOwn(input, field.name) ? input[field.name] : field.defaultValue;
    if (isBlank(value)) {
      if (field.required) errors.push(`「${label}」必填`);
      continue;
    }
    if (field.options && field.options.length > 0) {
      if (typeof value === "object") {
        errors.push(`「${label}」只能从候选中选择`);
        continue;
      }
      const matched = field.options.find((option) => option === String(value));
      if (!matched) {
        errors.push(`「${label}」不在候选里，可选：${field.options.join("、")}`);
        continue;
      }
      values[field.name] = matched;
      continue;
    }
    switch (field.type) {
      case "number": {
        const number = typeof value === "number" ? value : Number(String(value).trim());
        if (!Number.isFinite(number)) {
          errors.push(`「${label}」必须是数字`);
          continue;
        }
        values[field.name] = number;
        break;
      }
      case "boolean": {
        if (typeof value === "boolean") values[field.name] = value;
        else if (value === "true" || value === "false") values[field.name] = value === "true";
        else errors.push(`「${label}」必须是 true 或 false`);
        break;
      }
      case "json": {
        if (typeof value === "string") {
          try {
            values[field.name] = JSON.parse(value);
          } catch {
            errors.push(`「${label}」不是合法 JSON`);
          }
        } else {
          values[field.name] = value;
        }
        break;
      }
      default: {
        if (typeof value === "object" && value !== null) {
          errors.push(`「${label}」必须是文本`);
          continue;
        }
        values[field.name] = String(value);
      }
    }
  }
  return { values, errors };
}

/** The JSON Schema of the `values` output port for a static field list. A
 *  dynamic list cannot be described at save time, so it gets an open object. */
export function manualValuesSchema(fields: ManualField[]): ParamSchemaFragment {
  const properties: Record<string, ParamSchemaFragment> = {};
  for (const field of fields) {
    if (field.options && field.options.length > 0) properties[field.name] = { type: "string", enum: [...field.options] };
    else if (field.type === "number") properties[field.name] = { type: "number" };
    else if (field.type === "boolean") properties[field.name] = { type: "boolean" };
    else if (field.type === "json") properties[field.name] = {};
    else properties[field.name] = { type: "string" };
  }
  const required = fields.filter((field) => field.required).map((field) => field.name);
  return { type: "object", properties, ...(required.length > 0 ? { required } : {}) };
}
