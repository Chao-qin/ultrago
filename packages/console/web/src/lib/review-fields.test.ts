import assert from "node:assert/strict";
import test from "node:test";
import { applyReviewFields, initialReviewFields } from "./review-fields.js";

test("review form fills configured nested fields without changing the original document", () => {
  const original = { "order/id": "A1", items: [{ quantity: 1, note: "keep" }], confirmed: false };
  const fields = [
    { name: "/order~1id", required: true },
    { name: "/items/0/quantity", required: true },
    { name: "/confirmed", required: true },
  ];
  assert.deepEqual(initialReviewFields(original, fields), ["A1", 1, false]);
  assert.deepEqual(applyReviewFields(original, fields, [undefined, 0, true]), {
    "order/id": "A1", items: [{ quantity: 0, note: "keep" }], confirmed: true,
  });
  assert.equal(original.items[0].quantity, 1);
});
