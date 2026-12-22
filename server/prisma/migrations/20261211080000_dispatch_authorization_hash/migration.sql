ALTER TABLE "harness_dispatches" ADD COLUMN "authorization_hash" TEXT NOT NULL DEFAULT '';
ALTER TABLE "harness_dispatches" ADD COLUMN "hub_lease_at" TEXT;
ALTER TABLE "harness_dispatches" ADD COLUMN "hub_lease_id" TEXT;
