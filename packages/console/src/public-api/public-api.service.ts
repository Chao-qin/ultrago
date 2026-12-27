import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  FLOW_NODE_TYPE_LABELS,
  isParamMap,
  normalizeTags,
  summarizeFlowRun,
  parseConsoleParamSchema,
  type FlowPendingForm,
  type FlowPendingReview,
  type ParamMap,
  type ParamSchemaFragment,
  type ParamSpec,
  type PublicApiKeyCreated,
  type PublicApiKeyView,
  type PublicBook,
  type PublicBookRun,
  type PublicFlow,
  type PublicFlowCancelResult,
  type PublicFlowRun,
  type PublicRunAccepted,
  type PublicSchemaRecordDetail,
  type PublicSchemaRecordList,
  type PublicSchemaRecordSummary,
  type BusinessOutcome,
} from "@bcp/shared";
import { PrismaService } from "../prisma/prisma.service.js";
import { RunsService } from "../runs/runs.service.js";
import { FlowCancellationIncompleteError } from "../flows/flow-cancellation.js";
import { FlowsService } from "../flows/flows.service.js";
import { RecordsService } from "../records/records.service.js";
import { previewOf } from "../schema-records/schema-records.service.js";

const KEY_PREFIX = "bcp_pub_";
const MAX_KEY_NAME = 80;
const LAST_USED_WRITE_MS = 60_000;
const MAX_PAGE_SIZE = 200;

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function parseSpecs(json: string | null | undefined): ParamSpec[] {
  if (!json) return [];
  try {
    return parseConsoleParamSchema(json);
  } catch {
    return [];
  }
}

function parseObject(json: string | null | undefined): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function parseSchema(json: string | null | undefined): ParamSchemaFragment | null {
  const parsed = parseObject(json);
  return parsed ? parsed as ParamSchemaFragment : null;
}

function splitTags(tags: string | null | undefined): string[] {
  try {
    return (normalizeTags(tags) ?? "").split(",").filter(Boolean);
  } catch {
    return [];
  }
}

function assertPlainParams(value: unknown, field: string): ParamMap {
  if (value === undefined || value === null) return {};
  if (!isParamMap(value)) throw new BadRequestException(`${field} must be a plain object`);
  return value;
}

function assertMode(value: unknown): "auto" | "assisted" | undefined {
  if (value === undefined || value === null) return undefined;
  if (value !== "auto" && value !== "assisted") throw new BadRequestException("mode must be auto or assisted");
  return value;
}

function assertDedupeKey(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new BadRequestException("dedupeKey must be a non-empty string");
  }
  return value;
}

function failedNodeLabelFromGraph(graphSnapshot: unknown, failedNodeId: string | null): string | null {
  if (!failedNodeId) return null;
  let graph = graphSnapshot;
  if (typeof graph === "string") {
    try { graph = JSON.parse(graph); } catch { return null; }
  }
  if (!graph || typeof graph !== "object" || Array.isArray(graph)) return null;
  const nodes = (graph as { nodes?: unknown }).nodes;
  if (!Array.isArray(nodes)) return null;
  const node = nodes.find((candidate): candidate is Record<string, unknown> =>
    !!candidate && typeof candidate === "object" && !Array.isArray(candidate)
    && (candidate as Record<string, unknown>).id === failedNodeId);
  if (!node) return null;
  if (typeof node.label === "string" && node.label.trim()) return node.label;
  if (typeof node.type === "string" && node.type in FLOW_NODE_TYPE_LABELS) {
    return FLOW_NODE_TYPE_LABELS[node.type as keyof typeof FLOW_NODE_TYPE_LABELS];
  }
  return failedNodeId;
}

@Injectable()
export class PublicApiService {
  private readonly lastUsedWrites = new Map<string, number>();

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RunsService) private readonly runs: RunsService,
    @Inject(FlowsService) private readonly flows: FlowsService,
    @Inject(RecordsService) private readonly records: RecordsService,
  ) {}

  // ── API key management ────────────────────────────────────────────────

  private hash(secret: string): string {
    return createHash("sha256").update(secret).digest("hex");
  }

  private toKeyView(row: {
    id: string;
    name: string;
    prefix: string;
    createdAt: Date;
    lastUsedAt: Date | null;
    revokedAt: Date | null;
  }): PublicApiKeyView {
    return {
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      createdAt: row.createdAt.toISOString(),
      lastUsedAt: iso(row.lastUsedAt),
      revokedAt: iso(row.revokedAt),
    };
  }

  async listKeys(): Promise<PublicApiKeyView[]> {
    const rows = await this.prisma.publicApiKey.findMany({ orderBy: { createdAt: "desc" } });
    return rows.map((row) => this.toKeyView(row));
  }

  async createKey(rawName: unknown): Promise<PublicApiKeyCreated> {
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (!name) throw new BadRequestException("name is required");
    if (name.length > MAX_KEY_NAME) throw new BadRequestException(`name must be at most ${MAX_KEY_NAME} characters`);
    const plaintext = `${KEY_PREFIX}${randomBytes(24).toString("base64url")}`;
    const row = await this.prisma.publicApiKey.create({
      data: {
        name,
        keyHash: this.hash(plaintext),
        prefix: plaintext.slice(0, KEY_PREFIX.length + 6),
      },
    });
    return { ...this.toKeyView(row), plaintext };
  }

  async revokeKey(id: string): Promise<PublicApiKeyView> {
    const existing = await this.prisma.publicApiKey.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`API key ${id} not found`);
    const row = existing.revokedAt
      ? existing
      : await this.prisma.publicApiKey.update({ where: { id }, data: { revokedAt: new Date() } });
    return this.toKeyView(row);
  }

  /** Resolve the bearer token to a live key, or null when absent/invalid/revoked. */
  async authenticate(authorization: string | undefined): Promise<PublicApiKeyView | null> {
    const match = /^Bearer\s+(\S+)$/i.exec(typeof authorization === "string" ? authorization.trim() : "");
    if (!match || !match[1].startsWith(KEY_PREFIX)) return null;
    const row = await this.prisma.publicApiKey.findUnique({ where: { keyHash: this.hash(match[1]) } });
    if (!row || row.revokedAt) return null;
    // Best-effort last-used stamp, throttled so a public HTTP caller does not
    // force an SQLite write on every request. A failed telemetry write must not
    // reject a valid call.
    const now = Date.now();
    const lastPersisted = row.lastUsedAt?.getTime() ?? 0;
    const lastAttempt = this.lastUsedWrites.get(row.id) ?? 0;
    if (now - lastPersisted >= LAST_USED_WRITE_MS && now - lastAttempt >= LAST_USED_WRITE_MS) {
      this.lastUsedWrites.set(row.id, now);
      void this.prisma.publicApiKey.update({ where: { id: row.id }, data: { lastUsedAt: new Date(now) } }).catch(() => undefined);
    }
    return this.toKeyView(row);
  }

  // ── Books ─────────────────────────────────────────────────────────────

  private toPublicBook(book: {
    id: string;
    name: string;
    description: string | null;
    goal: string;
    paramSchema: string;
    outputSchema: string | null;
    tags: string | null;
    updatedAt: Date;
  }): PublicBook {
    return {
      id: book.id,
      name: book.name,
      description: book.description,
      goal: book.goal,
      inputSchema: parseSpecs(book.paramSchema),
      outputSchema: parseObject(book.outputSchema),
      tags: splitTags(book.tags),
      updatedAt: book.updatedAt.toISOString(),
    };
  }

  async listBooks(): Promise<{ items: PublicBook[] }> {
    const books = await this.prisma.book.findMany({
      where: { deletedAt: null, exposed: true, enabled: true },
      orderBy: { name: "asc" },
      select: {
        id: true, name: true, description: true, goal: true,
        paramSchema: true, outputSchema: true, tags: true, updatedAt: true,
      },
    });
    return { items: books.map((book) => this.toPublicBook(book)) };
  }

  private async exposedBook(id: string) {
    const book = await this.prisma.book.findFirst({
      where: { id, deletedAt: null, exposed: true, enabled: true },
    });
    if (!book) throw new NotFoundException(`book ${id} not found`);
    return book;
  }

  async getBook(id: string): Promise<PublicBook> {
    return this.toPublicBook(await this.exposedBook(id));
  }

  async runBook(id: string, body: { params?: unknown; mode?: unknown; dedupeKey?: unknown } | undefined): Promise<PublicRunAccepted> {
    const book = await this.exposedBook(id);
    if (!book.enabled) throw new BadRequestException(`book "${book.name}" is disabled`);
    const params = assertPlainParams(body?.params, "params");
    const mode = assertMode(body?.mode);
    const dedupeKey = assertDedupeKey(body?.dedupeKey);
    const result = await this.runs.triggerApi({ bookId: book.id, params, mode, dedupeKey });
    return {
      id: result.run.id,
      status: result.run.status,
      trigger: result.run.trigger,
      queued: result.queued,
      position: result.position,
      deduped: result.deduped,
    };
  }

  private toPublicBookRun(run: {
    id: string;
    bookId: string | null;
    status: string;
    trigger: string;
    mode: string;
    queuedAt: Date;
    startedAt: Date | null;
    finishedAt: Date | null;
    durationMs: number | null;
    errorMessage: string | null;
  }): PublicBookRun {
    return {
      id: run.id,
      bookId: run.bookId ?? "",
      status: run.status,
      trigger: run.trigger,
      mode: run.mode,
      queuedAt: run.queuedAt.toISOString(),
      startedAt: iso(run.startedAt),
      finishedAt: iso(run.finishedAt),
      durationMs: run.durationMs,
      errorMessage: run.errorMessage,
    };
  }

  async getBookRun(id: string): Promise<PublicBookRun> {
    const run = await this.prisma.run.findFirst({
      where: { id, deletedAt: null, book: { deletedAt: null, exposed: true } },
    });
    if (!run) throw new NotFoundException(`run ${id} not found`);
    return this.toPublicBookRun(run);
  }

  // ── Flows ─────────────────────────────────────────────────────────────

  private toPublicFlow(flow: {
    id: string;
    name: string;
    description: string | null;
    inputSchema: string;
    outputSchema: string | null;
    tags: string | null;
    updatedAt: Date;
  }): PublicFlow {
    return {
      id: flow.id,
      name: flow.name,
      description: flow.description,
      inputSchema: parseSpecs(flow.inputSchema),
      outputSchema: parseSchema(flow.outputSchema),
      tags: splitTags(flow.tags),
      updatedAt: flow.updatedAt.toISOString(),
    };
  }

  async listFlows(): Promise<{ items: PublicFlow[] }> {
    const flows = await this.prisma.flow.findMany({
      where: { deletedAt: null, exposed: true, enabled: true },
      orderBy: { name: "asc" },
      select: {
        id: true, name: true, description: true, inputSchema: true,
        outputSchema: true, tags: true, updatedAt: true,
      },
    });
    return { items: flows.map((flow) => this.toPublicFlow(flow)) };
  }

  private async exposedFlow(id: string) {
    const flow = await this.prisma.flow.findFirst({
      where: { id, deletedAt: null, exposed: true, enabled: true },
    });
    if (!flow) throw new NotFoundException(`flow ${id} not found`);
    return flow;
  }

  async getFlow(id: string): Promise<PublicFlow> {
    return this.toPublicFlow(await this.exposedFlow(id));
  }

  private toPublicFlowRun(run: {
    id: string;
    flowId: string;
    status: string;
    trigger: string;
    mode: string;
    queuedAt: Date | string;
    startedAt: Date | string | null;
    finishedAt: Date | string | null;
    durationMs: number | null;
    errorMessage: string | null;
    failedNodeId: string | null;
    graphSnapshot?: unknown;
    nodes?: ReadonlyArray<{
      nodeId: string;
      status: string;
      inputJson?: unknown;
      outputJson?: unknown;
      runId?: string | null;
      startedAt?: Date | string | null;
      iteration?: number | null;
    }>;
    pendingForm?: FlowPendingForm | null;
    pendingReview?: FlowPendingReview | null;
  }): PublicFlowRun {
    const outcome: BusinessOutcome | null = summarizeFlowRun({
      status: run.status,
      graphSnapshot: run.graphSnapshot,
      nodes: run.nodes ?? [],
    });
    return {
      id: run.id,
      flowId: run.flowId,
      status: run.status,
      trigger: run.trigger,
      mode: run.mode,
      queuedAt: iso(run.queuedAt)!,
      startedAt: iso(run.startedAt),
      finishedAt: iso(run.finishedAt),
      durationMs: run.durationMs,
      errorMessage: run.errorMessage,
      failedNodeId: run.failedNodeId,
      failedNodeLabel: failedNodeLabelFromGraph(run.graphSnapshot, run.failedNodeId),
      outcome,
      pendingForm: run.pendingForm ?? null,
      pendingReview: run.pendingReview ?? null,
    };
  }

  async runFlow(
    id: string,
    body: { params?: unknown; mode?: unknown; dedupeKey?: unknown } | undefined,
  ): Promise<PublicRunAccepted> {
    const flow = await this.exposedFlow(id);
    if (!flow.enabled) throw new BadRequestException(`flow "${flow.name}" is disabled`);
    const params = assertPlainParams(body?.params, "params");
    const mode = assertMode(body?.mode);
    const dedupeKey = assertDedupeKey(body?.dedupeKey);
    const result = await this.flows.triggerApi(flow.id, params, mode, dedupeKey);
    return {
      id: result.run.id,
      status: result.run.status,
      trigger: result.run.trigger,
      deduped: result.deduped,
    };
  }

  private async exposedFlowRun(id: string) {
    const run = await this.prisma.flowRun.findFirst({
      where: { id, deletedAt: null, flow: { deletedAt: null, exposed: true } },
      select: { id: true },
    });
    if (!run) throw new NotFoundException(`flow run ${id} not found`);
    return this.flows.getRun(id);
  }

  async getFlowRun(id: string): Promise<PublicFlowRun> {
    return this.toPublicFlowRun(await this.exposedFlowRun(id));
  }

  /** Cancel/resume are limited to runs started by the public API (and their
   *  API-origin resume chain); Console/schedule/subflow runs are internal. */
  private async publicControlledFlowRun(id: string) {
    const run = await this.exposedFlowRun(id);
    if (run.trigger !== "api") throw new NotFoundException(`flow run ${id} not found`);
    return run;
  }

  /** Cancel a live run and return its state plus cleanup completeness. When a
   *  node cleanup is still pending, `cancellation.complete` is false and the
   *  caller can retry cancel with the same id. */
  async cancelFlowRun(id: string): Promise<PublicFlowCancelResult> {
    await this.publicControlledFlowRun(id);
    try {
      const run = await this.flows.cancelRun(id);
      return {
        ...this.toPublicFlowRun(run),
        cancellation: { complete: true, retryable: false, error: null },
      };
    } catch (error) {
      if (!(error instanceof FlowCancellationIncompleteError)) throw error;
      const current = await this.flows.getRun(id);
      return {
        ...this.toPublicFlowRun(current),
        cancellation: {
          complete: false,
          retryable: true,
          error: current.errorMessage ?? error.message,
        },
      };
    }
  }

  /** Resume a failed API run into a new API-triggered child run. */
  async resumeFlowRun(id: string): Promise<PublicFlowRun> {
    await this.publicControlledFlowRun(id);
    const resumed = await this.flows.resumeRun(id, "api");
    const child = await this.prisma.flowRun.findFirst({
      where: { id: resumed.id, deletedAt: null, flow: { deletedAt: null, exposed: true } },
      select: { id: true },
    });
    if (!child) throw new NotFoundException(`flow run ${resumed.id} not found`);
    return this.toPublicFlowRun(await this.flows.getRun(resumed.id));
  }

  async getFlowForm(id: string): Promise<{ pending: boolean; form: FlowPendingForm | null }> {
    const run = await this.exposedFlowRun(id);
    return { pending: !!run.pendingForm, form: run.pendingForm ?? null };
  }

  async submitFlowForm(
    id: string,
    body: { nodeId?: unknown; values?: unknown } | undefined,
  ): Promise<PublicFlowRun> {
    const parent = await this.exposedFlowRun(id);
    const targetRunId = parent.pendingForm?.runId ?? id;
    const nodeId = typeof body?.nodeId === "string" && body.nodeId.trim()
      ? body.nodeId
      : parent.pendingForm?.nodeId;
    const values = assertPlainParams(body?.values, "values");
    const run = await this.flows.submitForm(targetRunId, nodeId, values);
    return this.toPublicFlowRun(targetRunId === id ? run : await this.flows.getRun(id));
  }

  async getFlowReview(id: string): Promise<{ pending: boolean; review: FlowPendingReview | null }> {
    const run = await this.exposedFlowRun(id);
    return { pending: !!run.pendingReview, review: run.pendingReview ?? null };
  }

  async submitFlowReview(
    id: string,
    body: { nodeId?: unknown; action?: unknown; document?: unknown; note?: unknown } | undefined,
  ): Promise<PublicFlowRun> {
    const parent = await this.exposedFlowRun(id);
    const targetRunId = parent.pendingReview?.runId ?? id;
    const nodeId = typeof body?.nodeId === "string" && body.nodeId.trim()
      ? body.nodeId
      : parent.pendingReview?.nodeId;
    const action = typeof body?.action === "string" ? body.action : "";
    const run = await this.flows.submitReview(targetRunId, nodeId, {
      action,
      ...(body && Object.prototype.hasOwnProperty.call(body, "document") ? { document: body.document } : {}),
      ...(body && Object.prototype.hasOwnProperty.call(body, "note") ? { note: body.note } : {}),
    });
    return this.toPublicFlowRun(targetRunId === id ? run : await this.flows.getRun(id));
  }

  // ── Schema records ────────────────────────────────────────────────────

  /** Only records owned by an exposed, live Book run or Flow run are visible.
   *  Artifacts of a book run are matched by `run:<id>:artifact:*`; manual
   *  records (source null), `file:` records and runs of unexposed resources are
   *  never returned. */
  private async visibleRecordSources(): Promise<{ runIds: Set<string>; flowRunIds: Set<string> }> {
    const [runs, flowRuns] = await Promise.all([
      this.prisma.run.findMany({
        where: { deletedAt: null, book: { deletedAt: null, exposed: true } },
        select: { id: true },
      }),
      this.prisma.flowRun.findMany({
        where: { deletedAt: null, flow: { deletedAt: null, exposed: true } },
        select: { id: true },
      }),
    ]);
    return {
      runIds: new Set(runs.map((run) => run.id)),
      flowRunIds: new Set(flowRuns.map((flowRun) => flowRun.id)),
    };
  }

  private sourceIsVisible(source: string | null, allowed: { runIds: Set<string>; flowRunIds: Set<string> }): boolean {
    if (!source) return false;
    const runMatch = /^run:([^:]+)(?::artifact:.*)?$/.exec(source);
    if (runMatch) return allowed.runIds.has(runMatch[1]);
    const flowMatch = /^flow:([^:]+)$/.exec(source);
    if (flowMatch) return allowed.flowRunIds.has(flowMatch[1]);
    return false;
  }

  private parseOffset(value: unknown, name: string, fallback: number, min: number, max: number): number {
    if (value === undefined || value === null || value === "") return fallback;
    const parsed = typeof value === "number" ? value : Number(value);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
      throw new BadRequestException(`${name} must be an integer between ${min} and ${max}`);
    }
    return parsed;
  }

  /** Express hands repeated query parameters over as arrays; a filter is one value. */
  private parseQueryString(value: unknown, name: string): string | undefined {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string") throw new BadRequestException(`${name} must be a single string`);
    return value;
  }

  private toPublicRecordSummary(row: {
    id: string;
    contentType: string;
    schemaName: string | null;
    schemaVersion: number | null;
    schemaErrors: string | null;
    data: string | null;
    fileName: string | null;
    bytes: number;
    source: string | null;
    createdAt: Date;
    updatedAt: Date;
  }): PublicSchemaRecordSummary {
    const preview = previewOf(row.data);
    return {
      id: row.id,
      contentType: row.contentType,
      schemaName: row.schemaName,
      schemaVersion: row.schemaVersion,
      schemaErrors: row.schemaErrors,
      bytes: row.bytes,
      source: row.source,
      fileName: row.fileName,
      dataPreview: preview ? { head: preview.head, truncated: preview.truncated } : null,
      contentUrl: `/api/v1/schema-records/${encodeURIComponent(row.id)}/content`,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async listSchemaRecords(query: {
    schemaName?: string;
    source?: string;
    sourcePrefix?: string;
    limit?: string;
    offset?: string;
  } = {}): Promise<PublicSchemaRecordList> {
    const limit = this.parseOffset(query.limit, "limit", 50, 1, MAX_PAGE_SIZE);
    const offset = this.parseOffset(query.offset, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
    const schemaName = this.parseQueryString(query.schemaName, "schemaName");
    const source = this.parseQueryString(query.source, "source");
    const sourcePrefix = this.parseQueryString(query.sourcePrefix, "sourcePrefix");
    const where: Record<string, unknown> = { deletedAt: null };
    if (schemaName) where.schemaName = schemaName;
    if (source) where.source = source;
    else if (sourcePrefix) where.source = { startsWith: sourcePrefix };

    const [allowed, rows] = await Promise.all([
      this.visibleRecordSources(),
      this.prisma.schemaRecord.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: {
          id: true, contentType: true, schemaName: true, schemaVersion: true,
          schemaErrors: true, data: true, fileName: true, bytes: true,
          source: true, createdAt: true, updatedAt: true,
        },
      }),
    ]);
    const visible = rows.filter((row) =>
      this.sourceIsVisible(row.source, allowed)
      && (!sourcePrefix || (row.source ?? "").startsWith(sourcePrefix)),
    );
    return {
      items: visible.slice(offset, offset + limit).map((row) => this.toPublicRecordSummary(row)),
      total: visible.length,
      limit,
      offset,
    };
  }

  private async visibleSchemaRecord(id: string) {
    const row = await this.prisma.schemaRecord.findFirst({ where: { id, deletedAt: null } });
    if (!row) throw new NotFoundException(`schema record ${id} not found`);
    const allowed = await this.visibleRecordSources();
    if (!this.sourceIsVisible(row.source, allowed)) throw new NotFoundException(`schema record ${id} not found`);
    return row;
  }

  async getSchemaRecord(id: string): Promise<PublicSchemaRecordDetail> {
    const row = await this.visibleSchemaRecord(id);
    const summary = this.toPublicRecordSummary(row);
    return { ...summary, data: row.data };
  }

  async readSchemaRecordContent(id: string): Promise<{ contentType: string; body: Buffer }> {
    const row = await this.visibleSchemaRecord(id);
    if (row.data !== null) return { contentType: row.contentType, body: Buffer.from(row.data, "utf8") };
    if (row.fileName) {
      const absolute = this.records.resolveStored(row.fileName);
      return { contentType: row.contentType, body: readFileSync(absolute) };
    }
    throw new NotFoundException(`schema record ${id} has no payload`);
  }
}
