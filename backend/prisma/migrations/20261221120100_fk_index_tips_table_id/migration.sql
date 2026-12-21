-- FK support for tips.table_id -> venue_tables(id) ON DELETE SET NULL (FK indexing audit 2026-12-21). One statement per file: CONCURRENTLY cannot run in a transaction block.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "tips_table_id_fk_idx" ON "tips" ("table_id") WHERE "table_id" IS NOT NULL;
