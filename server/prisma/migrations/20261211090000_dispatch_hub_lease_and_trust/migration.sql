-- Hub activation lease and explicit owner trust for a bound desktop's first confirmation.
ALTER TABLE "harness_dispatches" ADD COLUMN "hub_lease_id" TEXT;
ALTER TABLE "harness_dispatches" ADD COLUMN "hub_lease_at" TEXT;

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
