ALTER TABLE "work_activity_reviews" ADD COLUMN "workspace_id" TEXT;
ALTER TABLE "work_activity_reviews" ADD COLUMN "operation_id" TEXT;
ALTER TABLE "work_activity_reviews" ADD COLUMN "operation_hash" TEXT;
ALTER TABLE "work_activity_reviews" ADD COLUMN "result_id" TEXT;

CREATE UNIQUE INDEX "work_activity_reviews_workspace_id_actor_id_operation_id_key"
  ON "work_activity_reviews"("workspace_id", "actor_id", "operation_id");
CREATE UNIQUE INDEX "work_activity_reviews_attempt_id_workspace_id_key"
  ON "work_activity_reviews"("attempt_id", "workspace_id");
