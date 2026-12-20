CREATE TABLE "FirebaseSyncTripDocument" (
    "projectId" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    CONSTRAINT "FirebaseSyncTripDocument_pkey" PRIMARY KEY ("projectId", "id")
);

CREATE UNIQUE INDEX "FirebaseSyncTripDocument_id_key"
    ON "FirebaseSyncTripDocument"("id");
