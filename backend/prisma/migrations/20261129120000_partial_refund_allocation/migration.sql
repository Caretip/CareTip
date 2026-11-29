-- Partial-refund accounting (owner-approved proportional policy, 2026-11-29). Additive only.
--
-- refunded_cents keeps its existing meaning for every consumer: the cumulative employee/business
-- PAYABLE share refunded. fee_refunded_cents is new: CareTip's application-fee share.
--
-- Existing rows: fee_refunded_cents = 0 and refund_allocation_status = NULL. NULL marks a legacy
-- allocation that was never computed under the policy; it is NOT a verified "no fee refunded".
-- Nothing is backfilled here (decision 5: read-only assessment first, separate approval for writes).
ALTER TABLE "employee_tip_payables" ADD COLUMN "fee_refunded_cents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "employee_tip_payables" ADD COLUMN "refund_allocation_status" VARCHAR(24);
ALTER TABLE "employee_tip_payables" ADD COLUMN "refund_allocation_checked_at" TIMESTAMP(3);

-- Shares can never be negative.
ALTER TABLE "employee_tip_payables" ADD CONSTRAINT "employee_tip_payables_fee_refunded_cents_nonneg" CHECK ("fee_refunded_cents" >= 0);

CREATE INDEX "employee_tip_payables_refund_allocation_status_idx" ON "employee_tip_payables"("refund_allocation_status");
