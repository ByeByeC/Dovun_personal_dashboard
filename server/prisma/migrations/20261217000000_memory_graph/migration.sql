-- 统一记忆图谱（工作项 #128）。只加列、加表；旧实体和旧关系保留原 ID，不拷贝不重建。
-- GraphLink.sourceType 默认 legacy：回填分类之前任何视角都看不到这条边（回填在迁移之后同一步执行）。
-- 手工边的 evidence 保持默认空数组，不补造记忆证据。

ALTER TABLE "Entity" ADD COLUMN "displayName" TEXT;
ALTER TABLE "Entity" ADD COLUMN "qualifier" TEXT;
ALTER TABLE "Entity" ADD COLUMN "state" TEXT NOT NULL DEFAULT 'active';
ALTER TABLE "Entity" ADD COLUMN "mergedIntoId" TEXT;
ALTER TABLE "Entity" ADD COLUMN "timelineId" TEXT;

CREATE INDEX "Entity_timelineId_state_idx" ON "Entity"("timelineId", "state");
CREATE INDEX "Entity_mergedIntoId_idx" ON "Entity"("mergedIntoId");

CREATE TABLE "EntityAlias" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "entityId" TEXT NOT NULL,
    "alias" TEXT NOT NULL,
    "normalized" TEXT NOT NULL,
    "sourceType" TEXT NOT NULL DEFAULT 'manual',
    "evidence" TEXT NOT NULL DEFAULT '[]',
    "state" TEXT NOT NULL DEFAULT 'active',
    "algorithm" TEXT,
    "createdAt" TEXT NOT NULL,
    "updatedAt" TEXT NOT NULL,
    CONSTRAINT "EntityAlias_entityId_fkey" FOREIGN KEY ("entityId") REFERENCES "Entity" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "EntityAlias_entityId_alias_key" ON "EntityAlias"("entityId", "alias");
CREATE INDEX "EntityAlias_normalized_state_idx" ON "EntityAlias"("normalized", "state");

ALTER TABLE "GraphLink" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "GraphLink" ADD COLUMN "sourceType" TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE "GraphLink" ADD COLUMN "verification" TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE "GraphLink" ADD COLUMN "verifiedScope" TEXT;
ALTER TABLE "GraphLink" ADD COLUMN "evidence" TEXT NOT NULL DEFAULT '[]';
ALTER TABLE "GraphLink" ADD COLUMN "algorithm" TEXT;

CREATE TABLE "MemoryGraphDenial" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "memoryId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "audience" TEXT,
    "createdAt" TEXT NOT NULL
);

CREATE INDEX "MemoryGraphDenial_memoryId_revision_idx" ON "MemoryGraphDenial"("memoryId", "revision");
