import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const here = path.dirname(fileURLToPath(import.meta.url));
const migration = path.resolve(
  here,
  "../../prisma/migrations/20261227000000_public_flow_dedupe_namespace/migration.sql",
);

test("public dedupeKey namespace migration handles conflicting legacy public: keys", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE "FlowRun" ("id" TEXT PRIMARY KEY, "flowId" TEXT NOT NULL, "trigger" TEXT NOT NULL, "dedupeKey" TEXT);
    CREATE UNIQUE INDEX "FlowRun_flowId_dedupeKey_key" ON "FlowRun"("flowId", "dedupeKey");
    INSERT INTO "FlowRun" VALUES ('legacy', 'flow-1', 'api', 'order-42');
    INSERT INTO "FlowRun" VALUES ('legacy-prefixed', 'flow-1', 'api', 'public:order-42');
    INSERT INTO "FlowRun" VALUES ('legacy-double', 'flow-1', 'api', 'public:public:x');
    INSERT INTO "FlowRun" VALUES ('scheduled', 'flow-1', 'schedule', 'schedule:s:1');
    INSERT INTO "FlowRun" VALUES ('manual-null', 'flow-1', 'manual', NULL);
  `);
  db.exec(readFileSync(migration, "utf8"));
  const rows = db.prepare('SELECT id, dedupeKey FROM "FlowRun" ORDER BY id').all() as Array<{ id: string; dedupeKey: string | null }>;
  assert.deepEqual(Object.fromEntries(rows.map((row) => [row.id, row.dedupeKey])), {
    "legacy": "public:order-42",
    "legacy-double": "public:public:public:x",
    "legacy-prefixed": "public:public:order-42",
    "manual-null": null,
    "scheduled": "schedule:s:1",
  });
  assert.throws(() => db.exec(
    `INSERT INTO "FlowRun" VALUES ('duplicate', 'flow-1', 'api', 'public:order-42');`,
  ), /UNIQUE constraint failed/);
  db.close();
});
