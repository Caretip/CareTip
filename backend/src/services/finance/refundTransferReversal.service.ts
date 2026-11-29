/**
 * Audit finding P1-2 — Dashboard refunds on destination charges.
 *
 * For a destination charge (charge_model destination_employee / destination_business) the money sits
 * in the connected account. A refund made in the Stripe Dashboard WITHOUT "Reverse transfer" is paid
 * from the CareTip platform balance while the connected account keeps the funds. CareTip's refund
 * ledger records the refund either way, so without this check the platform loss is silent.
 *
 * Policy (owner-approved, detection only):
 * - Read the Refund from Stripe (transfer_reversal expanded); the webhook payload alone is not trusted.
 * - Record what Stripe did on the tip_refunds row (evidence) and open one payment discrepancy per
 *   refund when the transfer was not reversed (or reversed short).
 * - NEVER reverse a transfer or move money here. Corrective action is an administrator decision.
 * - Idempotent: the discrepancy fingerprint is per refund, and re-checks overwrite the same evidence.
 *
 * Expected reversal: CareTip destination charges use application_fee_amount (no transfer_data.amount),
 * so the transfer equals the charge amount and Stripe's reverse_transfer reverses the refunded amount
 * in full. The platform fee is returned separately by refund_application_fee and is not part of this
 * check. Partial-refund fee allocation is a separate, pending policy (audit P2-1).
 */
import type Stripe from "stripe";
import { EmployeeTipChargeModel, Prisma, TipRefundKind, TipRefundStatus } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { recordPaymentDiscrepancy, resolvePaymentDiscrepanciesForSubject } from "../payments/paymentDiscrepancy.service.js";

export const REFUND_WITHOUT_TRANSFER_REVERSAL = "refund_without_transfer_reversal";
export const REFUND_REVERSAL_UNVERIFIED = "refund_reversal_unverified";
const REVERSAL_KINDS = [REFUND_WITHOUT_TRANSFER_REVERSAL, REFUND_REVERSAL_UNVERIFIED];

/** One cent of tolerance for Stripe's proportional rounding. */
const REVERSAL_TOLERANCE_CENTS = 1;

export type TransferReversalCheckStatus = "ok" | "missing" | "short" | "unverified" | "not_applicable";

export type TransferReversalAssessment = {
  status: Exclude<TransferReversalCheckStatus, "unverified">;
  expectedCents: number;
  reversedCents: number;
  reversalId: string | null;
};

export function isDestinationChargeModel(model: EmployeeTipChargeModel): boolean {
  return (
    model === EmployeeTipChargeModel.destination_employee ||
    model === EmployeeTipChargeModel.destination_business
  );
}

/**
 * Pure: what the connected account should have given back for this refund, and what Stripe reports.
 * Returns null when the refund has not succeeded at Stripe (nothing to assess yet).
 */
export function assessDestinationRefundReversal(
  refund: Pick<Stripe.Refund, "amount" | "status" | "transfer_reversal">,
  chargeModel: EmployeeTipChargeModel,
): TransferReversalAssessment | null {
  if (!isDestinationChargeModel(chargeModel)) {
    return { status: "not_applicable", expectedCents: 0, reversedCents: 0, reversalId: null };
  }
  if (refund.status !== "succeeded") return null;
  const expectedCents = Number.isInteger(refund.amount) && refund.amount > 0 ? refund.amount : 0;
  const rev = refund.transfer_reversal;
  if (!rev) {
    return { status: "missing", expectedCents, reversedCents: 0, reversalId: null };
  }
  if (typeof rev === "string") {
    // Not expanded: presence is known but not the amount. Callers expand, so treat as unverifiable.
    return null;
  }
  const reversedCents = Number.isInteger(rev.amount) ? rev.amount : 0;
  const status = reversedCents + REVERSAL_TOLERANCE_CENTS >= expectedCents ? "ok" : "short";
  return { status, expectedCents, reversedCents, reversalId: rev.id ?? null };
}

export type RefundReversalCheckOutcome =
  | TransferReversalCheckStatus
  | "pending"
  | "no_refund_row"
  /** An administrator resolved it; a later read still shows no (full) reversal. */
  | "admin_resolved";

/** Connection, rate-limit and 5xx failures say Stripe is unavailable; a 4xx is about this refund only. */
async function isTransientStripeReadError(err: unknown): Promise<boolean> {
  const { classifyStripeRefundError } = await import("../payments/refundOperations.service.js");
  const kind = classifyStripeRefundError(err).kind;
  return kind === "transient" || kind === "ambiguous";
}

type RetrieveRefund = (refundId: string) => Promise<Stripe.Refund>;

async function defaultRetrieve(refundId: string): Promise<Stripe.Refund> {
  const { retrieveStripeRefundAuthoritative } = await import("../stripe.service.js");
  return retrieveStripeRefundAuthoritative(refundId);
}

/**
 * Checks one refund. Safe to call repeatedly from webhooks, reconciliation and the historical scan.
 * Never throws for a Stripe read failure: the refund is marked `unverified` (and a non-alerting
 * discrepancy opened) so the hourly reconciliation re-checks it, and refund ledger processing is
 * never blocked by this read.
 */
export async function checkRefundTransferReversal(params: {
  stripeRefundId: string;
  source: "webhook" | "reconciliation" | "historical_scan" | "backfill";
  retrieve?: RetrieveRefund;
  /** Historical scan: compute and return the outcome without writing anything. */
  dryRun?: boolean;
}): Promise<{
  outcome: RefundReversalCheckOutcome;
  assessment?: TransferReversalAssessment;
  /** Set on `unverified`: true when Stripe itself looked unavailable (connection, 429, 5xx). */
  transient?: boolean;
}> {
  const row = await prisma.tipRefund.findUnique({
    where: { stripeRefundId: params.stripeRefundId },
    select: {
      id: true,
      kind: true,
      status: true,
      transferReversalCheckStatus: true,
      tipId: true,
      businessId: true,
      stripePaymentIntentId: true,
      amountEur: true,
    },
  });
  if (!row || row.kind !== TipRefundKind.refund) return { outcome: "no_refund_row" };

  const payable = row.tipId
    ? await prisma.employeeTipPayable.findUnique({
        where: { transactionId: row.tipId },
        select: { id: true, chargeModel: true, stripeDestinationAccountId: true, grossCents: true },
      })
    : null;

  const writeEvidence = async (data: {
    status: TransferReversalCheckStatus;
    reversalId?: string | null;
    reversedCents?: number | null;
    expectedCents?: number | null;
  }) => {
    if (params.dryRun) return;
    await prisma.tipRefund.update({
      where: { id: row.id },
      data: {
        transferReversalCheckStatus: data.status,
        transferReversalCheckedAt: new Date(),
        stripeTransferReversalId: data.reversalId ?? null,
        transferReversedCents: data.reversedCents ?? null,
        expectedTransferReversalCents: data.expectedCents ?? null,
      },
    });
  };

  // Legacy tip without a payable, or a platform-hold tip (CareTip reverses those itself).
  if (!payable || !isDestinationChargeModel(payable.chargeModel)) {
    await writeEvidence({ status: "not_applicable" });
    return { outcome: "not_applicable" };
  }
  if (row.status !== TipRefundStatus.succeeded) return { outcome: "pending" };

  const subjectKey = `refund:${params.stripeRefundId}`;
  const common = {
    workflow: "refund" as const,
    subjectKey,
    businessId: row.businessId,
    stripePaymentIntentId: row.stripePaymentIntentId,
    transactionId: row.tipId,
  };

  let refund: Stripe.Refund;
  try {
    refund = await (params.retrieve ?? defaultRetrieve)(params.stripeRefundId);
  } catch (err) {
    if (!params.dryRun) {
      await writeEvidence({ status: "unverified" });
      await recordPaymentDiscrepancy({
        ...common,
        kind: REFUND_REVERSAL_UNVERIFIED,
        details: {
          source: params.source,
          chargeModel: payable.chargeModel,
          error: err instanceof Error ? err.message.slice(0, 200) : "stripe_read_failed",
        },
        alert: false,
      });
    }
    return { outcome: "unverified", transient: await isTransientStripeReadError(err) };
  }

  const assessment = assessDestinationRefundReversal(refund, payable.chargeModel);
  if (!assessment) return { outcome: "pending" };

  if (params.dryRun) return { outcome: assessment.status, assessment };

  // An administrator already decided this refund (loss accepted / handled outside CareTip). Keep that
  // decision unless Stripe now shows the reversal, which supersedes it.
  if (row.transferReversalCheckStatus === "admin_resolved" && assessment.status !== "ok") {
    return { outcome: "admin_resolved", assessment };
  }

  await writeEvidence({
    status: assessment.status,
    reversalId: assessment.reversalId,
    reversedCents: assessment.reversedCents,
    expectedCents: assessment.expectedCents,
  });

  if (assessment.status === "missing" || assessment.status === "short") {
    await recordPaymentDiscrepancy({
      ...common,
      kind: REFUND_WITHOUT_TRANSFER_REVERSAL,
      details: {
        source: params.source,
        chargeModel: payable.chargeModel,
        destinationAccountSuffix: payable.stripeDestinationAccountId?.slice(-8) ?? null,
        refundCents: refund.amount,
        expectedReversalCents: assessment.expectedCents,
        reversedCents: assessment.reversedCents,
        shortfallCents: Math.max(0, assessment.expectedCents - assessment.reversedCents),
        result: assessment.status,
        // Nothing was reversed automatically; an administrator decides (Stripe Dashboard).
        automaticAction: "none",
      },
      alert: true,
    });
    // A later successful read supersedes an earlier failed one.
    await resolvePaymentDiscrepanciesForSubject({
      workflow: "refund",
      subjectKey,
      stillPresentKinds: [REFUND_WITHOUT_TRANSFER_REVERSAL],
      onlyKinds: REVERSAL_KINDS,
    });
  } else {
    await resolvePaymentDiscrepanciesForSubject({
      workflow: "refund",
      subjectKey,
      stillPresentKinds: [],
      onlyKinds: REVERSAL_KINDS,
    });
  }
  return { outcome: assessment.status, assessment };
}

/**
 * Reconciliation pass over destination-payable refunds that were never checked, could not be
 * verified, or are still flagged. Bounded; least recently checked first so a backlog drains and
 * flagged refunds are revisited. Does not depend on PAYMENT_RECONCILIATION_REPAIR (detection only).
 */
export async function recheckPendingRefundTransferReversals(opts?: {
  limit?: number;
  retrieve?: RetrieveRefund;
  /** Wall-clock budget for the pass (default 60 s); the rest waits for the next run. */
  budgetMs?: number;
  /** Restrict to these refunds (admin re-check of one discrepancy). */
  refundIds?: string[];
}): Promise<{
  scanned: number;
  ok: number;
  flagged: number;
  unverified: number;
  notApplicable: number;
  stoppedEarly?: "stripe_unreachable" | "time_budget";
}> {
  const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 500);
  const deadline = Date.now() + Math.max(1_000, opts?.budgetMs ?? 60_000);
  const rows = await prisma.$queryRaw<Array<{ stripe_refund_id: string }>>`
    SELECT r.stripe_refund_id
    FROM tip_refunds r
    JOIN employee_tip_payables p ON p.transaction_id = r.tip_id
    WHERE r.kind = 'refund'
      AND r.status = 'succeeded'
      AND r.stripe_refund_id IS NOT NULL
      AND p.charge_model IN ('destination_employee', 'destination_business')
      AND (
        r.transfer_reversal_check_status IS NULL
        -- unverified: the Stripe read failed. missing/short: re-read so a reversal an admin made
        -- later in the Stripe Dashboard resolves the discrepancy.
        OR r.transfer_reversal_check_status IN ('unverified', 'missing', 'short')
      )
      ${opts?.refundIds?.length ? Prisma.sql`AND r.stripe_refund_id IN (${Prisma.join(opts.refundIds.slice(0, 500))})` : Prisma.empty}
    ORDER BY r.transfer_reversal_checked_at ASC NULLS FIRST, r.occurred_at ASC
    LIMIT ${limit}
  `;
  const summary: Awaited<ReturnType<typeof recheckPendingRefundTransferReversals>> = {
    scanned: 0,
    ok: 0,
    flagged: 0,
    unverified: 0,
    notApplicable: 0,
  };
  let consecutiveUnverified = 0;
  for (const r of rows) {
    if (Date.now() > deadline) {
      summary.stoppedEarly = "time_budget";
      break;
    }
    summary.scanned += 1;
    const { outcome, transient } = await checkRefundTransferReversal({
      stripeRefundId: r.stripe_refund_id,
      source: "reconciliation",
      retrieve: opts?.retrieve,
    });
    // Only Stripe-wide failures trip the breaker; one refund Stripe rejects must not block the rest.
    consecutiveUnverified = outcome === "unverified" && transient ? consecutiveUnverified + 1 : 0;
    if (outcome === "ok") summary.ok += 1;
    else if (outcome === "missing" || outcome === "short") summary.flagged += 1;
    else if (outcome === "unverified") summary.unverified += 1;
    else if (outcome === "not_applicable") summary.notApplicable += 1;
    // Stripe looks unreachable: stop instead of failing every remaining read (they stay queued).
    if (consecutiveUnverified >= 3) {
      summary.stoppedEarly = "stripe_unreachable";
      break;
    }
  }
  return summary;
}
