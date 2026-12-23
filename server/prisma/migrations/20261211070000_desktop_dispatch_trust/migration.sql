-- The trust table is created by 20261211090000_dispatch_hub_lease_and_trust.
-- These two columns are added by the preceding migration and are not part of the schema.
ALTER TABLE "sync_workspace" DROP COLUMN "owner_public_key";
ALTER TABLE "sync_workspace" DROP COLUMN "owner_device_id";
