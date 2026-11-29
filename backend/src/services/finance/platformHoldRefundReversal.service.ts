/**
 * Released platform-hold tips and refunds (partial-refund policy, decision 3b, 2026-11-29).
 *
 * A refund on a platform-hold tip reduces the employee's share (cumulative proportional split). If the
 * employee's transfer was already released, they now hold more than their entitlement. CareTip does
 * NOT reverse that automatically. It records a reversal request (payment discrepancy
 * `platform_hold_refund_reversal_required`, subject `payable:<id>`) with the evidence, and an
 * administrator approves (confirmation + written reason) or rejects it. Only the approved path moves
 * money, through `createApprovedRefundTransferReversal`.
 *
 * Amounts (integer cents), refund side only — dispute recoveries have their own approved workflow:
 *   refundReversed  = reversedCents − succeeded dispute-recovery reversals on this transfer
 *   entitlement     = payableCents − refundedCents          (refundedCents = employee share refunded)
 *   heldByEmployee  = transferredCents − refundReversed
 *   required        = max(0, min(heldByEmployee − entitlement, transferredCents − reversedCents))
 * Recomputed from the ledger every time, so repeated evaluation and repeated approval are idempotent.
 */
import { EmployeeTipChargeModel, PaymentDiscrepancyStatus } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { recordPaymentDiscrepancy, resolvePaymentDiscrepanciesForSubject } from "../payments/paymentDiscrepancy.service.js";

export const PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED = "platform_hold_refund_reversal_required";

export type RefundReversalRequirement = {
  requiredCents: number;
  entitlementCents: number;
  heldByEmployeeCents: number;
  refundReversedCents: number;
  disputeRecoveredCents: number;
  reversibleCents: number;
};

/** Pure: what has to come back from the employee because of refunds. */
export function computeRefundReversalRequirement(row: {
  payableCents: number;
  refundedCents: number;
  transferredCents: number;
  reversedCents: number;
  disputeRecoveredCents: number;
}): RefundReversalRequirement {
  const disputeRecovered = Math.max(0, Math.min(row.disputeRecoveredCents, row.reversedCents));
  const refundReversed = Math.max(0, row.reversedCents - disputeRecovered);
  const entitlement = Math.max(0, row.payableCents - row.refundedCents);
  const held = Math.max(0, row.transferredCents - refundReversed);
  const reversible = Math.max(0, row.transferredCents - row.reversedCents);
  const required = Math.max(0, Math.min(held - entitlement, reversible));
  return {
    requiredCents: required,
    entitlementCents: entitlement,
    heldByEmployeeCents: held,
    refundReversedCents: refundReversed,
    disputeRecoveredCents: disputeRecovered,
    reversibleCents: reversible,
  };
}

async function disputeRecoveredCentsForTransfer(stripeTransferId: string | null): Promise<number> {
  if (!stripeTransferId) return 0;
  const agg = await prisma.stripeDisputeRecoveryAttempt.aggregate({
    where: { stripeTransferId, status: "succeeded" },
    _sum: { amountCents: true },
  });
  return agg._sum.amountCents ?? 0;
}

async function loadRequirement(payableId: string) {
  const row = await prisma.employeeTipPayable.findUnique({ where: { id: payableId } });
  if (!row) return null;
  const disputeRecovered = await disputeRecoveredCentsForTransfer(row.stripeTransferId);
  return { row, requirement: computeRefundReversalRequirement({ ...row, disputeRecoveredCents: disputeRecovered }) };
}

/**
 * Records, refreshes or resolves the reversal request for one payable. Never moves money.
 * A request an administrator rejected stays closed unless the required amount grows beyond what
 * they rejected (a new refund) — then it is reopened for a fresh decision.
 */
export async function evaluatePlatformHoldRefundReversal(payableId: string): Promise<RefundReversalRequirement | null> {
  const loaded = await loadRequirement(payableId);
  if (!loaded) return null;
  const { row, requirement } = loaded;
  const subjectKey = `payable:${row.id}`;
  const applies = row.chargeModel === EmployeeTipChargeModel.platform_hold && Boolean(row.stripeTransferId) && row.transferredCents > 0;

  if (!applies || requirement.requiredCents <= 0) {
    await resolvePaymentDiscrepanciesForSubject({
      workflow: "refund",
      subjectKey,
      stillPresentKinds: [],
      onlyKinds: [PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED],
    });
    return requirement;
  }

  const existing = await prisma.paymentDiscrepancy.findFirst({
    where: { workflow: "refund", kind: PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED, subjectKey },
    select: { id: true, adminResolution: true, details: true },
  });
  const rejectedAt = (existing?.details as Record<string, unknown> | null)?.rejectedRequiredCents;
  if (existing?.adminResolution === "reversal_rejected" && typeof rejectedAt === "number" && requirement.requiredCents > rejectedAt) {
    // More was refunded after the rejection: the earlier decision does not cover this amount.
    await prisma.paymentDiscrepancy.update({
      where: { id: existing.id },
      data: { status: PaymentDiscrepancyStatus.open, resolvedAt: null, adminResolution: null, adminResolutionNote: null, adminResolvedBy: null, adminResolvedAt: null },
    });
  }

  await recordPaymentDiscrepancy({
    workflow: "refund",
    kind: PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED,
    subjectKey,
    businessId: row.businessId,
    stripePaymentIntentId: row.stripePaymentIntentId,
    transactionId: row.transactionId,
    details: {
      requiredCents: requirement.requiredCents,
      employeeRefundedShareCents: row.refundedCents,
      feeRefundedShareCents: row.feeRefundedCents,
      payableCents: row.payableCents,
      transferredCents: row.transferredCents,
      reversedCents: row.reversedCents,
      refundReversedCents: requirement.refundReversedCents,
      disputeRecoveredCents: requirement.disputeRecoveredCents,
      entitlementCents: requirement.entitlementCents,
      transferSuffix: row.stripeTransferId?.slice(-8) ?? null,
      ...(typeof rejectedAt === "number" && existing?.adminResolution === "reversal_rejected" ? { rejectedRequiredCents: rejectedAt } : {}),
      automaticAction: "none — requires administrator approval",
    },
    alert: true,
  });
  return requirement;
}

export type RefundReversalApprovalErrorCode =
  | "NOT_PLATFORM_HOLD"
  | "NOT_RELEASED"
  | "NOTHING_TO_REVERSE"
  | "STRIPE_NOTHING_REVERSIBLE"
  | "APPROVAL_STALE"
  | "RETRY_LIMIT";

export class RefundReversalApprovalError extends Error {
  constructor(
    readonly code: RefundReversalApprovalErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** Definite Stripe refusals allowed per (payable, target) before approvals stop for investigation. */
export const MAX_DEFINITE_REFUND_REVERSAL_REFUSALS = 5;

export function refundReversalIdempotencyBase(payableId: string, targetRefundReversedCents: number): string {
  return `emp_tip_refund_reversal:${payableId}:${targetRefundReversedCents}`;
}

/**
 * Number of recorded DEFINITE Stripe refusals for this payable and target (review M2). Each one burned
 * its key (Stripe replays the stored refusal for 24 h), so the next key is `<base>:r<N>`. Uncertain
 * failures are not counted: the retry must reuse their key and the transfer is read first (adoption).
 */
async function definiteRefusalsFor(payableId: string, base: string): Promise<number> {
  const requests = await prisma.paymentDiscrepancy.findMany({
    where: { subjectKey: `payable:${payableId}`, kind: PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED },
    select: { id: true },
  });
  if (requests.length === 0) return 0;
  const failed = await prisma.paymentDiscrepancyAction.findMany({
    where: { discrepancyId: { in: requests.map((r) => r.id) }, action: "approve_reversal", outcome: "failed" },
    select: { result: true },
  });
  return failed.filter((a) => {
    const r = (a.result ?? {}) as Record<string, unknown>;
    return r.stripeRefusal === "definite" && typeof r.idempotencyKey === "string" && (r.idempotencyKey === base || r.idempotencyKey.startsWith(`${base}:r`));
  }).length;
}

export type ApprovedRefundReversalResult = {
  /** Amount the administrator approved (= the requirement at the moment of the check). */
  approvedAmountCents: number;
  /** Amount actually reversed in Stripe (can be less: only what Stripe still shows as reversible). */
  amountCents: number;
  stripeReversalId: string;
  adopted: boolean;
  idempotencyKey: string;
  requirementBefore: RefundReversalRequirement;
  requirementAfter: RefundReversalRequirement | null;
};

/**
 * Executes an administrator-approved reversal for one payable (called by the recovery service, which
 * holds the per-discrepancy lease and records the approval, reason and outcome). Revalidates the
 * ledger and Stripe immediately before acting.
 *
 * Review M1: the approval is bound to the amount the administrator reviewed. If the current requirement
 * differs (a refund arrived, or one failed, after the page was loaded) the approval is stale and nothing
 * is sent to Stripe; the administrator must review the new amount. The reversal is for exactly the
 * approved amount (or less, if Stripe shows less reversible), never more — even if the requirement
 * grows while the request is in flight; the difference stays open for a separate approval.
 */
export async function executeApprovedPlatformHoldRefundReversal(input: {
  payableId: string;
  approvedByUserId: string;
  approvalRef: string;
  approvedAmountCents: number;
}): Promise<ApprovedRefundReversalResult> {
  if (!Number.isSafeInteger(input.approvedAmountCents) || input.approvedAmountCents <= 0) {
    throw new RefundReversalApprovalError("APPROVAL_STALE", "The approved amount is not valid.", { approvedAmountCents: input.approvedAmountCents });
  }
  const loaded = await loadRequirement(input.payableId);
  if (!loaded) throw new RefundReversalApprovalError("NOTHING_TO_REVERSE", "Payable not found.");
  const { row, requirement } = loaded;
  if (row.chargeModel !== EmployeeTipChargeModel.platform_hold) throw new RefundReversalApprovalError("NOT_PLATFORM_HOLD", "Not a platform-hold tip.");
  if (!row.stripeTransferId || row.transferredCents <= 0) throw new RefundReversalApprovalError("NOT_RELEASED", "The employee transfer was not released.");
  if (requirement.requiredCents <= 0) throw new RefundReversalApprovalError("NOTHING_TO_REVERSE", "Nothing to reverse any more.");
  if (requirement.requiredCents !== input.approvedAmountCents) {
    throw new RefundReversalApprovalError(
      "APPROVAL_STALE",
      "The amount to reverse has changed since you reviewed it. Review the new amount and approve again.",
      { approvedAmountCents: input.approvedAmountCents, currentRequiredCents: requirement.requiredCents },
    );
  }

  const target = requirement.refundReversedCents + input.approvedAmountCents;
  const base = refundReversalIdempotencyBase(row.id, target);
  const refusals = await definiteRefusalsFor(row.id, base);
  if (refusals >= MAX_DEFINITE_REFUND_REVERSAL_REFUSALS) {
    throw new RefundReversalApprovalError(
      "RETRY_LIMIT",
      `Stripe refused this reversal ${refusals} times. Investigate the connected account before trying again, or reject the request.`,
      { definiteRefusals: refusals, idempotencyBase: base },
    );
  }
  const idempotencyKey = refusals > 0 ? `${base}:r${refusals}` : base;

  const { createApprovedRefundTransferReversal } = await import("../employeeTipRelease.service.js");
  const reversal = await createApprovedRefundTransferReversal({
    payableId: row.id,
    stripeTransferId: row.stripeTransferId,
    expectedDestinationAccountId: row.stripeDestinationAccountId,
    ledgerTransferredCents: row.transferredCents,
    ledgerReversedCents: row.reversedCents,
    amountCents: input.approvedAmountCents,
    targetRefundReversedCents: target,
    approvedByUserId: input.approvedByUserId,
    approvalRef: input.approvalRef,
    idempotencyKey,
  });
  if (!reversal) throw new RefundReversalApprovalError("STRIPE_NOTHING_REVERSIBLE", "Stripe shows nothing left to reverse on this transfer.");
  // Never record more than was approved (an adopted reversal carries the same target, so it matches).
  const recorded = Math.min(reversal.amount, input.approvedAmountCents);

  // Record it under the payable lock. Recomputed against the current row so a concurrent change
  // cannot push reversedCents past what was transferred.
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM employee_tip_payables WHERE id = ${row.id} FOR UPDATE`;
    const current = await tx.employeeTipPayable.findUniqueOrThrow({ where: { id: row.id } });
    await tx.employeeTipPayable.update({
      where: { id: row.id },
      data: { reversedCents: Math.min(current.transferredCents, current.reversedCents + recorded) },
    });
  });
  const requirementAfter = await evaluatePlatformHoldRefundReversal(row.id);
  return {
    approvedAmountCents: input.approvedAmountCents,
    amountCents: recorded,
    stripeReversalId: reversal.id,
    adopted: reversal.adopted,
    idempotencyKey,
    requirementBefore: requirement,
    requirementAfter,
  };
}

/**
 * Reconciliation pass: released platform-hold tips with refunds (bounded). Never moves money.
 *
 * Review L2: candidates are chosen in SQL so every eligible row is eventually visited, however many
 * there are. A row is a candidate when the ledger shows a refund-reversal requirement (same arithmetic
 * as computeRefundReversalRequirement) or its request is still open (it may need closing). Rows are
 * visited least-recently-evaluated first: never-evaluated rows (no request yet) first, then by the
 * request's last_seen_at, which every evaluation refreshes, so the window rotates deterministically.
 */
export async function recheckPlatformHoldRefundReversals(opts?: { limit?: number }): Promise<{ scanned: number; required: number }> {
  const limit = Math.min(Math.max(opts?.limit ?? 200, 1), 1000);
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    WITH cand AS (
      SELECT p.id,
             p.transferred_cents
               - GREATEST(p.reversed_cents - LEAST(COALESCE(a.recovered, 0), p.reversed_cents), 0)
               - GREATEST(p.payable_cents - p.refunded_cents, 0) AS over_held,
             p.transferred_cents - p.reversed_cents AS reversible
      FROM employee_tip_payables p
      LEFT JOIN (
        SELECT stripe_transfer_id, SUM(amount_cents) AS recovered
        FROM stripe_dispute_recovery_attempts
        WHERE status = 'succeeded'
        GROUP BY stripe_transfer_id
      ) a ON a.stripe_transfer_id = p.stripe_transfer_id
      WHERE p.charge_model = 'platform_hold' AND p.transferred_cents > 0 AND p.refunded_cents > 0
        AND p.stripe_transfer_id IS NOT NULL
    )
    SELECT c.id
    FROM cand c
    LEFT JOIN payment_discrepancies d
      ON d.workflow = 'refund' AND d.kind = ${PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED} AND d.subject_key = 'payable:' || c.id
    WHERE LEAST(c.over_held, c.reversible) > 0 OR d.status = 'open'
    ORDER BY d.last_seen_at ASC NULLS FIRST, c.id ASC
    LIMIT ${limit}
  `;
  let required = 0;
  for (const r of rows) {
    const req = await evaluatePlatformHoldRefundReversal(r.id);
    if (req && req.requiredCents > 0) required += 1;
  }
  return { scanned: rows.length, required };
}
