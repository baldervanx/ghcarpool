CREATE TABLE "FirebaseSyncState" (
    "projectId" TEXT NOT NULL,
    "initializedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FirebaseSyncState_pkey" PRIMARY KEY ("projectId")
);
