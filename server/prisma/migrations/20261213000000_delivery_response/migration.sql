-- Decisions belong to the exact dispatch that asked. Never backfill old executions.
ALTER TABLE "harness_dispatches" ADD COLUMN "response_json" TEXT;
