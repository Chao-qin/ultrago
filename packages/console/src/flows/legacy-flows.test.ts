import test from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error — plain ESM script outside the package, imported for its exported helpers.
import { loadLegacyFlows, planLegacyImport, resolveLegacyFlow } from "../../../../scripts/import-legacy-flows.mjs";
// @ts-expect-error — plain ESM script outside the package, imported for its exported helpers.
import { syncSnatchGraph } from "../../../../scripts/sync-snatch-flow.mjs";

const legacy = loadLegacyFlows();
const books = [
  { id: "book-1688", name: "1688-offer-snatch" },
  { id: "book-publish", name: "doudian-publish-canonical" },
];

test("legacy flow snapshot keeps every original row (active + soft-deleted)", () => {
  assert.equal(legacy.length, 15);
  assert.equal(legacy.filter((flow: { deleted: boolean }) => flow.deleted).length, 12);
  assert.equal(legacy.filter((flow: { deleted: boolean }) => !flow.deleted).length, 3);
  const names = legacy.map((flow: { name: string }) => flow.name);
  assert.ok(names.includes("商品抓取"));
  assert.ok(names.includes("商品预处理与发布"));
});

test("legacy book references resolve by book name into the current database ids", () => {
  for (const flow of legacy) {
    const resolved = resolveLegacyFlow(flow, new Map(books.map((b) => [b.name, b])));
    assert.equal(resolved.name, flow.name);
    const graph = JSON.parse(resolved.graphJson);
    for (const node of graph.nodes) {
      if (node.type !== "book") continue;
      assert.match(node.config.bookId, /^book-/, "bookId must be resolved to a live book id, not the old cuid");
    }
  }
  assert.throws(
    () => resolveLegacyFlow(legacy.find((f: { name: string }) => f.name === "商品抓取"), new Map()),
    /不在当前库里/,
  );
});

test("plan skips names already in the console and respects skip-deleted", () => {
  const existing = [{ name: "商品预处理" }, { name: "商品预处理与发布" }, { name: "商品抓取" }];
  const plan = planLegacyImport({ legacy, existingFlows: existing, books, includeDeleted: true });
  assert.ok(plan.some((a: { action: string; name: string; reason?: string }) => a.action === "skip" && a.name === "商品抓取" && a.reason === "already-exists"));
  assert.ok(plan.some((a: { action: string; flow?: { name: string } }) => a.action === "create" && a.flow?.name === "商品检测"));
  assert.ok(plan.some((a: { action: string; name: string; flow?: { deleted: boolean } }) => a.action === "create" && a.flow?.deleted === true));

  const withoutDeleted = planLegacyImport({ legacy, existingFlows: [], books, includeDeleted: false });
  assert.deepEqual(
    withoutDeleted.filter((a: { action: string }) => a.action === "create").map((a: { flow?: { name: string } }) => a.flow?.name).sort(),
    ["商品抓取", "商品预处理", "商品预处理与发布"].sort(),
  );
  assert.ok(withoutDeleted.some((a: { action: string; reason?: string }) => a.action === "skip" && a.reason === "deleted"));
});

test("sync-snatch builds the 1688 wrapper graph wired to the resolved book", () => {
  const graph = syncSnatchGraph(
    { nodes: [], edges: [] },
    { capture: { id: "book-1688" } },
  );
  assert.deepEqual(graph.nodes.map((n: { id: string; type: string }) => [n.id, n.type]), [
    ["flowInput-7dg3qi", "flowInput"],
    ["book-uxhvbh", "book"],
    ["flowOutput-436ggv", "flowOutput"],
  ]);
  assert.equal(graph.nodes[1].config.bookId, "book-1688");
  assert.deepEqual(
    graph.edges.map((e: { source: string; sourceHandle: string; target: string; targetHandle: string }) => [e.source, e.sourceHandle, e.target, e.targetHandle]),
    [
      ["flowInput-7dg3qi", "pxtwj9wpw", "book-uxhvbh", "offerUrl"],
      ["flowInput-7dg3qi", "p823tikrg", "book-uxhvbh", "outFile"],
      ["book-uxhvbh", "outputs", "flowOutput-436ggv", "value"],
    ],
  );
  assert.throws(() => syncSnatchGraph({ nodes: [], edges: [] }, {}), /找不到采集 book/);
});
