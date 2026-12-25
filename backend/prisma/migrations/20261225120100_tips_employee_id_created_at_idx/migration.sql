-- Newest-first tip history per employee without a status filter (performance audit 2026-12-25). One statement per file: CONCURRENTLY cannot run in a transaction block.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "tips_employee_id_created_at_idx" ON "tips" ("employee_id", "created_at" DESC);
