-- Replace first-registrant pinning with explicit Hub owner trust for one workspace/device/key.
CREATE TABLE "desktop_dispatch_trusts" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "workspace_id" TEXT NOT NULL,
  "device_id" TEXT NOT NULL,
  "owner_id" TEXT NOT NULL DEFAULT '',
  "public_key" TEXT NOT NULL,
  "scope_json" TEXT NOT NULL DEFAULT '[]',
  "state" TEXT NOT NULL DEFAULT 'pending',
  "revision" INTEGER NOT NULL DEFAULT 1,
  "requested_at" TEXT NOT NULL,
  "approved_at" TEXT,
  "revoked_at" TEXT,
  "updated_at" TEXT NOT NULL
);
CREATE INDEX "desktop_dispatch_trusts_workspace_id_state_idx" ON "desktop_dispatch_trusts"("workspace_id", "state");
CREATE INDEX "desktop_dispatch_trusts_device_id_state_idx" ON "desktop_dispatch_trusts"("device_id", "state");

ALTER TABLE "sync_workspace" DROP COLUMN "owner_public_key";
ALTER TABLE "sync_workspace" DROP COLUMN "owner_device_id";
