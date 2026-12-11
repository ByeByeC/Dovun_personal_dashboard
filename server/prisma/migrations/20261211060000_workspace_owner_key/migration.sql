-- One bound desktop establishes the workspace owner-confirmation key. Other paired
-- devices keep sync access but cannot authorize a dispatch as the owner.
ALTER TABLE "sync_workspace" ADD COLUMN "owner_public_key" TEXT;
ALTER TABLE "sync_workspace" ADD COLUMN "owner_device_id" TEXT;
