import { isDeepStrictEqual } from "node:util";
import { DEFAULT_REVIEW_ACTIONS, validReviewFields, type ParamSpec, type ReviewAction, type ReviewIssue, type ReviewNodeConfig } from "@bcp/shared";

export interface ReviewEnvelope {
  title?: string;
  description?: string;
  document: unknown;
  issues: ReviewIssue[];
  meta: Record<string, unknown> | null;
  allowedActions: string[] | null;
  fields?: ParamSpec[];
}

export interface ReviewEdit {
  path: string;
  before?: unknown;
  after?: unknown;
}

const MISSING = Symbol("missing");
const VALID_SEVERITIES = new Set(["error", "warning", "info"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeIssue(raw: unknown): ReviewIssue | null {
  if (!isPlainObject(raw) || typeof raw.message !== "string" || !raw.message.trim()) return null;
  const severity = typeof raw.severity === "string" && VALID_SEVERITIES.has(raw.severity)
    ? (raw.severity as ReviewIssue["severity"])
    : "warning";
  return {
    ...(typeof raw.path === "string" && raw.path.trim() ? { path: raw.path.trim() } : {}),
    ...(typeof raw.label === "string" && raw.label.trim() ? { label: raw.label.trim() } : {}),
    severity,
    ...(typeof raw.source === "string" && raw.source.trim() ? { source: raw.source.trim() } : {}),
    message: raw.message.trim(),
  };
}

/** Upstream review nodes accept either a review envelope or a bare document.
 *  A bare document is wrapped as `{ document }` with no issues — the node still
 *  pauses and lets the reviewer inspect/edit it. */
export function normalizeReviewEnvelope(input: unknown): ReviewEnvelope {
  if (!isPlainObject(input)) {
    return { document: input, issues: [], meta: null, allowedActions: null };
  }
  const looksLikeEnvelope =
    Object.prototype.hasOwnProperty.call(input, "document") &&
    (Object.prototype.hasOwnProperty.call(input, "issues") ||
      Object.prototype.hasOwnProperty.call(input, "allowedActions") ||
      Object.prototype.hasOwnProperty.call(input, "meta") ||
      Object.prototype.hasOwnProperty.call(input, "title") ||
      Object.prototype.hasOwnProperty.call(input, "description") ||
      Object.prototype.hasOwnProperty.call(input, "fields"));
  if (!looksLikeEnvelope) {
    return { document: input, issues: [], meta: null, allowedActions: null };
  }
  const issues = Array.isArray(input.issues)
    ? input.issues.map(sanitizeIssue).filter((issue): issue is ReviewIssue => issue !== null)
    : [];
  const allowedActions = Array.isArray(input.allowedActions)
    ? [...new Set(input.allowedActions.filter((id): id is string => typeof id === "string" && id.trim() !== "").map((id) => id.trim()))]
    : null;
  return {
    ...(typeof input.title === "string" && input.title.trim() ? { title: input.title.trim() } : {}),
    ...(typeof input.description === "string" && input.description.trim() ? { description: input.description.trim() } : {}),
    document: Object.prototype.hasOwnProperty.call(input, "document") ? input.document : null,
    issues,
    meta: isPlainObject(input.meta) ? input.meta : null,
    allowedActions,
    ...(Object.prototype.hasOwnProperty.call(input, "fields")
      ? { fields: validReviewFields(input.fields) ? input.fields : [] }
      : {}),
  };
}

/** Actions a review node exposes after intersecting config actions with the
 *  optional envelope restriction. Order follows the node config. */
export function availableReviewActions(config: ReviewNodeConfig | undefined, envelope: ReviewEnvelope): ReviewAction[] {
  const configured = config?.actions && config.actions.length > 0
    ? config.actions
    : DEFAULT_REVIEW_ACTIONS.map((action) => ({ ...action }));
  const allowed = envelope.allowedActions;
  const filtered = allowed ? configured.filter((action) => allowed.includes(action.id)) : configured;
  // Fail closed: an envelope that restricts actions to ids the node does not
  // expose yields no actions rather than widening to every configured action.
  return filtered.map((action) => ({ ...action }));
}

function escapePointer(part: string): string {
  return part.replaceAll("~", "~0").replaceAll("/", "~1");
}

function pointer(base: string, part: string): string {
  return `${base}/${escapePointer(part)}`;
}

function diffValue(before: unknown, after: unknown, path: string, out: ReviewEdit[]): void {
  if (isDeepStrictEqual(before, after)) return;
  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of keys) {
      const childPath = pointer(path, key);
      const hasBefore = Object.prototype.hasOwnProperty.call(before, key);
      const hasAfter = Object.prototype.hasOwnProperty.call(after, key);
      if (!hasBefore && hasAfter) out.push({ path: childPath, after: after[key] });
      else if (hasBefore && !hasAfter) out.push({ path: childPath, before: before[key] });
      else diffValue(before[key], after[key], childPath, out);
    }
    return;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const common = Math.min(before.length, after.length);
    for (let i = 0; i < common; i += 1) diffValue(before[i], after[i], `${path}/${i}`, out);
    if (before.length > after.length) {
      for (let i = after.length; i < before.length; i += 1) out.push({ path: `${path}/${i}`, before: before[i] });
    } else if (after.length > before.length) {
      for (let i = before.length; i < after.length; i += 1) out.push({ path: `${path}/${i}`, after: after[i] });
    }
    return;
  }
  out.push({ path: path || "/", before: before === MISSING ? undefined : before, after: after === MISSING ? undefined : after });
}

/** Structural edits between the original and edited document, addressed by
 *  JSON Pointer. Equality ignores object key order (deep strict equal). */
export function computeReviewEdits(before: unknown, after: unknown): ReviewEdit[] {
  const out: ReviewEdit[] = [];
  diffValue(before, after, "", out);
  return out;
}

function overlapsLocked(editPath: string, lockedPath: string): boolean {
  const clean = (value: string) => value.replace(/\/+$/, "") || "/";
  const edit = clean(editPath);
  const locked = clean(lockedPath);
  if (edit === locked) return true;
  if (locked === "/") return true;
  if (edit.startsWith(`${locked}/`)) return true;
  if (locked.startsWith(`${edit}/`)) return true;
  return false;
}

/** First immutable path violated by the edits, or null. */
export function firstImmutableViolation(edits: ReviewEdit[], immutablePaths: string[] | undefined): string | null {
  for (const edit of edits) {
    for (const locked of immutablePaths ?? []) {
      if (overlapsLocked(edit.path, locked)) return locked;
    }
  }
  return null;
}

/** JSON Pointer lookup into a decoded document. */
export function readPointer(root: unknown, path: string): unknown {
  if (!path || path === "/") return root;
  const parts = path.replace(/^\//, "").split("/").map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
  let current: unknown = root;
  for (const part of parts) {
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(part) || Number(part) >= current.length) return undefined;
      current = current[Number(part)];
    } else if (isPlainObject(current) && Object.hasOwn(current, part)) {
      current = current[part];
    } else {
      return undefined;
    }
  }
  return current;
}
