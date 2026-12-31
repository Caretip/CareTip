-- Email-style inbox (2026-12-31): per-user Archive and Star on notifications.
-- Nullable columns without defaults: a metadata-only change in PostgreSQL (no table rewrite, brief lock).
-- No new index: the inbox list keeps using notifications_user_id_created_at_idx and filters archived rows.
ALTER TABLE "notifications"
  ADD COLUMN IF NOT EXISTS "archived_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "starred_at" TIMESTAMP(3);
