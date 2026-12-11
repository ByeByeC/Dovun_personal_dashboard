ALTER TABLE "harness_dispatches" ADD COLUMN "authorized_at" TEXT;
ALTER TABLE "harness_dispatches" ADD COLUMN "authorization_id" TEXT;
CREATE TABLE "harness_dispatch_plans" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "operation_id" TEXT NOT NULL,
  "conversation_id" TEXT NOT NULL,
  "source_message_id" TEXT NOT NULL,
  "workspace_id" TEXT NOT NULL,
  "input_json" TEXT NOT NULL,
  "target_json" TEXT NOT NULL,
  "plan_hash" TEXT NOT NULL,
  "created_at" TEXT NOT NULL,
  "expires_at" TEXT NOT NULL,
  "used_at" TEXT
);
CREATE INDEX "harness_dispatch_plans_owner_id_created_at_idx" ON "harness_dispatch_plans"("owner_id", "created_at");
CREATE INDEX "harness_dispatch_plans_owner_id_operation_id_idx" ON "harness_dispatch_plans"("owner_id", "operation_id");
