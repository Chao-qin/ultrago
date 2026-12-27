import { test } from "node:test";
import assert from "node:assert/strict";
import { BadRequestException } from "@nestjs/common";
import { FlowsService } from "./flows.service.js";
import { FlowRunnerService } from "./flow-runner.service.js";
import { availableReviewActions, computeReviewEdits, firstImmutableViolation, normalizeReviewEnvelope, readPointer } from "./flow-review.js";
import type { FlowGraph } from "@bcp/shared";

test("review envelope accepts a bare document and sanitizes issues/actions", () => {
  const bare = normalizeReviewEnvelope({ title: { text: "x" } });
  assert.deepEqual(bare.document, { title: { text: "x" } });
  assert.deepEqual(bare.issues, []);
  const envelope = normalizeReviewEnvelope({
    document: { a: 1 },
    issues: [{ severity: "error", message: "缺字段", path: "/a" }, { severity: "bad", message: "" }, "junk"],
    allowedActions: ["publish", "", "publish"],
  });
  assert.deepEqual(envelope.document, { a: 1 });
  assert.deepEqual(envelope.issues, [{ severity: "error", message: "缺字段", path: "/a" }]);
  assert.deepEqual(envelope.allowedActions, ["publish"]);
});

test("available actions intersect config with envelope restriction without widening", () => {
  const envelope = normalizeReviewEnvelope({ document: {}, allowedActions: ["cancel"] });
  assert.deepEqual(availableReviewActions(undefined, envelope).map((a) => a.id), ["cancel"]);
  const unknown = normalizeReviewEnvelope({ document: {}, allowedActions: ["nope"] });
  assert.deepEqual(availableReviewActions(undefined, unknown).map((a) => a.id), []);
  const none = normalizeReviewEnvelope({ document: {}, allowedActions: [] });
  assert.deepEqual(none.allowedActions, []);
  assert.deepEqual(availableReviewActions(undefined, none).map((a) => a.id), []);
});

test("review edits compute JSON pointer diffs and immutable path violations", () => {
  const edits = computeReviewEdits(
    { title: { text: "旧" }, category: { doudianLeafId: 1 }, skus: [{ price: 1 }, { price: 2 }] },
    { title: { text: "新" }, category: { doudianLeafId: 2 }, skus: [{ price: 1 }, { price: 3 }, { price: 4 }] },
  );
  assert.deepEqual(edits.map((e) => e.path), ["/title/text", "/category/doudianLeafId", "/skus/1/price", "/skus/2"]);
  assert.equal(firstImmutableViolation(edits, ["/category"]), "/category");
  assert.equal(firstImmutableViolation(computeReviewEdits({ title: "a" }, { title: "b" }), ["/category"]), null);
  assert.equal(readPointer({ a: { b: [10, 20] } }, "/a/b/1"), 20);
});

const graph: FlowGraph = {
  nodes: [
    { id: "in", type: "flowInput", position: { x: 0, y: 0 }, config: { params: [] } },
    {
      id: "review",
      type: "review",
      position: { x: 0, y: 0 },
      label: "审阅",
      config: {
        title: "核对商品",
        description: "确认后发布",
        immutablePaths: ["/category"],
        documentSchema: {
          type: "object",
          required: ["title"],
          properties: {
            title: { type: "object", required: ["text"], properties: { text: { type: "string", minLength: 2 } } },
            category: { type: "object" },
          },
          "x-doudian-total-limit": "demo",
        },
      },
    },
  ],
  edges: [],
};

function fixture(allowedActions = ["publish", "draft", "cancel"]) {
  const document = { title: { text: "合法标题" }, category: { doudianLeafId: 1000003442 } };
  const inputJson = JSON.stringify({
    input: {
      document,
      issues: [{ path: "/title/text", severity: "warning", message: "请核对标题" }],
      allowedActions,
    },
  });
  const run: Record<string, any> = {
    id: "run-1",
    flowId: "flow-1",
    flow: { name: "流程" },
    parentFlowRunId: null,
    graphSnapshot: JSON.stringify(graph),
    trigger: "manual",
    mode: "auto",
    status: "paused",
    paramsJson: "{}",
    errorMessage: null,
    failedNodeId: null,
    queuedAt: new Date("2026-12-27T00:00:00Z"),
    startedAt: new Date("2026-12-27T00:00:01Z"),
    finishedAt: null,
    durationMs: null,
    deletedAt: null,
    nodes: [{
      id: "node-review",
      nodeId: "review",
      nodeType: "review",
      iteration: null,
      status: "running",
      runId: null,
      childFlowRunId: null,
      inputJson,
      outputJson: null,
      errorMessage: "等待人工审阅确认",
      startedAt: new Date("2026-12-27T00:00:02Z"),
      finishedAt: null,
      durationMs: null,
      deletedAt: null,
    }],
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
        const target = run.nodes.find((node: any) => node.id === "node-review");
        if (!target || target.status !== "running") return { count: 0 };
        nodeWrites.push(data);
        Object.assign(target, data);
        return { count: 1 };
      },
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  const service = new FlowsService(prisma as never, null as never);
  return { service, run, nodeWrites, runWrites, document };
}

test("a paused run exposes its pending review envelope", async () => {
  const { service } = fixture();
  const run = await service.getRun("run-1");
  assert.equal(run.pendingReview?.runId, "run-1");
  assert.equal(run.pendingReview?.nodeId, "review");
  assert.equal(run.pendingReview?.title, "核对商品");
  assert.deepEqual(run.pendingReview?.actions.map((a) => a.id), ["publish", "draft", "cancel"]);
  assert.deepEqual(run.pendingReview?.issues, [{ path: "/title/text", severity: "warning", message: "请核对标题" }]);
  assert.deepEqual(run.pendingReview?.immutablePaths, ["/category"]);
});

test("submitting a review decision settles the node and records the product", async () => {
  const { service, run, nodeWrites, runWrites, document } = fixture();
  const updated = await service.submitReview("run-1", "review", { action: "publish", note: "已核对" });
  assert.equal(nodeWrites.length, 1);
  assert.equal(nodeWrites[0].status, "success");
  const output = JSON.parse(String(nodeWrites[0].outputJson));
  assert.equal(output.decision, "publish");
  assert.equal(output.edited, false);
  assert.deepEqual(output.document, document);
  assert.equal(output.note, "已核对");
  assert.equal(output.result.decision, "publish");
  assert.equal(output.result.note, "已核对");
  assert.equal(typeof output.originalDocumentHash, "string");
  assert.equal(runWrites[0].status, "running");
  assert.equal(run.status, "running");
});

test("editing the document is recorded as edits and returned downstream", async () => {
  const { service, nodeWrites, document } = fixture();
  const edited = { ...document, title: { text: "人工修改标题" } };
  await service.submitReview("run-1", "review", { action: "draft", document: edited });
  const output = JSON.parse(String(nodeWrites[0].outputJson));
  assert.equal(output.decision, "draft");
  assert.equal(output.edited, true);
  assert.deepEqual(output.edits, [{ path: "/title/text", before: "合法标题", after: "人工修改标题" }]);
  assert.deepEqual(output.document, edited);
});

test("invalid action, immutable path and schema violations keep the run paused", async () => {
  for (const [input, pattern] of [
    [{ action: "nope" }, /action 必须是以下之一/],
    [{ action: "publish", document: { title: { text: "合法标题" }, category: { doudianLeafId: 2 } } }, /不可修改/],
    [{ action: "publish", document: { title: { text: "x" }, category: { doudianLeafId: 1000003442 } } }, /不符合声明契约/],
    [{ action: "publish", note: 123 }, /note 必须是字符串/],
  ] as const) {
    const { service, nodeWrites, runWrites } = fixture();
    await assert.rejects(() => service.submitReview("run-1", "review", input as never), (error: unknown) => pattern.test(String((error as Error).message)));
    assert.deepEqual(nodeWrites, []);
    assert.deepEqual(runWrites, []);
  }
});

test("a configurable validator rejects an order review in place and accepts the corrected data", async () => {
  const { service, run, nodeWrites, runWrites, document } = fixture();
  const config = JSON.parse(run.graphSnapshot);
  config.nodes.find((node: { id: string }) => node.id === "review").config.validatorNodeId = "check-order";
  config.nodes.push({ id: "check-order", type: "script", position: { x: 0, y: 0 }, config: {
    language: "ts",
    inputSchema: { type: "object", properties: { document: { type: "object" }, decision: { type: "string" } } },
    outputSchema: { type: "object", properties: { ok: { type: "boolean" }, message: { type: "string" } } },
    source: 'return { ok: params.document.title.text === "已核对订单", message: "请确认订单标题" };',
  } });
  run.graphSnapshot = JSON.stringify(config);
  await assert.rejects(() => service.submitReview("run-1", "review", { action: "publish" }), /请确认订单标题/);
  assert.equal(run.status, "paused");
  assert.equal(nodeWrites.length, 0);
  assert.equal(runWrites.length, 0);

  await service.submitReview("run-1", "review", { action: "publish", document: { ...document, title: { text: "已核对订单" } } });
  assert.equal(run.status, "running");
  assert.equal(JSON.parse(String(nodeWrites[0].outputJson)).document.title.text, "已核对订单");
});

test("an upstream field list is visible and only permits edits inside the declared fields", async () => {
  const { service, run, document } = fixture();
  const envelope = JSON.parse(run.nodes[0].inputJson);
  envelope.input.fields = [{ name: "/title/text", required: true, schema: { type: "string", minLength: 4 } }];
  run.nodes[0].inputJson = JSON.stringify(envelope);
  assert.deepEqual((await service.getRun("run-1")).pendingReview?.fields, envelope.input.fields);
  await assert.rejects(() => service.submitReview("run-1", "review", { action: "publish", document: { ...document, extra: true } }), /不在本次可填写范围/);
  await assert.rejects(() => service.submitReview("run-1", "review", { action: "publish", document: { ...document, title: { text: "太短" } } }), /length must be >= 4/);
  assert.equal(run.status, "paused");
  await service.submitReview("run-1", "review", { action: "publish", document: { ...document, title: { text: "已核对订单" } } });
  assert.equal(run.status, "running");
});

test("an explicit undefined document falls back to the original envelope document", async () => {
  const { service, nodeWrites, document } = fixture();
  await service.submitReview("run-1", "review", { action: "cancel", document: undefined, note: "取消" });
  const output = JSON.parse(String(nodeWrites[0].outputJson));
  assert.equal(output.decision, "cancel");
  assert.deepEqual(output.document, document);
  assert.equal(output.edited, false);
  assert.deepEqual(output.edits, []);
});

test("cancel ignores unsaved edits and the original document can violate the schema", async () => {
  const { service, run, nodeWrites } = fixture();
  const inputs = JSON.parse(run.nodes[0].inputJson);
  inputs.input.document.title.text = "x";
  run.nodes[0].inputJson = JSON.stringify(inputs);
  await service.submitReview("run-1", "review", { action: "cancel", document: null, note: "取消" });
  const output = JSON.parse(String(nodeWrites[0].outputJson));
  assert.equal(output.decision, "cancel");
  assert.deepEqual(output.document, inputs.input.document);
  assert.deepEqual(output.edits, []);
  assert.equal(run.status, "running");
});

test("schema-check notices (unsupported keywords) do not block a valid review submit", async () => {
  const { service, nodeWrites } = fixture();
  await service.submitReview("run-1", "review", { action: "publish" });
  assert.equal(nodeWrites.length, 1);
  assert.equal(JSON.parse(String(nodeWrites[0].outputJson)).decision, "publish");
});

test("an envelope with no matching allowed actions fails closed", async () => {
  for (const allowedActions of [["nope"], []]) {
    const { service, nodeWrites, runWrites } = fixture(allowedActions);
    const pending = await service.getRun("run-1");
    assert.deepEqual(pending.pendingReview?.actions, []);
    await assert.rejects(() => service.submitReview("run-1", "review", { action: "publish" }), /没有可用的允许动作/);
    assert.deepEqual(nodeWrites, []);
    assert.deepEqual(runWrites, []);
  }
});

test("duplicate submit is rejected once the run resumed", async () => {
  const { service, nodeWrites } = fixture();
  await service.submitReview("run-1", "review", { action: "publish" });
  await assert.rejects(() => service.submitReview("run-1", "review", { action: "publish" }), /当前没有等待审阅的节点/);
  assert.equal(nodeWrites.length, 1);
});

test("a review node pauses the run without taking the acting slot", async () => {
  const runWrites: Array<Record<string, unknown>> = [];
  const nodeWrites: Array<Record<string, unknown>> = [];
  const prisma = {
    flowRun: { updateMany: async (input: { data: Record<string, unknown> }) => { runWrites.push(input.data); return { count: 1 }; } },
    flowNodeRun: { updateMany: async (input: { data: Record<string, unknown> }) => { nodeWrites.push(input.data); return { count: 1 }; } },
  };
  const runner = new FlowRunnerService(prisma as never, null as never, null as never, null as never, null as never, null as never, null as never);
  await (runner as unknown as { pauseForReview(run: { id: string }, row: { id: string }): Promise<void> }).pauseForReview({ id: "run-1" }, { id: "row-1" });
  assert.deepEqual(runWrites, [{ status: "paused" }]);
  assert.deepEqual(nodeWrites, [{ errorMessage: "等待人工审阅确认" }]);
});
