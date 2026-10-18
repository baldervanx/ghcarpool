-- Durable operations for the command/preview API (MCP and clients).
-- Self-contained: no changes to existing tables. Range tables are intentionally excluded.
ALTER TABLE "User" ADD COLUMN "active" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Car" ADD COLUMN "active" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Car" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Destination" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Settings" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Settings" ADD COLUMN "timezone" TEXT;
CREATE TABLE "CommandPreview" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "actorId" TEXT NOT NULL,
  "clientId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "command" JSONB NOT NULL,
  "contextHash" TEXT NOT NULL,
  "acknowledgementIds" JSONB NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedOperationId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "CommandPreview_consumedOperationId_key" ON "CommandPreview"("consumedOperationId");
CREATE INDEX "CommandPreview_actorId_clientId_createdAt_idx" ON "CommandPreview"("actorId", "clientId", "createdAt");
CREATE INDEX "CommandPreview_expiresAt_idx" ON "CommandPreview"("expiresAt");
CREATE TABLE "Operation" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "actorId" TEXT NOT NULL,
  "clientId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "commandHash" TEXT NOT NULL,
  "previewId" TEXT NOT NULL,
  "outcome" TEXT NOT NULL,
  "result" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "Operation_previewId_key" ON "Operation"("previewId");
CREATE UNIQUE INDEX "Operation_actorId_clientId_idempotencyKey_key" ON "Operation"("actorId", "clientId", "idempotencyKey");
CREATE INDEX "Operation_createdAt_idx" ON "Operation"("createdAt");
CREATE TABLE "OperationAudit" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "operationId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "clientId" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "resourceIds" JSONB NOT NULL,
  "acknowledgementIds" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "OperationAudit_operationId_key" ON "OperationAudit"("operationId");
CREATE INDEX "OperationAudit_createdAt_idx" ON "OperationAudit"("createdAt");
