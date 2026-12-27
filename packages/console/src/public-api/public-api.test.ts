import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { GUARDS_METADATA } from "@nestjs/common/constants";
import { PublicApiService } from "./public-api.service.js";
import { PublicApiGuard } from "./public-api.guard.js";
import { PublicApiKeysController } from "./public-api.controller.js";
import { LoopbackGuard } from "../settings/loopback.guard.js";
import { RecordsService } from "../records/records.service.js";
import { FlowCancellationIncompleteError } from "../flows/flow-cancellation.js";

function matches(row: Record<string, unknown>, where: Record<string, unknown> = {}): boolean {
  return Object.entries(where).every(([key, expected]) => {
    const actual = row[key];
    if (expected && typeof expected === "object" && !(expected instanceof Date) && !Array.isArray(expected)) {
      const filter = expected as Record<string, unknown>;
      if ("startsWith" in filter) return typeof actual === "string" && actual.startsWith(String(filter.startsWith));
      return matches((actual && typeof actual === "object" ? actual : {}) as Record<string, unknown>, filter);
    }
    return actual === expected;
  });
}

function setup(seed: {
  books?: Array<Record<string, unknown>>;
  runs?: Array<Record<string, unknown>>;
  flows?: Array<Record<string, unknown>>;
  flowRuns?: Array<Record<string, unknown>>;
  schemaRecords?: Array<Record<string, unknown>>;
} = {}, records: RecordsService = new RecordsService(), behavior: { cancelIncomplete?: string[] } = {}) {
  const keys: Array<Record<string, unknown>> = [];
  const books = seed.books ?? [];
  const runs = seed.runs ?? [];
  const flows = seed.flows ?? [];
  const flowRuns = seed.flowRuns ?? [];
  const schemaRecords = seed.schemaRecords ?? [];
  let keyCounter = 0;
  const calls = {
    triggerApi: [] as Array<Record<string, unknown>>,
    triggerFlow: [] as unknown[][],
    submitForm: [] as unknown[][],
    resumeFlow: [] as unknown[][],
    keyUpdates: 0,
  };
  const prisma = {
    publicApiKey: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `key${++keyCounter}`, createdAt: new Date("2026-12-26T00:00:00Z"), lastUsedAt: null, revokedAt: null, ...data };
        keys.push(row);
        return row;
      },
      findUnique: async ({ where }: { where: Record<string, unknown> }) => keys.find((row) => matches(row, where)) ?? null,
      findMany: async () => [...keys].reverse(),
      update: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        calls.keyUpdates += 1;
        const row = keys.find((candidate) => matches(candidate, where));
        if (!row) throw new Error("missing key");
        Object.assign(row, data);
        return row;
      },
    },
    book: {
      findMany: async ({ where }: { where?: Record<string, unknown> } = {}) => books.filter((row) => matches(row, where)),
      findFirst: async ({ where }: { where?: Record<string, unknown> } = {}) => books.find((row) => matches(row, where)) ?? null,
    },
    run: {
      findMany: async ({ where }: { where?: Record<string, unknown> } = {}) => runs.filter((row) => matches(row, where)),
      findFirst: async ({ where }: { where?: Record<string, unknown> } = {}) => runs.find((row) => matches(row, where)) ?? null,
    },
    flow: {
      findMany: async ({ where }: { where?: Record<string, unknown> } = {}) => flows.filter((row) => matches(row, where)),
      findFirst: async ({ where }: { where?: Record<string, unknown> } = {}) => flows.find((row) => matches(row, where)) ?? null,
    },
    flowRun: {
      findMany: async ({ where }: { where?: Record<string, unknown> } = {}) => flowRuns.filter((row) => matches(row, where)),
      findFirst: async ({ where }: { where?: Record<string, unknown> } = {}) => flowRuns.find((row) => matches(row, where)) ?? null,
    },
    schemaRecord: {
      findMany: async ({ where }: { where?: Record<string, unknown> } = {}) => schemaRecords.filter((row) => matches(row, where)),
      findFirst: async ({ where }: { where?: Record<string, unknown> } = {}) => schemaRecords.find((row) => matches(row, where)) ?? null,
    },
  };
  const runsService = {
    triggerApi: async (input: Record<string, unknown>) => {
      calls.triggerApi.push(input);
      return {
        run: {
          id: "run-1",
          bookId: input.bookId,
          status: "pending",
          trigger: "api",
          mode: input.mode ?? "auto",
          queuedAt: new Date("2026-12-26T00:00:00Z"),
          dedupeKey: null,
        },
        queued: false,
        position: 0,
        deduped: false,
      };
    },
  };
  const pendingForm = {
    runId: "flow-run-1",
    nodeId: "form-1",
    label: "表单",
    title: "填写信息",
    description: "请填写",
    iteration: null,
    fields: [{ name: "reason", required: true, schema: { type: "string" } }],
  };
  const flowRunById = new Map(flowRuns.map((row) => [String(row.id), row]));
  const flowsService = {
    triggerApi: async (...args: unknown[]) => {
      calls.triggerFlow.push(args);
      return {
        run: { id: "flow-run-1", status: "pending", trigger: "api" },
        deduped: args[3] !== undefined,
      };
    },
    getRun: async (id: string) => {
      const seeded = flowRunById.get(id) ?? {};
      return {
        id,
        flowId: "flow-1",
        status: "paused",
        trigger: "api",
        mode: "auto",
        queuedAt: new Date("2026-12-26T00:00:00Z"),
        startedAt: new Date("2026-12-26T00:00:01Z"),
        finishedAt: null,
        durationMs: null,
        errorMessage: null,
        failedNodeId: null,
        ...seeded,
        pendingForm: id === "parent-run"
          ? { ...pendingForm, runId: "child-run", nodeId: "child-form" }
          : pendingForm,
      };
    },
    cancelRun: async (id: string) => {
      if (behavior.cancelIncomplete?.includes(id)) {
        const seeded = flowRunById.get(id);
        if (seeded) Object.assign(seeded, { status: "cancelled", errorMessage: "取消未完成：book busy" });
        throw new FlowCancellationIncompleteError(["book busy"]);
      }
      return {
        ...(await flowsService.getRun(id)),
        status: "cancelled",
      };
    },
    resumeRun: async (id: string, trigger: "manual" | "api" = "manual") => {
      calls.resumeFlow.push([id, trigger]);
      const seeded = flowRunById.get(id);
      if (seeded && seeded.status !== "failed") {
        throw new BadRequestException(`flow run ${id} is ${String(seeded.status)} — 只有失败的运行可以续跑`);
      }
      return { id: "flow-run-child", status: "pending", trigger };
    },
    submitForm: async (...args: unknown[]) => {
      calls.submitForm.push(args);
      return {
        id: args[0],
        flowId: "flow-1",
        status: "running",
        trigger: "api",
        mode: "auto",
        queuedAt: new Date("2026-12-26T00:00:00Z"),
        startedAt: new Date("2026-12-26T00:00:01Z"),
        finishedAt: null,
        durationMs: null,
        errorMessage: null,
        failedNodeId: null,
        pendingForm: null,
      };
    },
  };
  const api = new PublicApiService(prisma as never, runsService as never, flowsService as never, records);
  return { api, keys, calls };
}

const BOOK = {
  id: "book-1", name: "采集", description: "desc", goal: "goal",
  paramSchema: JSON.stringify([{ name: "url", required: true, schema: { type: "string" } }]),
  outputSchema: JSON.stringify({ type: "object", properties: { ok: { type: "boolean" } } }),
  tags: "Ops,  daily", updatedAt: new Date("2026-12-26T00:00:00Z"),
  enabled: true, exposed: true, deletedAt: null, paramSchemaRef: null,
};

const FLOW = {
  id: "flow-1", name: "发布流程", description: "flow desc",
  inputSchema: JSON.stringify([{ name: "sku", required: true, schema: { type: "string" } }]),
  outputSchema: JSON.stringify({ type: "object", properties: { done: { type: "boolean" } } }),
  tags: null, updatedAt: new Date("2026-12-26T00:00:00Z"),
  enabled: true, exposed: true, deletedAt: null,
};

test("the public API guard rejects missing/invalid keys and admits a live one", async () => {
  let seen: string | undefined;
  const api = { authenticate: async (authorization: string | undefined) => (seen = authorization) === "Bearer ok" ? { id: "k1" } : null };
  const guard = new PublicApiGuard(api as never);
  const ctx = (authorization?: string) => ({
    switchToHttp: () => ({ getRequest: () => ({ headers: { authorization } }) }),
  }) as never;
  assert.equal(await guard.canActivate(ctx("Bearer ok")), true);
  assert.equal(seen, "Bearer ok");
  await assert.rejects(() => guard.canActivate(ctx()), /Unauthorized|missing or invalid/);
  await assert.rejects(() => guard.canActivate(ctx("Bearer no")), /Unauthorized|missing or invalid/);
});

test("API key management is restricted to loopback callers", () => {
  const guards = Reflect.getMetadata(GUARDS_METADATA, PublicApiKeysController) as unknown[] | undefined;
  assert.ok(guards?.includes(LoopbackGuard), "key minting/revocation must sit behind LoopbackGuard");
});

test("API keys are stored hashed, shown once, authenticated by bearer, and revoked softly", async () => {
  const { api, keys, calls } = setup();
  const created = await api.createKey("外部系统");
  assert.match(created.plaintext, /^bcp_pub_/);
  assert.equal(created.prefix, created.plaintext.slice(0, "bcp_pub_".length + 6));
  assert.equal((created as unknown as Record<string, unknown>).keyHash, undefined, "response must not leak the hash");
  assert.notEqual(keys[0].keyHash, created.plaintext, "only the hash is persisted");
  assert.equal(await api.authenticate(undefined), null);
  assert.equal(await api.authenticate("Bearer bcp_pub_wrong"), null);
  assert.equal((await api.authenticate(`Bearer ${created.plaintext}`))?.id, created.id);
  assert.equal(calls.keyUpdates, 1, "first use persists lastUsedAt once");
  await api.authenticate(`Bearer ${created.plaintext}`);
  await api.authenticate(`Bearer ${created.plaintext}`);
  assert.equal(calls.keyUpdates, 1, "repeated calls inside the throttle window must not write SQLite again");
  const listed = await api.listKeys();
  assert.equal(listed.length, 1);
  assert.equal((listed[0] as unknown as Record<string, unknown>).plaintext, undefined);
  const revoked = await api.revokeKey(created.id);
  assert.ok(revoked.revokedAt);
  assert.equal(await api.authenticate(`Bearer ${created.plaintext}`), null, "revoked keys stop working immediately");
  await assert.rejects(() => api.revokeKey("missing"), NotFoundException);
  await assert.rejects(() => api.createKey("   "), BadRequestException);
});

test("public book endpoints only see live, enabled, exposed books and trigger with api provenance", async () => {
  const { api, calls } = setup({
    books: [
      BOOK,
      { ...BOOK, id: "book-hidden", name: "隐藏", exposed: false },
      { ...BOOK, id: "book-disabled", name: "停用", enabled: false },
      { ...BOOK, id: "book-deleted", name: "已删", deletedAt: new Date() },
    ],
    runs: [
      { id: "run-1", bookId: "book-1", status: "success", trigger: "api", mode: "auto", queuedAt: new Date("2026-12-26T00:00:00Z"), startedAt: null, finishedAt: null, durationMs: 5, errorMessage: null, deletedAt: null, book: { exposed: true, deletedAt: null } },
      { id: "run-hidden", bookId: "book-hidden", status: "success", trigger: "api", mode: "auto", queuedAt: new Date("2026-12-26T00:00:00Z"), startedAt: null, finishedAt: null, durationMs: 5, errorMessage: null, deletedAt: null, book: { exposed: false, deletedAt: null } },
    ],
  });
  const listed = await api.listBooks();
  assert.deepEqual(listed.items.map((book) => book.id), ["book-1"]);
  assert.deepEqual(listed.items[0].inputSchema.map((spec) => spec.name), ["url"]);
  assert.deepEqual(listed.items[0].tags, ["ops", "daily"]);
  await assert.rejects(() => api.getBook("book-hidden"), NotFoundException);
  const accepted = await api.runBook("book-1", { params: { url: "https://example.com" }, mode: "assisted", dedupeKey: "k1" });
  assert.equal(accepted.id, "run-1");
  assert.equal(accepted.trigger, "api");
  assert.deepEqual(calls.triggerApi, [{ bookId: "book-1", params: { url: "https://example.com" }, mode: "assisted", dedupeKey: "k1" }]);
  await assert.rejects(() => api.runBook("book-hidden", { params: {} }), NotFoundException);
  await assert.rejects(() => api.runBook("book-1", { params: [] }), BadRequestException);
  await assert.rejects(() => api.runBook("book-1", { params: {}, mode: "turbo" }), BadRequestException);
  const run = await api.getBookRun("run-1");
  assert.equal(run.status, "success");
  await assert.rejects(() => api.getBookRun("run-hidden"), NotFoundException);
});

test("public flow endpoints list exposed flows, trigger with api provenance, and expose pending forms", async () => {
  const { api, calls } = setup({
    flows: [FLOW, { ...FLOW, id: "flow-hidden", exposed: false }],
    flowRuns: [
      { id: "flow-run-1", flowId: "flow-1", deletedAt: null, flow: { deletedAt: null, exposed: true } },
      { id: "flow-run-hidden", flowId: "flow-hidden", deletedAt: null, flow: { deletedAt: null, exposed: false } },
    ],
  });
  const listed = await api.listFlows();
  assert.deepEqual(listed.items.map((flow) => flow.id), ["flow-1"]);
  assert.deepEqual(listed.items[0].outputSchema, { type: "object", properties: { done: { type: "boolean" } } });
  await assert.rejects(() => api.getFlow("flow-hidden"), NotFoundException);
  const accepted = await api.runFlow("flow-1", { params: { sku: "A1" }, mode: "auto" });
  assert.deepEqual(accepted, { id: "flow-run-1", status: "pending", trigger: "api", deduped: false });
  assert.deepEqual(calls.triggerFlow, [["flow-1", { sku: "A1" }, "auto", undefined]]);
  const deduped = await api.runFlow("flow-1", { params: { sku: "A1" }, dedupeKey: "order-42" });
  assert.equal(deduped.deduped, true);
  assert.deepEqual(calls.triggerFlow[1], ["flow-1", { sku: "A1" }, undefined, "order-42"]);
  await assert.rejects(() => api.runFlow("flow-1", { params: {}, dedupeKey: "   " }), BadRequestException);
  await assert.rejects(() => api.runFlow("flow-1", { params: {}, dedupeKey: 42 }), BadRequestException);
  await assert.rejects(() => api.runFlow("flow-hidden", { params: {} }), NotFoundException);

  const run = await api.getFlowRun("flow-run-1");
  assert.equal(run.status, "paused");
  assert.equal(run.outcome, null);
  assert.equal(run.failedNodeLabel, null);
  assert.equal(run.pendingForm?.nodeId, "form-1");
  assert.deepEqual(await api.getFlowForm("flow-run-1"), {
    pending: true,
    form: run.pendingForm,
  });
  await assert.rejects(() => api.getFlowRun("flow-run-hidden"), NotFoundException);

  const submitted = await api.submitFlowForm("flow-run-1", { nodeId: "form-1", values: { reason: "确认" } });
  assert.equal(submitted.status, "running");
  assert.deepEqual(calls.submitForm, [["flow-run-1", "form-1", { reason: "确认" }]]);
  await assert.rejects(() => api.submitFlowForm("flow-run-hidden", { values: {} }), NotFoundException);
  await assert.rejects(() => api.submitFlowForm("flow-run-1", { values: [] }), BadRequestException);

  // A paused parent whose pendingForm targets a descendant child run must route
  // the submission to that child (and use the child's node id by default).
  const { api: subflowApi, calls: subflowCalls } = setup({
    flowRuns: [{ id: "parent-run", flowId: "flow-1", deletedAt: null, flow: { deletedAt: null, exposed: true } }],
  });
  const parent = await subflowApi.getFlowRun("parent-run");
  assert.equal(parent.pendingForm?.runId, "child-run");
  await subflowApi.submitFlowForm("parent-run", { values: { reason: "确认" } });
  assert.deepEqual(subflowCalls.submitForm, [["child-run", "child-form", { reason: "确认" }]]);
});

test("public flow runs expose the final business outcome and failed node label", async () => {
  const outcomeSchema = {
    type: "object", "x-bcp-business-outcome": true,
    required: ["status", "reason", "missingRequired"],
    properties: {
      status: { type: "string" }, reason: { type: "string" }, missingRequired: { type: "array" },
    },
  };
  const { api } = setup({
    flows: [FLOW],
    flowRuns: [
      {
        id: "flow-run-success", flowId: "flow-1", deletedAt: null, status: "success",
        flow: { deletedAt: null, exposed: true },
        graphSnapshot: JSON.stringify({ nodes: [{ id: "done", type: "flowOutput", config: { portId: "flowOutput-done", schema: outcomeSchema } }], edges: [] }),
        nodes: [{
          nodeId: "done", status: "success", iteration: null, runId: null, startedAt: new Date("2026-12-26T00:00:01Z"),
          outputJson: JSON.stringify({ value: {
            status: "draft_saved", label: "已存草稿", level: "success", reason: "保存到草稿箱",
            missingRequired: [], resourceId: "3861911316549730594", receiptUrl: "https://fxg.jinritemai.com/ffa/g/draft",
          } }),
        }],
      },
      {
        id: "flow-run-failed", flowId: "flow-1", deletedAt: null, status: "failed", failedNodeId: "publish-step",
        errorMessage: "browser closed",
        flow: { deletedAt: null, exposed: true },
        graphSnapshot: JSON.stringify({ nodes: [{ id: "publish-step", type: "book", label: "发布商品", config: {} }], edges: [] }),
        nodes: [{ nodeId: "publish-step", status: "failed", iteration: null, runId: null, startedAt: new Date("2026-12-26T00:00:01Z"), outputJson: null }],
      },
    ],
  });

  const succeeded = await api.getFlowRun("flow-run-success");
  assert.equal(succeeded.failedNodeLabel, null);
  assert.deepEqual(succeeded.outcome, {
    status: "draft_saved", label: "已存草稿", level: "success", reason: "保存到草稿箱",
    missingRequired: [], resourceId: "3861911316549730594",
    receiptUrl: "https://fxg.jinritemai.com/ffa/g/draft", nodeId: "done",
  });

  const failed = await api.getFlowRun("flow-run-failed");
  assert.equal(failed.status, "failed");
  assert.equal(failed.failedNodeId, "publish-step");
  assert.equal(failed.failedNodeLabel, "发布商品");
  assert.equal(failed.errorMessage, "browser closed");
  assert.equal(failed.outcome, null);
});

test("public cancel/resume only control API-triggered runs and report cancellation completeness", async () => {
  const { api, calls } = setup({
    flows: [FLOW],
    flowRuns: [
      { id: "flow-run-live", flowId: "flow-1", deletedAt: null, status: "running", trigger: "api", flow: { deletedAt: null, exposed: true } },
      { id: "flow-run-failed", flowId: "flow-1", deletedAt: null, status: "failed", trigger: "api", flow: { deletedAt: null, exposed: true } },
      { id: "flow-run-child", flowId: "flow-1", deletedAt: null, status: "pending", trigger: "api", flow: { deletedAt: null, exposed: true } },
      { id: "flow-run-cancelled", flowId: "flow-1", deletedAt: null, status: "cancelled", trigger: "api", flow: { deletedAt: null, exposed: true } },
      { id: "flow-run-internal", flowId: "flow-1", deletedAt: null, status: "failed", trigger: "schedule", flow: { deletedAt: null, exposed: true } },
      { id: "flow-run-hidden", flowId: "flow-1", deletedAt: null, status: "running", trigger: "api", flow: { deletedAt: null, exposed: false } },
    ],
  });

  const cancelled = await api.cancelFlowRun("flow-run-live");
  assert.equal(cancelled.id, "flow-run-live");
  assert.equal(cancelled.status, "cancelled");
  assert.deepEqual(cancelled.cancellation, { complete: true, retryable: false, error: null });
  await assert.rejects(() => api.cancelFlowRun("flow-run-hidden"), NotFoundException);
  await assert.rejects(() => api.cancelFlowRun("flow-run-internal"), NotFoundException);

  const resumed = await api.resumeFlowRun("flow-run-failed");
  assert.equal(resumed.id, "flow-run-child");
  assert.equal(resumed.status, "pending");
  assert.equal(resumed.trigger, "api");
  assert.deepEqual(calls.resumeFlow, [["flow-run-failed", "api"]]);
  await assert.rejects(() => api.resumeFlowRun("flow-run-cancelled"), /只有失败的运行可以续跑/);
  await assert.rejects(() => api.resumeFlowRun("flow-run-hidden"), NotFoundException);
  await assert.rejects(() => api.resumeFlowRun("flow-run-internal"), NotFoundException);

  const incomplete = setup({
    flows: [FLOW],
    flowRuns: [
      { id: "flow-run-stuck", flowId: "flow-1", deletedAt: null, status: "running", trigger: "api", flow: { deletedAt: null, exposed: true } },
    ],
  }, new RecordsService(), { cancelIncomplete: ["flow-run-stuck"] });
  const partial = await incomplete.api.cancelFlowRun("flow-run-stuck");
  assert.equal(partial.status, "cancelled");
  assert.equal(partial.errorMessage, "取消未完成：book busy");
  assert.deepEqual(partial.cancellation, {
    complete: false,
    retryable: true,
    error: "取消未完成：book busy",
  });
});

test("public schema-record endpoints expose only records owned by exposed book/flow runs", async () => {
  const base = {
    contentType: "application/json", schemaVersion: 1, schemaErrors: null, fileName: null,
    deletedAt: null, createdAt: new Date("2026-12-26T00:00:00Z"), updatedAt: new Date("2026-12-26T00:00:00Z"),
  };
  const temp = mkdtempSync(path.join(tmpdir(), "bcp-public-records-"));
  const file = path.join(temp, "payload.txt");
  writeFileSync(file, "file-payload");
  try {
    const records = { resolveStored: (name: string) => (name === "stored.txt" ? file : path.join(temp, "missing")) } as unknown as RecordsService;
    const { api } = setup({
      runs: [
        { id: "run-1", deletedAt: null, book: { deletedAt: null, exposed: true } },
        { id: "run-2", deletedAt: null, book: { deletedAt: null, exposed: true } },
        { id: "run-hidden", deletedAt: null, book: { deletedAt: null, exposed: false } },
      ],
      flowRuns: [
        { id: "flow-run-1", deletedAt: null, flow: { deletedAt: null, exposed: true } },
        { id: "flow-run-hidden", deletedAt: null, flow: { deletedAt: null, exposed: false } },
      ],
      schemaRecords: [
        { ...base, id: "rec-run", schemaName: "product", data: JSON.stringify({ ok: true }), bytes: 11, source: "run:run-1" },
        { ...base, id: "rec-run-2", schemaName: "product", data: JSON.stringify({ ok: "two" }), bytes: 14, source: "run:run-2" },
        { ...base, id: "rec-art", schemaName: null, data: "artifact", bytes: 8, source: "run:run-1:artifact:out.txt" },
        { ...base, id: "rec-file", schemaName: null, contentType: "text/plain", data: null, fileName: "stored.txt", bytes: 12, source: "run:run-1" },
        { ...base, id: "rec-flow", schemaName: "flow-out", data: JSON.stringify({ done: true }), bytes: 11, source: "flow:flow-run-1" },
        { ...base, id: "rec-hidden-run", data: "{}", bytes: 2, source: "run:run-hidden" },
        { ...base, id: "rec-hidden-flow", data: "{}", bytes: 2, source: "flow:flow-run-hidden" },
        { ...base, id: "rec-file-source", data: "{}", bytes: 2, source: "file:reports/x.json" },
        { ...base, id: "rec-manual", data: "{}", bytes: 2, source: null },
      ],
    }, records);
    const listed = await api.listSchemaRecords();
    assert.deepEqual(listed.items.map((row) => row.id).sort(), ["rec-art", "rec-file", "rec-flow", "rec-run", "rec-run-2"]);
    assert.equal(listed.total, 5);
    assert.equal(listed.limit, 50);
    assert.equal(listed.offset, 0);
    assert.equal(listed.items.find((row) => row.id === "rec-run")?.contentUrl, "/api/v1/schema-records/rec-run/content");
    assert.deepEqual(listed.items.find((row) => row.id === "rec-run")?.dataPreview, { head: '{"ok":true}', truncated: false });

    const paged = await api.listSchemaRecords({ sourcePrefix: "run:run-1", limit: "1", offset: "1" });
    assert.equal(paged.total, 3, "run product + artifact + file all share the run prefix");
    assert.equal(paged.items.length, 1);
    const byName = await api.listSchemaRecords({ schemaName: "flow-out" });
    assert.deepEqual(byName.items.map((row) => row.id), ["rec-flow"]);
    const exact = await api.listSchemaRecords({ source: "run:run-1:artifact:out.txt" });
    assert.deepEqual(exact.items.map((row) => row.id), ["rec-art"]);

    const detail = await api.getSchemaRecord("rec-run");
    assert.equal(detail.data, JSON.stringify({ ok: true }));
    assert.equal(detail.contentUrl, "/api/v1/schema-records/rec-run/content");
    await assert.rejects(() => api.getSchemaRecord("rec-hidden-run"), NotFoundException);
    await assert.rejects(() => api.getSchemaRecord("rec-hidden-flow"), NotFoundException);
    await assert.rejects(() => api.getSchemaRecord("rec-file-source"), NotFoundException);
    await assert.rejects(() => api.getSchemaRecord("rec-manual"), NotFoundException);

    const inline = await api.readSchemaRecordContent("rec-run");
    assert.equal(inline.contentType, "application/json");
    assert.equal(inline.body.toString("utf8"), JSON.stringify({ ok: true }));
    const fileContent = await api.readSchemaRecordContent("rec-file");
    assert.equal(fileContent.contentType, "text/plain");
    assert.equal(fileContent.body.toString("utf8"), "file-payload");
    await assert.rejects(() => api.readSchemaRecordContent("rec-hidden-run"), NotFoundException);
    await assert.rejects(() => api.listSchemaRecords({ limit: "0" }), BadRequestException);
    await assert.rejects(() => api.listSchemaRecords({ offset: "-1" }), BadRequestException);
    await assert.rejects(
      () => api.listSchemaRecords({ schemaName: ["product", "other"] as unknown as string }),
      BadRequestException,
      "repeated query parameters must not reach Prisma as an array",
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
