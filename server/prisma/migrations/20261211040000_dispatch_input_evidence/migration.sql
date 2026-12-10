ALTER TABLE "harness_dispatches" ADD COLUMN "operation_id" TEXT;
ALTER TABLE "harness_dispatches" ADD COLUMN "input_json" TEXT NOT NULL DEFAULT '{}';
ALTER TABLE "harness_dispatches" ADD COLUMN "authorization_json" TEXT NOT NULL DEFAULT '{}';
ALTER TABLE "harness_dispatches" ADD COLUMN "request_hash" TEXT NOT NULL DEFAULT '';
ALTER TABLE "harness_dispatches" ADD COLUMN "workspace_id" TEXT;
CREATE UNIQUE INDEX "harness_dispatches_owner_id_operation_id_key" ON "harness_dispatches"("owner_id", "operation_id");
