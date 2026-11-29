-- Additive: evidence of whether a destination-charge refund reversed the connected account's transfer
-- (audit finding P1-2). Detection only; no existing row is changed, and nothing here moves money.
ALTER TABLE "tip_refunds" ADD COLUMN "transfer_reversal_check_status" VARCHAR(24);
ALTER TABLE "tip_refunds" ADD COLUMN "transfer_reversal_checked_at" TIMESTAMP(3);
ALTER TABLE "tip_refunds" ADD COLUMN "stripe_transfer_reversal_id" VARCHAR(64);
ALTER TABLE "tip_refunds" ADD COLUMN "transfer_reversed_cents" INTEGER;
ALTER TABLE "tip_refunds" ADD COLUMN "expected_transfer_reversal_cents" INTEGER;

CREATE INDEX "tip_refunds_transfer_reversal_check_status_idx" ON "tip_refunds"("transfer_reversal_check_status");
