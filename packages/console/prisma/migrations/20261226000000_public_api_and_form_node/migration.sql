-- Public API exposure flags on books and flows.
ALTER TABLE "Book" ADD COLUMN "exposed" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Flow" ADD COLUMN "exposed" BOOLEAN NOT NULL DEFAULT false;

-- API keys for /api/v1. Plaintext is never stored, only its SHA-256 hash and a
-- display prefix. Revocation is soft so past audit references still resolve.
CREATE TABLE "PublicApiKey" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "lastUsedAt" DATETIME,
    "revokedAt" DATETIME,
    "deletedAt" DATETIME
);

CREATE UNIQUE INDEX "PublicApiKey_keyHash_key" ON "PublicApiKey"("keyHash");
CREATE INDEX "PublicApiKey_revokedAt_idx" ON "PublicApiKey"("revokedAt");
CREATE INDEX "PublicApiKey_deletedAt_idx" ON "PublicApiKey"("deletedAt");
