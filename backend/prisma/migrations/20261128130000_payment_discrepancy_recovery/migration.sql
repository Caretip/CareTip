-- Additive (audit P2 reconciliation recovery). No existing row is changed and nothing here moves money.
--
-- 1) An administrator's resolution of a discrepancy. A resolved-by-admin row is not reopened by later
--    automatic sightings (they only bump occurrences / last_seen_at), so an accepted issue does not
--    alert again every hour. Automatic resolution (consistency found) leaves these columns NULL.
ALTER TABLE "payment_discrepancies" ADD COLUMN "admin_resolution" VARCHAR(48);
ALTER TABLE "payment_discrepancies" ADD COLUMN "admin_resolution_note" VARCHAR(1000);
ALTER TABLE "payment_discrepancies" ADD COLUMN "admin_resolved_by" TEXT;
ALTER TABLE "payment_discrepancies" ADD COLUMN "admin_resolved_at" TIMESTAMP(3);

-- 2) Audit trail of every recovery action on a discrepancy (who, what, when, outcome). Rows are
--    inserted when an action starts and completed once; never deleted. No foreign keys, so the record
--    outlives deleted users and discrepancies.
CREATE TABLE "payment_discrepancy_actions" (
    "id" TEXT NOT NULL,
    "discrepancy_id" TEXT NOT NULL,
    "action" VARCHAR(32) NOT NULL,
    "outcome" VARCHAR(32) NOT NULL,
    "actor_user_id" TEXT,
    "resolution" VARCHAR(48),
    "note" VARCHAR(1000),
    "result" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMP(3),

    CONSTRAINT "payment_discrepancy_actions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "payment_discrepancy_actions_discrepancy_id_created_at_idx" ON "payment_discrepancy_actions"("discrepancy_id", "created_at");
CREATE INDEX "payment_discrepancy_actions_actor_user_id_idx" ON "payment_discrepancy_actions"("actor_user_id");
