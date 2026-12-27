-- Public /api/v1 flow triggers now persist their idempotency key under the
-- `public:` namespace so caller-supplied keys can never collide with internal
-- `schedule:` / `resume:` keys on the (flowId, dedupeKey) unique index.
-- Prefix every pre-existing API-triggered row exactly once; this mapping is
-- injective per flow, so unique constraints stay satisfied and retries with the
-- same caller-supplied key still resolve to the original run.
UPDATE "FlowRun"
SET "dedupeKey" = 'public:' || "dedupeKey"
WHERE "trigger" = 'api'
  AND "dedupeKey" IS NOT NULL
  AND "dedupeKey" <> '';
