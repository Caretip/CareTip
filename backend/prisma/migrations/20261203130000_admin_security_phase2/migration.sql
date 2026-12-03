-- Admin security phase 2 (2026-12-03): admin session metadata (F9), two-person admin lifecycle (F6)
-- and database-enforced append-only protection for audit_logs (F7).
-- Additive for refresh_tokens and the new table. The audit_logs trigger changes behaviour: see below.

-- AlterTable: admin session metadata (all nullable; existing rows untouched)
ALTER TABLE "refresh_tokens" ADD COLUMN "session_kind" TEXT;
ALTER TABLE "refresh_tokens" ADD COLUMN "user_agent" VARCHAR(200);
ALTER TABLE "refresh_tokens" ADD COLUMN "ip_prefix" VARCHAR(64);
ALTER TABLE "refresh_tokens" ADD COLUMN "last_used_at" TIMESTAMP(3);
ALTER TABLE "refresh_tokens" ADD COLUMN "session_started_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "admin_lifecycle_requests" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending_approval',
    "open_key" TEXT,
    "email" TEXT,
    "target_user_id" TEXT,
    "reason" TEXT NOT NULL,
    "initiated_by_id" TEXT NOT NULL,
    "approved_by_id" TEXT,
    "approved_at" TIMESTAMP(3),
    "rejected_by_id" TEXT,
    "rejected_at" TIMESTAMP(3),
    "rejection_reason" TEXT,
    "invite_token_hash" TEXT,
    "invite_expires_at" TIMESTAMP(3),
    "accepted_at" TIMESTAMP(3),
    "accepted_user_id" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "admin_lifecycle_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "admin_lifecycle_requests_open_key_key" ON "admin_lifecycle_requests"("open_key");

-- CreateIndex
CREATE UNIQUE INDEX "admin_lifecycle_requests_invite_token_hash_key" ON "admin_lifecycle_requests"("invite_token_hash");

-- CreateIndex
CREATE INDEX "admin_lifecycle_requests_status_created_at_idx" ON "admin_lifecycle_requests"("status", "created_at");

-- CreateIndex
CREATE INDEX "admin_lifecycle_requests_target_user_id_idx" ON "admin_lifecycle_requests"("target_user_id");

-- AddForeignKey
ALTER TABLE "admin_lifecycle_requests" ADD CONSTRAINT "admin_lifecycle_requests_target_user_id_fkey" FOREIGN KEY ("target_user_id") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- audit_logs: append-only, enforced by the database for every client (F7).
--
-- Allowed:
--   * INSERT (unchanged).
--   * Detaching the author: user_id from a value to NULL with every other column unchanged. This
--     is the GDPR erasure path (anonymization.service) and the FK "ON DELETE SET NULL" action.
--   * Replacing metadata only, inside a transaction that set
--       set_config('caretip.audit_maintenance', 'scrub', true)
--     — used only by the retention scrub (categoryRetention.runners). id, action, user_id,
--     created_at and retention_class stay fixed.
-- Refused: every other UPDATE, every DELETE, TRUNCATE.
--
-- Limit (stated plainly): a database owner or superuser can still disable this trigger or bypass it
-- (e.g. session_replication_role = replica). It stops the application, ORM mistakes and any
-- application-level admin action from rewriting or deleting audit history; it is not protection
-- against someone who controls the database itself.
-- ─────────────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION "caretip_audit_logs_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'audit_logs is append-only: TRUNCATE is not allowed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'audit_logs is append-only: DELETE is not allowed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- UPDATE
  IF NEW."id" = OLD."id"
     AND NEW."action" = OLD."action"
     AND NEW."created_at" = OLD."created_at"
     AND NEW."retention_class" = OLD."retention_class"
     AND NEW."metadata" IS NOT DISTINCT FROM OLD."metadata"
     AND OLD."user_id" IS NOT NULL
     AND NEW."user_id" IS NULL THEN
    RETURN NEW; -- author detached (GDPR erasure / FK SET NULL)
  END IF;

  IF current_setting('caretip.audit_maintenance', true) = 'scrub'
     AND NEW."id" = OLD."id"
     AND NEW."action" = OLD."action"
     AND NEW."created_at" = OLD."created_at"
     AND NEW."retention_class" = OLD."retention_class"
     AND NEW."user_id" IS NOT DISTINCT FROM OLD."user_id" THEN
    RETURN NEW; -- retention scrub of metadata only
  END IF;

  RAISE EXCEPTION 'audit_logs is append-only: UPDATE is not allowed'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "audit_logs_append_only_row"
  BEFORE UPDATE OR DELETE ON "audit_logs"
  FOR EACH ROW EXECUTE FUNCTION "caretip_audit_logs_append_only"();

CREATE TRIGGER "audit_logs_append_only_truncate"
  BEFORE TRUNCATE ON "audit_logs"
  FOR EACH STATEMENT EXECUTE FUNCTION "caretip_audit_logs_append_only"();
