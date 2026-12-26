import { test } from "node:test";
import assert from "node:assert/strict";
import { BadRequestException } from "@nestjs/common";
import { FlowsService } from "./flows.service.js";
import type { FlowGraph } from "@bcp/shared";

const graph: FlowGraph = {
  nodes: [
    { id: "in", type: "flowInput", position: { x: 0, y: 0 }, config: { params: [] } },
    {
      id: "ask",
      type: "form",
      position: { x: 0, y: 0 },
      label: "核对信息",
      config: {
        title: "请核对",
        description: "填写原因",
        fields: [
          { name: "reason", portId: "p1", required: true, schema: { type: "string", minLength: 2 } },
          { name: "count", required: false, schema: { type: "integer" } },
        ],
      },
    },
    { id: "out", type: "flowOutput", position: { x: 0, y: 0 }, label: "结果", config: { schema: { type: "string" } } },
  ],
  edges: [],
};

function fixture(runStatus = "paused") {
  const run: Record<string, any> = {
    id: "run-1",
    flowId: "flow-1",
    flow: { name: "流程" },
    parentFlowRunId: null,
    graphSnapshot: JSON.stringify(graph),
    trigger: "manual",
    mode: "auto",
    status: runStatus,
    paramsJson: "{}",
    errorMessage: null,
    failedNodeId: null,
    queuedAt: new Date("2026-12-26T00:00:00Z"),
    startedAt: new Date("2026-12-26T00:00:01Z"),
    finishedAt: null,
    durationMs: null,
    deletedAt: null,
    nodes: [
      {
        id: "node-ask",
        nodeId: "ask",
        nodeType: "form",
        iteration: null,
        status: runStatus === "paused" ? "running" : "success",
        runId: null,
        childFlowRunId: null,
        inputJson: "{}",
        outputJson: null,
        errorMessage: "等待人工填写表单",
        startedAt: new Date("2026-12-26T00:00:02Z"),
        finishedAt: null,
        durationMs: null,
        deletedAt: null,
      },
    ],
  };
  const nodeWrites: Array<Record<string, unknown>> = [];
  const runWrites: Array<Record<string, unknown>> = [];
  const prisma: Record<string, any> = {
    flowRun: {
      findFirst: async () => structuredClone(run),
      updateMany: async ({ data }: any) => {
        runWrites.push(data);
        if (run.status !== "paused") return { count: 0 };
        Object.assign(run, data);
        return { count: 1 };
      },
    },
    flowNodeRun: {
      updateMany: async ({ data }: any) => {
        const target = run.nodes.find((node: any) => node.id === "node-ask");
        if (!target || target.status !== "running") return { count: 0 };
        nodeWrites.push(data);
        Object.assign(target, data);
        return { count: 1 };
      },
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  const service = new FlowsService(prisma as never, null as never);
  return { service, run, nodeWrites, runWrites };
}

test("a paused run exposes its pending form with resolved fields", async () => {
  const { service } = fixture();
  const run = await service.getRun("run-1");
  assert.equal(run.status, "paused");
  assert.equal(run.pendingForm?.runId, "run-1", "direct form points at its own run");
  assert.equal(run.pendingForm?.nodeId, "ask");
  assert.equal(run.pendingForm?.title, "请核对");
  assert.deepEqual(run.pendingForm?.fields.map((field) => field.name), ["reason", "count"]);
  assert.equal(run.pendingForm?.fields[0].schemaRef, undefined);
});

test("submitting valid form values settles the node and resumes the paused run", async () => {
  const { service, run, nodeWrites, runWrites } = fixture();
  const updated = await service.submitForm("run-1", "ask", { reason: "确认", count: 2 });
  assert.equal(nodeWrites.length, 1);
  assert.equal(nodeWrites[0].status, "success");
  assert.deepEqual(JSON.parse(String(nodeWrites[0].outputJson)), { reason: "确认", count: 2 });
  assert.equal(runWrites[0].status, "running");
  assert.equal(run.status, "running");
  assert.equal(updated.pendingForm, null, "no pending form once the run is running again");
});

test("invalid or incomplete values reject before touching the database", async () => {
  const { service, nodeWrites, runWrites } = fixture();
  await assert.rejects(() => service.submitForm("run-1", "ask", { reason: "x" }), BadRequestException);
  await assert.rejects(() => service.submitForm("run-1", "ask", { reason: "ok", reason2: 1 }), BadRequestException);
  assert.deepEqual(nodeWrites, []);
  assert.deepEqual(runWrites, []);
});

test("a run that is not paused rejects form submission", async () => {
  const { service } = fixture("running");
  await assert.rejects(() => service.submitForm("run-1", "ask", { reason: "确认" }), /当前没有等待填写的表单/);
});

test("a paused parent surfaces its child form and submitting through the parent resumes the chain", async () => {
  const parentGraph: FlowGraph = {
    nodes: [{ id: "sub", type: "flow", position: { x: 0, y: 0 }, label: "子流程", config: { flowId: "flow-child" } }],
    edges: [],
  };
  const childGraph: FlowGraph = {
    nodes: [{
      id: "ask",
      type: "form",
      position: { x: 0, y: 0 },
      config: { title: "子表单", fields: [{ name: "reason", required: true, schema: { type: "string" } }] },
    }],
    edges: [],
  };
  const parent: Record<string, any> = {
    id: "parent", flowId: "flow-parent", flow: { name: "父流程" }, parentFlowRunId: null,
    graphSnapshot: JSON.stringify(parentGraph), trigger: "manual", mode: "auto", status: "paused",
    paramsJson: "{}", errorMessage: null, failedNodeId: null,
    queuedAt: new Date("2026-12-26T00:00:00Z"), startedAt: new Date("2026-12-26T00:00:01Z"),
    finishedAt: null, durationMs: null, deletedAt: null,
    nodes: [{
      id: "parent-node", nodeId: "sub", nodeType: "flow", iteration: null, status: "running",
      runId: null, childFlowRunId: "child", inputJson: "{}", outputJson: null,
      errorMessage: "等待子流程填写表单", startedAt: new Date("2026-12-26T00:00:02Z"),
      finishedAt: null, durationMs: null, deletedAt: null,
    }],
  };
  const child: Record<string, any> = {
    id: "child", flowId: "flow-child", flow: { name: "子流程" }, parentFlowRunId: "parent",
    graphSnapshot: JSON.stringify(childGraph), trigger: "flow", mode: "auto", status: "paused",
    paramsJson: "{}", errorMessage: null, failedNodeId: null,
    queuedAt: new Date("2026-12-26T00:00:00Z"), startedAt: new Date("2026-12-26T00:00:01Z"),
    finishedAt: null, durationMs: null, deletedAt: null,
    nodes: [{
      id: "child-node", nodeId: "ask", nodeType: "form", iteration: null, status: "running",
      runId: null, childFlowRunId: null, inputJson: "{}", outputJson: null,
      errorMessage: "等待人工填写表单", startedAt: new Date("2026-12-26T00:00:02Z"),
      finishedAt: null, durationMs: null, deletedAt: null,
    }],
  };
  const runs = [parent, child];
  const prisma: Record<string, any> = {
    flowRun: {
      findFirst: async ({ where }: any) => runs.find((run) => run.id === where.id) ?? null,
      findUnique: async ({ where }: any) => {
        const found = runs.find((run) => run.id === where.id);
        return found ? { id: found.id, status: found.status, parentFlowRunId: found.parentFlowRunId } : null;
      },
      updateMany: async ({ where, data }: any) => {
        const target = runs.find((run) => run.id === where.id && run.status === where.status);
        if (!target) return { count: 0 };
        Object.assign(target, data);
        return { count: 1 };
      },
    },
    flowNodeRun: {
      updateMany: async ({ where, data }: any) => {
        const target = child.nodes.find((node: any) => node.id === where.id && node.status === where.status);
        if (!target) return { count: 0 };
        Object.assign(target, data);
        return { count: 1 };
      },
      findFirst: async ({ where }: any) => {
        const target = runs.find((run) => run.id === where.flowRunId)
          ?.nodes.find((node: any) => node.nodeType === where.nodeType && node.status === where.status && node.childFlowRunId === where.childFlowRunId);
        return target ? { id: target.id } : null;
      },
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  const service = new FlowsService(prisma as never, null as never);
  const pending = await service.getRun("parent");
  assert.equal(pending.pendingForm?.runId, "child");
  assert.equal(pending.pendingForm?.nodeId, "ask");
  assert.equal(pending.pendingForm?.title, "子表单");

  const after = await service.submitForm("parent", undefined, { reason: "确认" });
  assert.equal(child.nodes[0].status, "success");
  assert.equal(child.status, "running");
  assert.equal(parent.status, "running");
  assert.equal(parent.nodes[0].status, "running", "the parent flow node remains running until the child finishes");
  assert.equal(after.pendingForm, null);
});

test("cancelling a paused child run resumes the paused parent waiting on it", async () => {
  const parentGraph: FlowGraph = {
    nodes: [{ id: "sub", type: "flow", position: { x: 0, y: 0 }, label: "子流程", config: { flowId: "flow-child" } }],
    edges: [],
  };
  const childGraph: FlowGraph = {
    nodes: [{
      id: "ask",
      type: "form",
      position: { x: 0, y: 0 },
      config: { fields: [{ name: "reason", required: true, schema: { type: "string" } }] },
    }],
    edges: [],
  };
  const parent: Record<string, any> = {
    id: "parent", flowId: "flow-parent", flow: { name: "父流程" }, parentFlowRunId: null,
    graphSnapshot: JSON.stringify(parentGraph), trigger: "manual", mode: "auto", status: "paused",
    paramsJson: "{}", errorMessage: null, failedNodeId: null,
    queuedAt: new Date("2026-12-26T00:00:00Z"), startedAt: new Date("2026-12-26T00:00:01Z"),
    finishedAt: null, durationMs: null, deletedAt: null,
    nodes: [{
      id: "parent-node", nodeId: "sub", nodeType: "flow", iteration: null, status: "running",
      runId: null, childFlowRunId: "child", inputJson: "{}", outputJson: null,
      errorMessage: "等待子流程填写表单", startedAt: new Date("2026-12-26T00:00:02Z"),
      finishedAt: null, durationMs: null, deletedAt: null,
    }],
  };
  const child: Record<string, any> = {
    id: "child", flowId: "flow-child", flow: { name: "子流程" }, parentFlowRunId: "parent",
    graphSnapshot: JSON.stringify(childGraph), trigger: "flow", mode: "auto", status: "paused",
    paramsJson: "{}", errorMessage: null, failedNodeId: null,
    queuedAt: new Date("2026-12-26T00:00:00Z"), startedAt: new Date("2026-12-26T00:00:01Z"),
    finishedAt: null, durationMs: null, deletedAt: null,
    nodes: [{
      id: "child-node", nodeId: "ask", nodeType: "form", iteration: null, status: "running",
      runId: null, childFlowRunId: null, inputJson: "{}", outputJson: null,
      errorMessage: "等待人工填写表单", startedAt: new Date("2026-12-26T00:00:02Z"),
      finishedAt: null, durationMs: null, deletedAt: null,
    }],
  };
  const runs = [parent, child];
  const prisma: Record<string, any> = {
    flowRun: {
      findFirst: async ({ where }: any) => runs.find((run) => run.id === where.id) ?? null,
      findUnique: async ({ where }: any) => {
        const found = runs.find((run) => run.id === where.id);
        return found ? { id: found.id, status: found.status, parentFlowRunId: found.parentFlowRunId } : null;
      },
      updateMany: async ({ where, data }: any) => {
        const target = runs.find((run) => run.id === where.id && run.status === where.status);
        if (!target) return { count: 0 };
        Object.assign(target, data);
        return { count: 1 };
      },
    },
    flowNodeRun: {
      findFirst: async ({ where }: any) => {
        const target = runs.find((run) => run.id === where.flowRunId)
          ?.nodes.find((node: any) => node.nodeType === where.nodeType && node.status === where.status && node.childFlowRunId === where.childFlowRunId);
        return target ? { id: target.id } : null;
      },
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  const service = new FlowsService(prisma as never, null as never);
  service.registerCancellationHandler(async () => { child.status = "cancelled"; });
  const cancelled = await service.cancelRun("child");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(parent.status, "running", "the parent resumes so its dispatcher can observe the cancelled child");
});

test("resuming an ancestor never unpauses a parent that is still waiting on its own form", async () => {
  const parent = { id: "parent", status: "paused", parentFlowRunId: null };
  const updates: unknown[] = [];
  const tx = {
    flowRun: {
      findUnique: async () => ({ ...parent }),
      updateMany: async (input: { data: Record<string, unknown> }) => {
        updates.push(input.data);
        Object.assign(parent, input.data);
        return { count: 1 };
      },
    },
    flowNodeRun: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => (
        where.nodeType === "form" ? { id: "own-form" } : { id: "waiting-flow" }
      ),
    },
  };
  const service = new FlowsService({} as never, null as never);
  await (service as unknown as {
    resumePausedAncestors(tx: unknown, childRunId: string, parentRunId: string | null): Promise<void>;
  }).resumePausedAncestors(tx, "child", "parent");
  assert.equal(parent.status, "paused");
  assert.deepEqual(updates, []);
});
