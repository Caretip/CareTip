-- FK support for refresh_tokens.replaced_by_token_id -> refresh_tokens(id) ON DELETE SET NULL (FK indexing audit 2026-12-21). One statement per file: CONCURRENTLY cannot run in a transaction block.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "refresh_tokens_replaced_by_token_id_fk_idx" ON "refresh_tokens" ("replaced_by_token_id") WHERE "replaced_by_token_id" IS NOT NULL;
