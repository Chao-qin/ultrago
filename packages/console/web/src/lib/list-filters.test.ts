import { test } from "node:test";
import assert from "node:assert/strict";
import { listHref, parseListFilters, toListSearch } from "./list-filters.js";

test("defaults stay out of the URL", () => {
  assert.equal(toListSearch({ search: "", includeDeleted: false }), "");
  assert.equal(listHref("/books", { search: "", includeDeleted: false }), "/books");
});

test("search and the deleted switch round-trip", () => {
  const filters = { search: "商品 采集", includeDeleted: true };
  const search = toListSearch(filters);
  assert.deepEqual(parseListFilters(new URLSearchParams(search)), filters);
  assert.equal(listHref("/books", filters), "/books?search=%E5%95%86%E5%93%81+%E9%87%87%E9%9B%86&deleted=1");
});

test("page-specific switches share the URL without inventing a second format", () => {
  const href = listHref("/books", { search: "采集", includeDeleted: false }, { disabled: "1" });
  assert.equal(href, "/books?search=%E9%87%87%E9%9B%86&disabled=1");
  const params = new URLSearchParams(href.split("?")[1]);
  assert.deepEqual(parseListFilters(params), { search: "采集", includeDeleted: false });
});

test("a hand-edited URL cannot put the list in an invalid state", () => {
  assert.deepEqual(parseListFilters(new URLSearchParams("deleted=yes&search=")), { search: "", includeDeleted: false });
  assert.deepEqual(parseListFilters(new URLSearchParams("deleted=0&search=a")), { search: "a", includeDeleted: false });
});