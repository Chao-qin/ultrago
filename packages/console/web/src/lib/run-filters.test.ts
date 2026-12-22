import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRunFilters, runDetailHref, runListHref, toRunSearch } from "./run-filters.js";

const base = {
  tab: "all",
  search: "",
  targetType: undefined,
  includeDeleted: false,
  page: 1,
  pageSize: 25,
} as const;

test("defaults stay out of the URL", () => {
  assert.equal(toRunSearch(base), "");
  assert.equal(runListHref(base), "/runs");
});

test("every filter round-trips through the URL", () => {
  const filters = { tab: "failed", search: "连衣裙", targetType: "flow" as const, includeDeleted: true, page: 3, pageSize: 50 };
  const search = toRunSearch(filters);
  assert.deepEqual(parseRunFilters(new URLSearchParams(search)), filters);
});

test("unknown or hostile values are ignored instead of throwing", () => {
  // A hand-edited or stale link must not take the page down.
  const parsed = parseRunFilters(new URLSearchParams("tab=nope&type=../../etc&page=-2&pageSize=9999&deleted=true"));
  assert.equal(parsed.tab, "all");
  assert.equal(parsed.targetType, undefined);
  assert.equal(parsed.page, 1);
  assert.equal(parsed.pageSize, 25);
  assert.equal(parsed.includeDeleted, false);
});

test("a shared link with a type and search opens on that filtered view", () => {
  // Schedules/Scripts deep-link to `/runs?type=script&search=<name>`.
  const parsed = parseRunFilters(new URLSearchParams("type=script&search=%E5%95%86%E5%93%81"));
  assert.equal(parsed.targetType, "script");
  assert.equal(parsed.search, "商品");
  assert.equal(runListHref(parsed), "/runs?search=%E5%95%86%E5%93%81&type=script");
});

test("the detail URL follows the run's source", () => {
  assert.equal(runDetailHref("abc", "flow"), "/flow-runs/abc");
  assert.equal(runDetailHref("abc", "book"), "/runs/abc");
  assert.equal(runDetailHref("abc", undefined), "/runs/abc");
});