CREATE TABLE "FirebaseSyncRecurrenceDocument" (
    "projectId" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "sourcePresent" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "FirebaseSyncRecurrenceDocument_pkey" PRIMARY KEY ("projectId", "id")
);

CREATE UNIQUE INDEX "FirebaseSyncRecurrenceDocument_id_key"
    ON "FirebaseSyncRecurrenceDocument"("id");
