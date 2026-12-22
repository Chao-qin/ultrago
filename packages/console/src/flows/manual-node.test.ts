import { test } from "node:test";
import assert from "node:assert/strict";
import { FlowRunnerService } from "./flow-runner.service.js";

function harness({ fields = [{ name: "生产企业", required: true }] as unknown[] } = {}) {
  const graph = {
    nodes: [{ id: "manual1", type: "manual", position: { x: 0, y: 0 }, config: { fieldsFrom: "$.publication.missingFields" } }],
    edges: [],
  };
  const run: Record<string, any> = {
    id: "run1", status: "paused", deletedAt: null, graphSnapshot: JSON.stringify(graph), paramsJson: "{}", mode: "auto",
  };
  const row: Record<string, any> = {
    id: "row1", flowRunId: "run1", nodeId: "manual1", nodeType: "manual", status: "waiting",
    iteration: null, startedAt: new Date(), deletedAt: null, outputJson: null,
    inputJson: JSON.stringify({ input: { publication: { missingFields: fields } } }),
  };
  const matches = (target: Record<string, any>, where: Record<string, any> = {}): boolean =>
    Object.entries(where).every(([key, value]) => {
      if (key === "flowRun") return matches(run, value);
      if (value && typeof value === "object" && Array.isArray(value.in)) return value.in.includes(target[key]);
      return target[key] === value;
    });
  const prisma = {
    flowRun: {
      findFirst: async ({ where }: any) => (matches(run, where) ? run : null),
      updateMany: async ({ where, data }: any) => {
        if (!matches(run, where)) return { count: 0 };
        Object.assign(run, data);
        return { count: 1 };
      },
    },
    flowNodeRun: {
      findFirst: async ({ where }: any) => (row.id !== where.id ? null : matches(row, where) ? row : null),
      findUnique: async ({ where }: any) => (row.id === where.id ? row : null),
      updateMany: async ({ where, data }: any) => {
        if (!matches(row, where)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
  };
  const runner = new FlowRunnerService(prisma as never, null as never, null as never, null as never, null as never, null as never, null as never);
  return { runner, run, row };
}

test("a manual node with fields pauses the node as waiting and the run as paused", async () => {
  const { runner, run, row } = harness();
  run.status = "running";
  row.status = "running";
  await (runner as any).pauseForManualInput(
    { id: run.id },
    { id: "manual1", type: "manual", position: { x: 0, y: 0 }, config: { fieldsFrom: "$.publication.missingFields" } },
    row,
    { input: { publication: { missingFields: [{ name: "生产企业", required: true }] } } },
  );
  assert.equal(row.status, "waiting");
  assert.equal(run.status, "paused");
});

test("a manual node whose dynamic field list is empty passes through instead of pausing", async () => {
  const { runner, run, row } = harness({ fields: [] });
  run.status = "running";
  row.status = "running";
  await (runner as any).pauseForManualInput(
    { id: run.id },
    { id: "manual1", type: "manual", position: { x: 0, y: 0 }, config: { fieldsFrom: "$.publication.missingFields" } },
    row,
    { input: { publication: { missingFields: [] } } },
  );
  assert.equal(run.status, "running");
  assert.equal(row.status, "success");
  assert.deepEqual(JSON.parse(row.outputJson), { values: {}, passthrough: { publication: { missingFields: [] } } });
});

test("submitting valid values completes the waiting node and resumes the run", async () => {
  const { runner, run, row } = harness();
  const result = await runner.submitManualInput("run1", "row1", { 生产企业: "测试企业" });
  assert.deepEqual(result, { ok: true, nodeRunId: "row1" });
  assert.equal(row.status, "success");
  assert.equal(run.status, "running");
  assert.deepEqual(JSON.parse(row.outputJson), {
    values: { 生产企业: "测试企业" },
    passthrough: { publication: { missingFields: [{ name: "生产企业", required: true }] } },
  });
});

test("submitting invalid or repeated values is rejected without changing the run", async () => {
  const { runner, run, row } = harness();
  await assert.rejects(() => runner.submitManualInput("run1", "row1", {}), /「生产企业」必填/);
  assert.equal(row.status, "waiting");
  assert.equal(run.status, "paused");

  await runner.submitManualInput("run1", "row1", { 生产企业: "测试企业" });
  await assert.rejects(() => runner.submitManualInput("run1", "row1", { 生产企业: "测试企业" }), /不在等待填写/);
  assert.equal(run.status, "running");
});

test("submitting while the run is not paused is rejected", async () => {
  const { runner, run } = harness();
  run.status = "running";
  await assert.rejects(() => runner.submitManualInput("run1", "row1", { 生产企业: "测试企业" }), /不在等待人工填写/);
});
