CREATE TABLE "work_attempt_final_results" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "attempt_id" TEXT NOT NULL,
  "session_id" TEXT NOT NULL,
  "command_id" TEXT NOT NULL,
  "epoch" INTEGER NOT NULL,
  "native_thread_id" TEXT,
  "native_turn_id" TEXT NOT NULL,
  "native_message_id" TEXT NOT NULL,
  "phase" TEXT,
  "turn_status" TEXT NOT NULL,
  "text" TEXT NOT NULL,
  "content_hash" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "observed_at" TEXT NOT NULL,
  "created_at" TEXT NOT NULL,
  CONSTRAINT "work_attempt_final_results_attempt_id_fkey" FOREIGN KEY ("attempt_id") REFERENCES "work_attempts" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "work_attempt_final_results_attempt_id_key" ON "work_attempt_final_results"("attempt_id");
CREATE INDEX "work_attempt_final_results_session_id_native_turn_id_idx" ON "work_attempt_final_results"("session_id", "native_turn_id");
