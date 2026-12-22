-- CreateTable
CREATE TABLE "PersonalWorkspaceGrant" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "timelineId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "projectName" TEXT NOT NULL,
    "nodeName" TEXT NOT NULL,
    "pairingRevision" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "createdAt" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE "HarnessPathReport" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "nodeId" TEXT NOT NULL,
    "harness" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "refreshId" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE "HarnessReportRefresh" (
    "nodeId" TEXT NOT NULL,
    "harness" TEXT NOT NULL,
    "refreshId" TEXT NOT NULL,
    "complete" BOOLEAN NOT NULL,
    "reportedAt" TEXT NOT NULL,

    PRIMARY KEY ("nodeId", "harness")
);

-- CreateIndex
CREATE INDEX "PersonalWorkspaceGrant_timelineId_status_revision_idx" ON "PersonalWorkspaceGrant"("timelineId", "status", "revision");

-- One active grant per personal timeline. Replaced and revoked rows stay for revision history.
CREATE UNIQUE INDEX "PersonalWorkspaceGrant_one_active" ON "PersonalWorkspaceGrant"("timelineId") WHERE "status" = 'active';

-- CreateIndex
CREATE UNIQUE INDEX "HarnessPathReport_nodeId_harness_path_key" ON "HarnessPathReport"("nodeId", "harness", "path");

-- CreateIndex
CREATE INDEX "HarnessPathReport_nodeId_path_idx" ON "HarnessPathReport"("nodeId", "path");
