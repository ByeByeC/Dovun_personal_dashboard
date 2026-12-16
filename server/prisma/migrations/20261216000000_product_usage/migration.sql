-- Content-free usage events. Not part of task sync.
CREATE TABLE "product_usage_events" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "dedupe_key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "surface" TEXT NOT NULL,
    "bound" BOOLEAN,
    "app_version" TEXT,
    "view" TEXT,
    "occurred_at" TEXT NOT NULL,
    "local_day" TEXT NOT NULL,
    "created_at" TEXT NOT NULL
);

CREATE TABLE "product_usage_daily" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "day" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "surface" TEXT NOT NULL,
    "count" INTEGER NOT NULL
);

CREATE UNIQUE INDEX "product_usage_events_dedupe_key_key" ON "product_usage_events"("dedupe_key");
CREATE INDEX "product_usage_events_occurred_at_idx" ON "product_usage_events"("occurred_at");
CREATE INDEX "product_usage_events_local_day_name_idx" ON "product_usage_events"("local_day", "name");
CREATE UNIQUE INDEX "product_usage_daily_day_name_surface_key" ON "product_usage_daily"("day", "name", "surface");
