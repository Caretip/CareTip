-- FK support for employees.location_id -> locations(id) ON DELETE SET NULL (FK indexing audit follow-up 2026-12-21). One statement per file: CONCURRENTLY cannot run in a transaction block.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "employees_location_id_fk_idx" ON "employees" ("location_id") WHERE "location_id" IS NOT NULL;
