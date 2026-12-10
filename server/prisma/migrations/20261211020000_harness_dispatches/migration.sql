CREATE TABLE "harness_dispatches" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "work_request_id" TEXT NOT NULL,
  "owner_id" TEXT NOT NULL,
  "conversation_id" TEXT NOT NULL,
  "source_message_id" TEXT NOT NULL,
  "target_json" TEXT NOT NULL,
  "brief_hash" TEXT NOT NULL,
  "session_id" TEXT,
  "start_command_id" TEXT NOT NULL,
  "send_command_id" TEXT NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'pending_session',
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "last_error" TEXT,
  "next_try_at" TEXT,
  "lease_until" TEXT,
  "created_at" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  CONSTRAINT "harness_dispatches_work_request_id_fkey" FOREIGN KEY ("work_request_id") REFERENCES "work_requests" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "harness_dispatches_work_request_id_key" ON "harness_dispatches"("work_request_id");
CREATE INDEX "harness_dispatches_state_next_try_at_idx" ON "harness_dispatches"("state", "next_try_at");
CREATE INDEX "harness_dispatches_session_id_state_idx" ON "harness_dispatches"("session_id", "state");
