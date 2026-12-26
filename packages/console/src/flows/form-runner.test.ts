import { test } from "node:test";
import assert from "node:assert/strict";
import { FlowRunnerService } from "./flow-runner.service.js";

test("a form node pauses its flow run and marks the node as waiting for input", async () => {
  const runWrites: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = [];
  const nodeWrites: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = [];
  const prisma = {
    flowRun: {
      updateMany: async (input: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        runWrites.push(input);
        return { count: 1 };
      },
    },
    flowNodeRun: {
      updateMany: async (input: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        nodeWrites.push(input);
        return { count: 1 };
      },
    },
  };
  const runner = new FlowRunnerService(prisma as never, null as never, null as never, null as never, null as never, null as never, null as never);
  await (runner as unknown as { pauseForForm(run: { id: string }, row: { id: string }): Promise<void> }).pauseForForm(
    { id: "run-1" },
    { id: "node-row-1" },
  );
  assert.deepEqual(runWrites, [{
    where: { id: "run-1", status: { in: ["pending", "running"] } },
    data: { status: "paused" },
  }]);
  assert.deepEqual(nodeWrites, [{
    where: { id: "node-row-1", status: "running" },
    data: { errorMessage: "等待人工填写表单" },
  }]);
});

test("a paused child subflow pauses its parent run and marks the waiting subflow node", async () => {
  const runWrites: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = [];
  const nodeWrites: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = [];
  const prisma = {
    flowRun: {
      findUnique: async () => ({ status: "paused", failedNodeId: null }),
      updateMany: async (input: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        runWrites.push(input);
        return { count: 1 };
      },
    },
    flowNodeRun: {
      updateMany: async (input: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        nodeWrites.push(input);
        return { count: 1 };
      },
    },
  };
  const runner = new FlowRunnerService(prisma as never, null as never, null as never, null as never, null as never, null as never, null as never);
  const paused = await (runner as unknown as {
    syncSubflowNode(row: { id: string; childFlowRunId: string }, parentFlowRunId: string): Promise<boolean>;
  }).syncSubflowNode(
    { id: "flow-node-row", childFlowRunId: "child-run" },
    "parent-run",
  );
  assert.equal(paused, true);
  assert.deepEqual(runWrites, [{
    where: { id: "parent-run", status: { in: ["pending", "running"] } },
    data: { status: "paused" },
  }]);
  assert.deepEqual(nodeWrites, [{
    where: { id: "flow-node-row", status: "running" },
    data: { errorMessage: "等待子流程填写表单" },
  }]);
});

test("after a paused child pauses the run, the tick stops instead of driving maps and nodes", async () => {
  const runWrites: unknown[] = [];
  const prisma = {
    flowRun: {
      findUnique: async ({ where }: { where: { id: string } }) => (
        where.id === "run-1" ? { id: "run-1", status: "running" } : { status: "paused", failedNodeId: null }
      ),
      updateMany: async (input: unknown) => { runWrites.push(input); return { count: 1 }; },
    },
    flowNodeRun: {
      updateMany: async () => ({ count: 1 }),
      // Deliberately absent: reaching step 2 would query rows and blow up here.
      findMany: async () => { throw new Error("the tick must stop once the child paused the run"); },
    },
  };
  const runner = new FlowRunnerService(prisma as never, null as never, null as never, null as never, null as never, null as never, null as never);
  const started = await (runner as unknown as {
    advanceOne(run: Record<string, unknown>, actingBusy: boolean): Promise<number>;
  }).advanceOne({
    id: "run-1",
    status: "running",
    mode: "auto",
    paramsJson: "{}",
    graphSnapshot: JSON.stringify({
      nodes: [{ id: "sub", type: "flow", position: { x: 0, y: 0 }, config: { flowId: "child-flow" } }],
      edges: [],
    }),
    nodes: [{
      id: "flow-node-row", nodeId: "sub", nodeType: "flow", status: "running",
      runId: null, childFlowRunId: "child-run", iteration: null, outputJson: null,
    }],
  }, false);
  assert.equal(started, 0);
  assert.equal(runWrites.length, 1, "only the pause write happens");
});

test("if the run was cancelled while the form node started, the pause is a no-op", async () => {
  let nodeWrites = 0;
  const prisma = {
    flowRun: { updateMany: async () => ({ count: 0 }) },
    flowNodeRun: { updateMany: async () => { nodeWrites += 1; return { count: 1 }; } },
  };
  const runner = new FlowRunnerService(prisma as never, null as never, null as never, null as never, null as never, null as never, null as never);
  await (runner as unknown as { pauseForForm(run: { id: string }, row: { id: string }): Promise<void> }).pauseForForm(
    { id: "run-1" },
    { id: "node-row-1" },
  );
  assert.equal(nodeWrites, 0);
});
