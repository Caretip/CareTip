-- FK support for tips.location_id -> locations(id) ON DELETE SET NULL (FK indexing audit 2026-12-21). One statement per file: CONCURRENTLY cannot run in a transaction block.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "tips_location_id_fk_idx" ON "tips" ("location_id") WHERE "location_id" IS NOT NULL;
