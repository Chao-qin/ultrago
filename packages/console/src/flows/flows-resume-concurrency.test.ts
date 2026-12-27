import { test } from "node:test";
import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import { FlowsService } from "./flows.service.js";

function sharedStore() {
  const rows = new Map<string, Record<string, any>>();
  let sequence = 0;
  let childReads = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const stats = { createAttempts: 0, uniqueViolations: 0 };
  const graph = {
    nodes: [
      { id: "in", type: "flowInput", position: { x: 0, y: 0 }, config: { params: [] } },
      { id: "t", type: "transform", position: { x: 0, y: 0 }, config: { outputs: [] } },
    ],
    edges: [{ id: "e1", source: "in", sourceHandle: "p", target: "t", targetHandle: "input" }],
  };
  rows.set("parent-1", {
    id: "parent-1",
    flowId: "flow-1",
    flow: { name: "发布" },
    status: "failed",
    mode: "auto",
    paramsJson: "{}",
    graphSnapshot: JSON.stringify(graph),
    queuedAt: new Date("2026-12-26T00:00:00Z"),
    startedAt: new Date("2026-12-26T00:00:01Z"),
    finishedAt: new Date("2026-12-26T00:00:02Z"),
    durationMs: 1,
    errorMessage: null,
    failedNodeId: "t",
    trigger: "api",
    deletedAt: null,
    dedupeKey: "public:order-1",
    nodes: [
      { nodeId: "in", nodeType: "flowInput", status: "success", iteration: null, outputJson: "{}", deletedAt: null },
      { nodeId: "t", nodeType: "transform", status: "failed", iteration: null, outputJson: null, errorMessage: "boom", deletedAt: null },
    ],
  });
  const triggerMatches = (child: Record<string, any>, filter: unknown): boolean => {
    if (filter === undefined) return true;
    if (typeof filter === "string") return child.trigger === filter;
    if (filter && typeof filter === "object" && Array.isArray((filter as { in?: unknown[] }).in)) {
      return (filter as { in: unknown[] }).in.includes(child.trigger);
    }
    return false;
  };
  const prisma = {
    flow: {
      findFirst: async () => ({ id: "flow-1", name: "发布", enabled: true, deletedAt: null }),
    },
    flowRun: {
      findFirst: async ({ where }: { where: Record<string, any> }) => {
        if (where.parentFlowRunId !== undefined) {
          childReads++;
          // Both processes pass the pre-insert child check before either writes.
          if (childReads <= 2) {
            if (childReads === 2) release();
            await gate;
            return null;
          }
          return [...rows.values()].find((row) =>
            row.parentFlowRunId === where.parentFlowRunId
            && triggerMatches(row, where.trigger)
            && (where.deletedAt !== undefined || row.deletedAt == null)) ?? null;
        }
        if (where.id !== undefined) {
          const row = rows.get(String(where.id));
          if (!row || row.deletedAt != null) return null;
          return row;
        }
        return null;
      },
      create: async ({ data }: { data: Record<string, any> }) => {
        stats.createAttempts++;
        const duplicate = [...rows.values()].some((row) => row.flowId === data.flowId && row.dedupeKey === data.dedupeKey);
        if (duplicate) {
          stats.uniqueViolations++;
          throw new Prisma.PrismaClientKnownRequestError("duplicate key", { code: "P2002", clientVersion: "test" });
        }
        const id = typeof data.id === "string" ? data.id : `child-${++sequence}`;
        const row = { ...data, id, deletedAt: null, nodes: [] };
        rows.set(id, row);
        return row;
      },
    },
  };
  return { prisma, rows, stats };
}

test("two Console processes resuming the same failed run collapse via the stable dedupeKey", async () => {
  const store = sharedStore();
  const first = new FlowsService(store.prisma as never, undefined as never);
  const second = new FlowsService(store.prisma as never, undefined as never);

  const [a, b] = await Promise.all([
    first.resumeRun("parent-1", "api"),
    second.resumeRun("parent-1", "api"),
  ]);

  assert.equal(a.id, b.id);
  assert.equal(a.trigger, "api");
  assert.equal(a.dedupeKey, "resume:parent-1");
  assert.equal(store.stats.createAttempts, 2, "both processes raced to insert");
  assert.equal(store.stats.uniqueViolations, 1, "the unique index rejected the loser");
  const children = [...store.rows.values()].filter((row) => row.parentFlowRunId === "parent-1");
  assert.equal(children.length, 1, "only one resume child exists");
});
