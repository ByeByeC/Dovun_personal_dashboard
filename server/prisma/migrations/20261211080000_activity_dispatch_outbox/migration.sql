DROP INDEX "harness_dispatches_work_request_id_key";
CREATE INDEX "harness_dispatches_work_request_id_created_at_idx" ON "harness_dispatches"("work_request_id", "created_at");
