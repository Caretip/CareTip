/**
 * Read-only historical assessment for the partial-refund policy (decision 5, 2026-11-29).
 *
 * Compares each refunded tip's EXISTING allocation (payable share in refunded_cents, fee share in
 * fee_refunded_cents) with what the approved proportional policy gives, and classifies it. It has no
 * write capability:
 *   1. all database reads happen in ONE transaction opened with `SET TRANSACTION READ ONLY`, so
 *      PostgreSQL itself rejects any write (and the snapshot is consistent);
 *   2. Stripe is only read (ApplicationFee.amount_refunded for destination charges), after the
 *      database phase, and nothing is written anywhere.
 * There is deliberately no backfill in this module. Correcting history is a separate, owner-approved
 * operation (see docs/finance/partial-refund-policy-proposal.md §8).
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../../prisma.js";
import type { ApplicationFeeEvidence } from "../stripe.service.js";
import { destinationAllocationFromStripe, platformHoldCumulativeAllocation } from "./refundAllocation.js";
import { computeRefundReversalRequirement } from "./platformHoldRefundReversal.service.js";

export type AssessmentClass = "already_correct" | "confirmed_difference" | "incomplete_evidence" | "manual_review";

export type AssessedTip = {
  payableId: string;
  transactionId: string;
  businessId: string;
  employeeId: string | null;
  chargeModel: string;
  currency: string;
  grossCents: number;
  payableCents: number;
  feeCents: number;
  succeededRefundCount: number;
  refundedGrossCents: number;
  partial: boolean;
  existing: { payableShareCents: number; feeShareCents: number; allocationStatus: string | null };
  proposed: { payableShareCents: number; feeShareCents: number } | null;
  difference: { payableShareCents: number; feeShareCents: number } | null;
  /** Platform hold: refund reversals already made beyond what the policy would require. */
  employeeOverReversedCents: number;
  classification: AssessmentClass;
  reasons: string[];
  refundIdSuffixes: string[];
};

export type AssessmentReport = {
  generatedAt: string;
  readOnly: true;
  tipsAssessed: number;
  byClass: Record<AssessmentClass, number>;
  totals: Array<{ currency: string; payableShareDifferenceCents: number; feeShareDifferenceCents: number; tips: number }>;
  byBusiness: Array<{ businessId: string; currency: string; tips: number; payableShareDifferenceCents: number; feeShareDifferenceCents: number }>;
  byEmployee: Array<{ employeeId: string | null; currency: string; tips: number; payableShareDifferenceCents: number }>;
  tips: AssessedTip[];
};

type Row = {
  payable_id: string;
  transaction_id: string;
  business_id: string;
  employee_id: string | null;
  charge_model: string;
  gross_cents: number;
  payable_cents: number;
  platform_fee_cents: number;
  refunded_cents: number;
  fee_refunded_cents: number;
  refund_allocation_status: string | null;
  transferred_cents: number;
  reversed_cents: number;
  disputed_lost_cents: number;
  stripe_charge_id: string | null;
  stripe_payment_intent_id: string;
  stripe_transfer_id: string | null;
  refund_count: number;
  refund_total_cents: number;
  refund_currencies: string[] | null;
  refund_ids: string[] | null;
  dispute_recovered_cents: number;
};

/** Database phase: one READ ONLY transaction (PostgreSQL rejects writes inside it). */
async function readRefundedPayables(limit: number): Promise<Row[]> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
    return tx.$queryRaw<Row[]>(Prisma.sql`
      WITH refunds AS (
        -- Distinct succeeded guest refunds per tip, matched by tip id or (before the tip existed) by
        -- PaymentIntent. stripe_refund_id is unique, so a refund is counted once however many
        -- webhook deliveries touched it.
        SELECT p.id AS payable_id, r.stripe_refund_id, ROUND(r.amount_eur * 100)::int AS cents, lower(r.currency) AS currency
        FROM employee_tip_payables p
        JOIN tip_refunds r
          ON (r.tip_id = p.transaction_id OR (r.tip_id IS NULL AND r.stripe_payment_intent_id = p.stripe_payment_intent_id))
        WHERE r.kind = 'refund' AND r.status = 'succeeded'
      )
      SELECT p.id AS payable_id, p.transaction_id, p.business_id, p.employee_id, p.charge_model::text AS charge_model,
             p.gross_cents, p.payable_cents, p.platform_fee_cents, p.refunded_cents, p.fee_refunded_cents,
             p.refund_allocation_status, p.transferred_cents, p.reversed_cents, p.disputed_lost_cents,
             p.stripe_charge_id, p.stripe_payment_intent_id, p.stripe_transfer_id,
             COUNT(DISTINCT f.stripe_refund_id)::int AS refund_count,
             COALESCE(SUM(f.cents), 0)::int AS refund_total_cents,
             array_agg(DISTINCT f.currency) AS refund_currencies,
             array_agg(DISTINCT f.stripe_refund_id) AS refund_ids,
             COALESCE((SELECT SUM(a.amount_cents) FROM stripe_dispute_recovery_attempts a
                        WHERE a.stripe_transfer_id = p.stripe_transfer_id AND a.status = 'succeeded'), 0)::int AS dispute_recovered_cents
      FROM employee_tip_payables p
      JOIN refunds f ON f.payable_id = p.id
      GROUP BY p.id
      ORDER BY p.created_at ASC
      LIMIT ${limit}
    `);
  });
}

export async function assessHistoricalPartialRefunds(opts?: {
  limit?: number;
  /** Destination charges: Stripe evidence (default: live read-only Stripe call). */
  feeEvidence?: (args: { chargeId: string | null; paymentIntentId: string }) => Promise<ApplicationFeeEvidence>;
}): Promise<AssessmentReport> {
  const rows = await readRefundedPayables(Math.min(Math.max(opts?.limit ?? 50_000, 1), 200_000));
  const evidenceFn =
    opts?.feeEvidence ??
    (async (args: { chargeId: string | null; paymentIntentId: string }) => {
      const { retrieveApplicationFeeEvidence } = await import("../stripe.service.js");
      return retrieveApplicationFeeEvidence(args);
    });

  const tips: AssessedTip[] = [];
  for (const r of rows) {
    const reasons: string[] = [];
    const currencies = (r.refund_currencies ?? []).filter(Boolean);
    const currency = currencies.length === 1 ? currencies[0]! : currencies.length === 0 ? "eur" : "mixed";
    if (currency !== "eur") reasons.push(currency === "mixed" ? "mixed_refund_currencies" : `currency_${currency}`);
    if (r.refund_total_cents > r.gross_cents) reasons.push("refunds_exceed_gross");
    if (r.disputed_lost_cents > 0) reasons.push("lost_dispute_on_tip");

    let proposed: AssessedTip["proposed"] = null;
    let evidenceMissing = false;
    if (r.charge_model === "platform_hold") {
      const a = platformHoldCumulativeAllocation({ grossCents: r.gross_cents, payableCents: r.payable_cents, totalRefundedCents: r.refund_total_cents });
      proposed = { payableShareCents: a.payableShareCents, feeShareCents: a.feeShareCents };
    } else if (currency === "eur") {
      const ev = await evidenceFn({ chargeId: r.stripe_charge_id, paymentIntentId: r.stripe_payment_intent_id });
      if (ev.kind === "stripe" && ev.currency === "eur") {
        const a = destinationAllocationFromStripe({
          grossCents: r.gross_cents,
          payableCents: r.payable_cents,
          totalRefundedCents: r.refund_total_cents,
          stripeApplicationFeeRefundedCents: ev.feeRefundedCents,
        });
        proposed = { payableShareCents: a.payableShareCents, feeShareCents: a.feeShareCents };
        if (ev.feeRefundedCents === 0) reasons.push("application_fee_not_refunded");
      } else if (ev.kind === "no_application_fee") {
        proposed = { payableShareCents: Math.min(r.payable_cents, Math.min(r.refund_total_cents, r.gross_cents)), feeShareCents: 0 };
      } else {
        evidenceMissing = true;
        reasons.push(ev.kind === "unavailable" ? `stripe_unavailable:${ev.reason}` : "stripe_currency_mismatch");
      }
    } else {
      evidenceMissing = true;
    }
    // Lost disputes already consumed part of the payable (same cap as the live ledger).
    if (proposed) {
      const cap = Math.max(0, r.payable_cents - r.disputed_lost_cents);
      proposed = { payableShareCents: Math.min(cap, proposed.payableShareCents), feeShareCents: proposed.feeShareCents };
    }

    let employeeOverReversedCents = 0;
    if (r.charge_model === "platform_hold" && proposed && r.transferred_cents > 0) {
      const req = computeRefundReversalRequirement({
        payableCents: r.payable_cents,
        refundedCents: proposed.payableShareCents,
        transferredCents: r.transferred_cents,
        reversedCents: r.reversed_cents,
        disputeRecoveredCents: r.dispute_recovered_cents,
      });
      // What the employee should still hold vs what they hold after earlier (automatic) reversals.
      const shouldHold = Math.min(r.transferred_cents, req.entitlementCents);
      employeeOverReversedCents = Math.max(0, shouldHold - req.heldByEmployeeCents);
      if (employeeOverReversedCents > 0) reasons.push("employee_over_reversed_by_legacy_refund_reversal");
      if (req.requiredCents > 0) reasons.push("reversal_still_required_under_policy");
    }

    const difference = proposed
      ? { payableShareCents: proposed.payableShareCents - r.refunded_cents, feeShareCents: proposed.feeShareCents - r.fee_refunded_cents }
      : null;
    let classification: AssessmentClass;
    if (evidenceMissing) classification = "incomplete_evidence";
    else if (reasons.some((x) => x.startsWith("currency_") || x === "mixed_refund_currencies" || x === "refunds_exceed_gross" || x === "lost_dispute_on_tip" || x.startsWith("employee_over_reversed") || x.startsWith("reversal_still"))) classification = "manual_review";
    else if (difference && (difference.payableShareCents !== 0 || difference.feeShareCents !== 0)) classification = "confirmed_difference";
    else classification = "already_correct";

    tips.push({
      payableId: r.payable_id,
      transactionId: r.transaction_id,
      businessId: r.business_id,
      employeeId: r.employee_id,
      chargeModel: r.charge_model,
      currency,
      grossCents: r.gross_cents,
      payableCents: r.payable_cents,
      feeCents: r.platform_fee_cents,
      succeededRefundCount: r.refund_count,
      refundedGrossCents: Math.min(r.refund_total_cents, r.gross_cents),
      partial: r.refund_total_cents < r.gross_cents,
      existing: { payableShareCents: r.refunded_cents, feeShareCents: r.fee_refunded_cents, allocationStatus: r.refund_allocation_status },
      proposed,
      difference,
      employeeOverReversedCents,
      classification,
      reasons,
      refundIdSuffixes: (r.refund_ids ?? []).map((id) => `…${id.slice(-8)}`),
    });
  }

  const byClass: Record<AssessmentClass, number> = { already_correct: 0, confirmed_difference: 0, incomplete_evidence: 0, manual_review: 0 };
  const totals = new Map<string, { currency: string; payableShareDifferenceCents: number; feeShareDifferenceCents: number; tips: number }>();
  const byBusiness = new Map<string, AssessmentReport["byBusiness"][number]>();
  const byEmployee = new Map<string, AssessmentReport["byEmployee"][number]>();
  for (const t of tips) {
    byClass[t.classification] += 1;
    const dp = t.difference?.payableShareCents ?? 0;
    const df = t.difference?.feeShareCents ?? 0;
    const tot = totals.get(t.currency) ?? { currency: t.currency, payableShareDifferenceCents: 0, feeShareDifferenceCents: 0, tips: 0 };
    tot.payableShareDifferenceCents += dp;
    tot.feeShareDifferenceCents += df;
    tot.tips += 1;
    totals.set(t.currency, tot);
    const bk = `${t.businessId}|${t.currency}`;
    const b = byBusiness.get(bk) ?? { businessId: t.businessId, currency: t.currency, tips: 0, payableShareDifferenceCents: 0, feeShareDifferenceCents: 0 };
    b.tips += 1;
    b.payableShareDifferenceCents += dp;
    b.feeShareDifferenceCents += df;
    byBusiness.set(bk, b);
    const ek = `${t.employeeId ?? "-"}|${t.currency}`;
    const e = byEmployee.get(ek) ?? { employeeId: t.employeeId, currency: t.currency, tips: 0, payableShareDifferenceCents: 0 };
    e.tips += 1;
    e.payableShareDifferenceCents += dp;
    byEmployee.set(ek, e);
  }
  return {
    generatedAt: new Date().toISOString(),
    readOnly: true,
    tipsAssessed: tips.length,
    byClass,
    totals: [...totals.values()],
    byBusiness: [...byBusiness.values()],
    byEmployee: [...byEmployee.values()],
    tips,
  };
}
