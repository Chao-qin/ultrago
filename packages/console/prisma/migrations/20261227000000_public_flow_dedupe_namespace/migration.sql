-- Public /api/v1 flow triggers now persist their idempotency key under the
-- `public:` namespace so caller-supplied keys can never collide with internal
-- `schedule:` / `resume:` keys on the (flowId, dedupeKey) unique index.
-- Prefix every pre-existing API-triggered row exactly once; this mapping is
-- injective per flow, so final keys stay unique.
--
-- The unique index must be deferred during the rewrite: rows `x` and `public:x`
-- may both exist in the same flow, and an in-place UPDATE can transiently
-- collide until the other row is also migrated.
DROP INDEX "FlowRun_flowId_dedupeKey_key";

UPDATE "FlowRun"
SET "dedupeKey" = 'public:' || "dedupeKey"
WHERE "trigger" = 'api'
  AND "dedupeKey" IS NOT NULL
  AND "dedupeKey" <> '';

CREATE UNIQUE INDEX "FlowRun_flowId_dedupeKey_key" ON "FlowRun"("flowId", "dedupeKey");
