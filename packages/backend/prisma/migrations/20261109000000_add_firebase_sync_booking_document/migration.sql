CREATE TABLE "FirebaseSyncBookingDocument" (
    "projectId" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "parentId" TEXT NOT NULL,
    CONSTRAINT "FirebaseSyncBookingDocument_pkey" PRIMARY KEY ("projectId", "id")
);

CREATE UNIQUE INDEX "FirebaseSyncBookingDocument_parentId_key"
    ON "FirebaseSyncBookingDocument"("parentId");
