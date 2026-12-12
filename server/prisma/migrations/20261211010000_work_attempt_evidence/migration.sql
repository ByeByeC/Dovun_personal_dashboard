CREATE TABLE "work_attempt_evidence" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "attempt_id" TEXT NOT NULL,
  "session_id" TEXT NOT NULL,
  "command_id" TEXT NOT NULL,
  "epoch" INTEGER NOT NULL,
  "seq" INTEGER,
  "native_thread_id" TEXT,
  "native_turn_id" TEXT NOT NULL,
  "turn_status" TEXT NOT NULL,
  "observed_at" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  CONSTRAINT "work_attempt_evidence_attempt_id_fkey" FOREIGN KEY ("attempt_id") REFERENCES "work_attempts" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "work_attempt_evidence_attempt_id_epoch_native_turn_id_turn_status_key" ON "work_attempt_evidence"("attempt_id", "epoch", "native_turn_id", "turn_status");
CREATE INDEX "work_attempt_evidence_attempt_id_observed_at_idx" ON "work_attempt_evidence"("attempt_id", "observed_at");
