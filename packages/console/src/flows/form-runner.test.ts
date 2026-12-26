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
  await (runner as unknown as {
    syncSubflowNode(row: { id: string; childFlowRunId: string }, parentFlowRunId: string): Promise<void>;
  }).syncSubflowNode(
    { id: "flow-node-row", childFlowRunId: "child-run" },
    "parent-run",
  );
  assert.deepEqual(runWrites, [{
    where: { id: "parent-run", status: { in: ["pending", "running"] } },
    data: { status: "paused" },
  }]);
  assert.deepEqual(nodeWrites, [{
    where: { id: "flow-node-row", status: "running" },
    data: { errorMessage: "等待子流程填写表单" },
  }]);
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
