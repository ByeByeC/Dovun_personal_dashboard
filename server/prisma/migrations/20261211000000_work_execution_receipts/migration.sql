CREATE TABLE "work_requests" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "request_id" TEXT NOT NULL,
  "request_hash" TEXT NOT NULL,
  "source_kind" TEXT NOT NULL,
  "source_task_id" TEXT,
  "source_conversation_id" TEXT,
  "source_message_id" TEXT,
  "source_revision" INTEGER,
  "source_snapshot_json" TEXT NOT NULL,
  "brief_json" TEXT NOT NULL,
  "brief_hash" TEXT NOT NULL,
  "target_node_id" TEXT NOT NULL,
  "target_location_id" TEXT NOT NULL,
  "target_harness" TEXT NOT NULL,
  "target_json" TEXT NOT NULL,
  "tracking" TEXT NOT NULL DEFAULT 'direct',
  "group_id" TEXT NOT NULL,
  "previous_request_id" TEXT,
  "created_at" TEXT NOT NULL,
  CONSTRAINT "work_requests_previous_request_id_fkey" FOREIGN KEY ("previous_request_id") REFERENCES "work_requests" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "work_requests_owner_id_request_id_key" ON "work_requests"("owner_id", "request_id");
CREATE INDEX "work_requests_owner_id_created_at_idx" ON "work_requests"("owner_id", "created_at");
CREATE INDEX "work_requests_group_id_created_at_idx" ON "work_requests"("group_id", "created_at");
CREATE INDEX "work_requests_source_task_id_created_at_idx" ON "work_requests"("source_task_id", "created_at");
CREATE INDEX "work_requests_source_conversation_id_source_message_id_created_at_idx" ON "work_requests"("source_conversation_id", "source_message_id", "created_at");
CREATE INDEX "work_requests_target_node_id_target_location_id_created_at_idx" ON "work_requests"("target_node_id", "target_location_id", "created_at");

CREATE TABLE "work_attempts" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "request_id" TEXT NOT NULL,
  "sequence" INTEGER NOT NULL,
  "continuation_of_id" TEXT,
  "session_id" TEXT,
  "command_id" TEXT,
  "native_thread_id" TEXT,
  "native_turn_id" TEXT,
  "created_at" TEXT NOT NULL,
  CONSTRAINT "work_attempts_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "work_requests" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "work_attempts_continuation_of_id_fkey" FOREIGN KEY ("continuation_of_id") REFERENCES "work_attempts" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "work_attempts_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "harness_sessions" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "work_attempts_request_id_sequence_key" ON "work_attempts"("request_id", "sequence");
CREATE UNIQUE INDEX "work_attempts_session_id_command_id_key" ON "work_attempts"("session_id", "command_id");
CREATE INDEX "work_attempts_session_id_created_at_idx" ON "work_attempts"("session_id", "created_at");

CREATE TABLE "work_activity_reviews" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "request_id" TEXT NOT NULL,
  "attempt_id" TEXT NOT NULL,
  "decision" TEXT NOT NULL,
  "comment" TEXT NOT NULL DEFAULT '',
  "actor_id" TEXT NOT NULL,
  "created_at" TEXT NOT NULL,
  CONSTRAINT "work_activity_reviews_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "work_requests" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "work_activity_reviews_attempt_id_fkey" FOREIGN KEY ("attempt_id") REFERENCES "work_attempts" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "work_activity_reviews_request_id_created_at_idx" ON "work_activity_reviews"("request_id", "created_at");
CREATE INDEX "work_activity_reviews_attempt_id_created_at_idx" ON "work_activity_reviews"("attempt_id", "created_at");

CREATE TABLE "work_artifact_references" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "request_id" TEXT NOT NULL,
  "attempt_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "reference_json" TEXT NOT NULL,
  "content_hash" TEXT NOT NULL,
  "metadata_json" TEXT NOT NULL DEFAULT '{}',
  "created_at" TEXT NOT NULL,
  CONSTRAINT "work_artifact_references_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "work_requests" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "work_artifact_references_attempt_id_fkey" FOREIGN KEY ("attempt_id") REFERENCES "work_attempts" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "work_artifact_references_request_id_created_at_idx" ON "work_artifact_references"("request_id", "created_at");
CREATE INDEX "work_artifact_references_attempt_id_created_at_idx" ON "work_artifact_references"("attempt_id", "created_at");
