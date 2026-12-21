import { test } from "node:test";
import assert from "node:assert/strict";
import { destinationOf, NAV_DESTINATIONS, resolveRoute } from "./navigation.js";
import { resolveBackTarget } from "./use-back-to.js";

/**
 * The sidebar highlight, the breadcrumb and the document title all read from
 * `resolveRoute`. Before it existed they were three independent guesses, and
 * the guess for `/flow-runs/:id` was wrong on every one of them.
 */

test("a flow run lives under 运行 / 流程运行, not under the flow editor", () => {
  const route = resolveRoute("/flow-runs/ec6ddeba-28ba-4d57-a08d-caf6e1c9ecb7");
  assert.equal(route.itemPath, "/flow-runs");
  assert.equal(route.destination?.group, "运行");
  assert.deepEqual(route.crumbs, [
    { label: "运行" },
    { label: "流程运行", to: "/flow-runs" },
    { label: "运行详情" },
  ]);
  assert.equal(route.title, "运行详情 · 流程运行");
});

test("a book run and a flow run are distinguishable from the top bar", () => {
  assert.deepEqual(resolveRoute("/runs/abc").crumbs, [
    { label: "运行" },
    { label: "运行记录", to: "/runs" },
    { label: "运行详情" },
  ]);
  assert.deepEqual(resolveRoute("/books/abc").crumbs, [
    { label: "编排" },
    { label: "Books", to: "/books" },
    { label: "Book 详情" },
  ]);
});

test("the flow editor is an editor page, not a generic 详情", () => {
  assert.deepEqual(resolveRoute("/flows/abc").crumbs, [
    { label: "编排" },
    { label: "流程编排", to: "/flows" },
    { label: "流程编辑器" },
  ]);
});

test("/scripts/new is not labelled as editing a script", () => {
  // The rules are ordered; if `/scripts/:id` were tested first this page would
  // read「编辑脚本」and be indistinguishable from editing a saved one.
  assert.equal(resolveRoute("/scripts/new").detailLabel, "新建脚本");
  assert.equal(resolveRoute("/scripts/abc").detailLabel, "编辑脚本");
  assert.equal(resolveRoute("/scripts").isDetail, false);
});

test("list pages mark themselves as the current crumb", () => {
  const route = resolveRoute("/flow-runs");
  assert.equal(route.isDetail, false);
  assert.deepEqual(route.crumbs, [
    { label: "运行" },
    { label: "流程运行", to: "/flow-runs" },
  ]);
  assert.equal(route.title, "流程运行");
});

test("a trailing slash still resolves", () => {
  assert.equal(resolveRoute("/flows/abc/").detailLabel, "流程编辑器");
  assert.equal(resolveRoute("/flows/").itemPath, "/flows");
});

test("unknown routes do not impersonate 流程编排 / 流程运行", () => {
  const route = resolveRoute("/nope/xyz");
  assert.equal(route.destination, null);
  assert.equal(route.itemPath, "");
  assert.equal(route.title, "/nope/xyz");
  assert.deepEqual(route.crumbs, [{ label: "RPA Console" }, { label: "/nope/xyz" }]);
});

test("every destination has a description and a unique key", () => {
  const keys = NAV_DESTINATIONS.map((item) => item.key);
  assert.equal(new Set(keys).size, keys.length);
  for (const item of NAV_DESTINATIONS) {
    assert.ok(item.description.length > 0, `${item.key} has no description`);
    assert.equal(destinationOf(item.key)?.label, item.label);
  }
});

// ── back target ───────────────────────────────────────────────────────────

test("back falls back to the logical parent list", () => {
  assert.equal(resolveBackTarget("/flow-runs/x", "", null, "/flow-runs"), "/flow-runs");
  assert.equal(resolveBackTarget("/runs/x", "", undefined, "/runs"), "/runs");
});

test("a list's own URL wins, so its filters survive the round trip", () => {
  assert.equal(
    resolveBackTarget("/flow-runs/x", "", { backTo: "/flow-runs?flowId=flow-1" }, "/flow-runs?flowId=flow-1"),
    "/flow-runs?flowId=flow-1",
  );
});

test("malformed or self-referential back state never traps 返回", () => {
  // Already on that page: navigating there again would look like a broken link.
  assert.equal(resolveBackTarget("/runs/x", "?tab=all", { backTo: "/runs/x?tab=all" }, "/runs"), "/runs");
  assert.equal(resolveBackTarget("/runs/x", "", { backTo: "https://evil.example" }, "/runs"), "/runs");
  assert.equal(resolveBackTarget("/runs/x", "", { backTo: "//evil.example" }, "/runs"), "/runs");
  assert.equal(resolveBackTarget("/runs/x", "", { backTo: 42 }, "/runs"), "/runs");
});