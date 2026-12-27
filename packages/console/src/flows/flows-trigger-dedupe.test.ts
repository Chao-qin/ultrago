import { test } from "node:test";
import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import { FlowsService } from "./flows.service.js";

function harness(options: { race?: boolean; existingStatus?: string } = {}) {
  const flows = new Map([
    ["flow-1", { id: "flow-1", name: "发布", enabled: true, deletedAt: null, graphJson: '{"nodes":[],"edges":[]}' }],
    ["flow-2", { id: "flow-2", name: "采集", enabled: true, deletedAt: null, graphJson: '{"nodes":[],"edges":[]}' }],
  ]);
  const rows = new Map<string, Record<string, unknown>>();
  let sequence = 0;
  let dedupeReads = 0;
  const prisma = {
    flow: {
      findFirst: async ({ where }: { where: { id: string } }) => flows.get(where.id) ?? null,
    },
    schemaRecord: {
      findMany: async () => [],
    },
    flowRun: {
      findFirst: async ({ where }: { where: { flowId?: string; dedupeKey?: string; parentFlowRunId?: string } }) => {
        if (where.flowId !== undefined && where.dedupeKey !== undefined) {
          dedupeReads++;
          if (options.race && dedupeReads === 1) return null;
          return [...rows.values()].find((row) => row.flowId === where.flowId && row.dedupeKey === where.dedupeKey) ?? null;
        }
        if (where.parentFlowRunId !== undefined) return null;
        return null;
      },
      findUnique: async ({ where }: { where: { id: string } }) => rows.get(where.id) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const id = typeof data.id === "string" ? data.id : `run-${++sequence}`;
        const duplicate = [...rows.values()].some((row) => row.flowId === data.flowId && row.dedupeKey === data.dedupeKey);
        if (duplicate) {
          throw new Prisma.PrismaClientKnownRequestError("duplicate key", { code: "P2002", clientVersion: "test" });
        }
        const row = {
          ...data,
          id,
          status: options.existingStatus && rows.size === 0 ? options.existingStatus : (data.status ?? "pending"),
          queuedAt: new Date(),
          nodes: [],
        };
        rows.set(id, row);
        return row;
      },
    },
  };
  return { svc: new FlowsService(prisma as never, undefined as never), rows };
}

test("triggerApi collapses retries that share a dedupeKey onto the first run", async () => {
  const { svc, rows } = harness();
  const first = await svc.triggerApi("flow-1", {}, "auto", "aop-order-42");
  const second = await svc.triggerApi("flow-1", {}, "auto", "aop-order-42");

  assert.equal(first.deduped, false);
  assert.equal(second.deduped, true);
  assert.equal(second.run.id, first.run.id);
  assert.equal(rows.size, 1);
  assert.equal([...rows.values()][0].trigger, "api");
  assert.equal([...rows.values()][0].dedupeKey, "aop-order-42");
});

test("a terminal run still owns its dedupeKey rather than letting a retry start over", async () => {
  const { svc, rows } = harness();
  const first = await svc.triggerApi("flow-1", {}, "auto", "aop-order-42");
  rows.get(first.run.id as string)!.status = "failed";
  const retry = await svc.triggerApi("flow-1", {}, "auto", "aop-order-42");
  assert.equal(retry.deduped, true);
  assert.equal(retry.run.id, first.run.id);
  assert.equal(rows.size, 1, "resume is the explicit path, not reusing an idempotency key");
});

test("the same dedupeKey on another flow is independent", async () => {
  const { svc, rows } = harness();
  const a = await svc.triggerApi("flow-1", {}, "auto", "shared-key");
  const b = await svc.triggerApi("flow-2", {}, "auto", "shared-key");
  assert.notEqual(a.run.id, b.run.id);
  assert.equal(rows.size, 2);
});

test("calls without a dedupeKey never collapse onto each other", async () => {
  const { svc, rows } = harness();
  const a = await svc.triggerApi("flow-1", {}, "auto");
  const b = await svc.triggerApi("flow-1", {}, "auto");
  assert.notEqual(a.run.id, b.run.id);
  assert.equal(a.deduped, false);
  assert.equal(b.deduped, false);
  assert.equal(rows.size, 2);
});

test("a racing retry that loses the unique-index insert returns the winner", async () => {
  const { svc, rows } = harness({ race: true });
  const first = await svc.triggerApi("flow-1", {}, "auto", "race-key");
  const second = await svc.triggerApi("flow-1", {}, "auto", "race-key");
  assert.equal(first.deduped, false);
  assert.equal(second.deduped, true);
  assert.equal(second.run.id, first.run.id);
  assert.equal(rows.size, 1);
});

test("a blank dedupeKey is rejected rather than occupying an empty global key", async () => {
  const { svc, rows } = harness();
  await assert.rejects(() => svc.triggerApi("flow-1", {}, "auto", "   "), /dedupeKey must be a non-empty string/);
  await assert.rejects(() => svc.triggerApi("flow-1", {}, "auto", ""), /dedupeKey must be a non-empty string/);
  assert.equal(rows.size, 0);
});
