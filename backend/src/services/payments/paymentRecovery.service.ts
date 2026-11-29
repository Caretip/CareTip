/**
 * Administrator-controlled recovery for payment discrepancies (audit P2 reconciliation recovery).
 *
 * Three kinds of action, by risk:
 *
 *   recheck            Read-only re-verification against Stripe. Never changes money or ledger
 *                      amounts; it can only resolve a discrepancy that is no longer present (and
 *                      refresh evidence). The hourly reconciliation does the same automatically.
 *   repair             Re-runs the SAME verified webhook handler for that one subject (tip / QR
 *                      order). Can create a ledger row, apply Stripe refunds that already happened
 *                      (which may reverse a released platform-hold transfer under the existing refund
 *                      policy), or start a refund CareTip already decided on. Therefore: platform
 *                      admin + explicit confirmation + written reason, recorded before it runs.
 *   record_resolution  The administrator records a decision (e.g. loss accepted after a Stripe
 *                      Dashboard refund without transfer reversal). Moves no money. Stops automatic
 *                      reopening of that discrepancy.
 *
 * Never: automatic transfer reversals, payouts, or any corrective money movement without an
 * administrator. PAYMENT_RECONCILIATION_REPAIR stays off by default and is not changed here.
 */
import { PaymentDiscrepancyStatus, Prisma } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { tryAcquirePaymentOperationLease, releasePaymentOperationLease } from "../../lib/payments/operationLease.js";
import { writeAuditLog } from "../audit.service.js";

export type RecoveryAction = "recheck" | "repair" | "record_resolution" | "approve_reversal" | "reject_reversal";

export const RECOVERY_RESOLUTIONS = [
  /** The administrator corrected it in Stripe; CareTip re-verifies before resolving. */
  "corrected_in_stripe",
  /** CareTip accepts the loss (e.g. refund paid from the platform balance, transfer not reversed). */
  "loss_accepted",
  /** Investigated: not a real problem. */
  "not_an_issue",
  /** Settled outside CareTip (e.g. with the business directly). */
  "handled_outside_caretip",
] as const;
export type RecoveryResolution = (typeof RECOVERY_RESOLUTIONS)[number];

type KindPolicy = {
  /** Read-only re-verification exists for this kind. */
  recheck: boolean;
  /** An admin-approved repair through the verified handler exists for this kind. */
  repair: boolean;
  /** Why a repair is sensitive (shown to the administrator before confirming). */
  repairEffect?: string;
  /**
   * Released platform-hold refund reversal request: approve (moves money, confirmation + reason)
   * or reject (reason). Replaces record_resolution for this kind so there is one decision path.
   */
  reversal?: boolean;
};

/** Explicit per-kind policy. Unknown kinds get record_resolution only (fail safe). */
export const RECOVERY_POLICY: Record<string, KindPolicy> = {
  // Tips (Checkout Session known): repair = re-run handleSuccessfulTipPayment / refund catch-up.
  tip_missing: { recheck: true, repair: true, repairEffect: "Records the tip through the verified webhook path. An ineligible tip is refunded to the guest instead." },
  tip_pending_but_paid: { recheck: true, repair: false },
  tip_amount_mismatch: { recheck: true, repair: false },
  tip_currency_mismatch: { recheck: true, repair: false },
  tip_refund_mismatch: { recheck: true, repair: true, repairEffect: "Applies refunds that already succeeded in Stripe to the ledger (proportional split). It never reverses a transfer: a released platform-hold tip gets a separate reversal request that needs its own approval." },
  failed_tip_not_refunded: { recheck: true, repair: false },
  tip_recorded_for_unpaid_session: { recheck: true, repair: false },
  local_tip_without_stripe_payment: { recheck: false, repair: false },
  // QR print orders.
  paid_session_without_order: { recheck: true, repair: false },
  paid_session_pending_order: { recheck: true, repair: true, repairEffect: "Runs the verified QR checkout handler: marks the order paid, holds it for review, or refunds a duplicate payment." },
  order_amount_mismatch: { recheck: true, repair: false },
  order_currency_mismatch: { recheck: true, repair: false },
  order_refund_mismatch: { recheck: true, repair: true, repairEffect: "Applies refunds that already succeeded in Stripe to the QR order ledger." },
  order_dispute_not_recorded: { recheck: true, repair: false },
  duplicate_payment_unrefunded: { recheck: true, repair: false },
  order_paid_without_payment: { recheck: true, repair: false },
  multiple_paid_sessions: { recheck: false, repair: false },
  // Refunds.
  refund_without_transfer_reversal: { recheck: true, repair: false },
  refund_reversal_unverified: { recheck: true, repair: false },
  refund_operation_failed: { recheck: false, repair: false },
  refund_failed_after_transfer_reversal: { recheck: false, repair: false },
  // Partial-refund allocation (2026-11-29). Subject "payable:<id>".
  application_fee_not_refunded: { recheck: true, repair: false },
  application_fee_partially_refunded: { recheck: true, repair: false },
  refund_allocation_unverified: { recheck: true, repair: false },
  platform_hold_refund_reversal_required: { recheck: true, repair: false, reversal: true },
};

export function recoveryPolicyFor(kind: string): KindPolicy {
  return RECOVERY_POLICY[kind] ?? { recheck: false, repair: false };
}

export class PaymentRecoveryError extends Error {
  constructor(
    readonly code:
      | "NOT_FOUND"
      | "ACTION_NOT_ALLOWED"
      | "CONFIRMATION_REQUIRED"
      | "REASON_REQUIRED"
      | "INVALID_RESOLUTION"
      | "ALREADY_RESOLVED"
      | "IN_PROGRESS"
      | "REVERSAL_NOT_POSSIBLE"
      | "APPROVED_AMOUNT_REQUIRED"
      | "APPROVAL_STALE"
      | "REVERSAL_RETRY_LIMIT",
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** Largest amount (cents) an approval may name; far above any tip (max 500 EUR). Rejects absurd input. */
const MAX_APPROVED_AMOUNT_CENTS = 10_000_000;

export function availableRecoveryActions(d: { kind: string; status: PaymentDiscrepancyStatus; stripeCheckoutSessionId: string | null; subjectKey: string }): RecoveryAction[] {
  const policy = recoveryPolicyFor(d.kind);
  const out: RecoveryAction[] = [];
  // A re-check needs something to read back: the Checkout Session, the refund id or the payable.
  const hasSubjectToRead =
    Boolean(d.stripeCheckoutSessionId) || d.subjectKey.startsWith("refund:") || d.subjectKey.startsWith("payable:");
  if (policy.recheck && hasSubjectToRead) out.push("recheck");
  if (d.status === PaymentDiscrepancyStatus.open) {
    if (policy.reversal) {
      out.push("approve_reversal", "reject_reversal");
      return out;
    }
    if (policy.repair && d.stripeCheckoutSessionId) out.push("repair");
    out.push("record_resolution");
  }
  return out;
}

export type RecoveryActionResult = {
  actionId: string;
  /** `partial`: an approved reversal moved money but less than the approved amount. */
  outcome: "succeeded" | "partial" | "no_change" | "failed";
  discrepancyStatus: PaymentDiscrepancyStatus;
  detail?: Record<string, unknown>;
};

async function runRecheck(d: { kind: string; subjectKey: string; stripeCheckoutSessionId: string | null }): Promise<Record<string, unknown>> {
  if (d.subjectKey.startsWith("payable:")) {
    // Partial-refund allocation: recompute from the ledger + a fresh Stripe read, then re-evaluate
    // any released platform-hold reversal requirement. Neither step moves money.
    const payableId = d.subjectKey.slice("payable:".length);
    const payable = await prisma.employeeTipPayable.findUnique({ where: { id: payableId }, select: { transactionId: true } });
    if (!payable) return { payable: "missing" };
    const { resyncTipRefundAllocation } = await import("../finance/tipRefunds.service.js");
    await resyncTipRefundAllocation(payable.transactionId);
    const { evaluatePlatformHoldRefundReversal } = await import("../finance/platformHoldRefundReversal.service.js");
    const requirement = await evaluatePlatformHoldRefundReversal(payableId);
    const after = await prisma.employeeTipPayable.findUnique({
      where: { id: payableId },
      select: { refundedCents: true, feeRefundedCents: true, refundAllocationStatus: true },
    });
    return { allocation: after, reversalRequiredCents: requirement?.requiredCents ?? null };
  }
  if (d.subjectKey.startsWith("refund:")) {
    const refundId = d.subjectKey.slice("refund:".length);
    const { recheckPendingRefundTransferReversals, checkRefundTransferReversal } = await import(
      "../finance/refundTransferReversal.service.js"
    );
    const summary = await recheckPendingRefundTransferReversals({ refundIds: [refundId], limit: 1 });
    if (summary.scanned === 0) {
      // Not in the re-check queue (e.g. already admin-resolved): check it directly.
      const r = await checkRefundTransferReversal({ stripeRefundId: refundId, source: "reconciliation" });
      return { refund: r.outcome };
    }
    return { refund: summary };
  }
  const { reconcileSingleCheckoutSession } = await import("./paymentReconciliation.service.js");
  const r = await reconcileSingleCheckoutSession(d.stripeCheckoutSessionId!, { repair: false });
  return { workflow: r.workflow, discrepanciesOpen: r.summary.discrepanciesOpen };
}

/**
 * Runs one recovery action on one discrepancy. Every attempt is recorded (who, what, why, outcome)
 * in payment_discrepancy_actions and the audit log, including rejected and failed ones.
 */
export async function executeRecoveryAction(input: {
  discrepancyId: string;
  action: RecoveryAction;
  actorUserId: string;
  note?: string;
  resolution?: string;
  confirm?: boolean;
  /**
   * approve_reversal only (review M1): the reversal amount the administrator reviewed on screen. The
   * reversal runs only if it still equals the current requirement; otherwise the approval is stale.
   */
  approvedAmountCents?: unknown;
}): Promise<RecoveryActionResult> {
  const d = await prisma.paymentDiscrepancy.findUnique({ where: { id: input.discrepancyId } });
  if (!d) throw new PaymentRecoveryError("NOT_FOUND", "Discrepancy not found.");
  const note = input.note?.trim().slice(0, 1000) || null;
  const policy = recoveryPolicyFor(d.kind);

  const reject = async (code: PaymentRecoveryError["code"], message: string, details: Record<string, unknown> = {}): Promise<never> => {
    await prisma.paymentDiscrepancyAction.create({
      data: {
        discrepancyId: d.id,
        action: input.action,
        outcome: "rejected",
        actorUserId: input.actorUserId,
        resolution: input.resolution?.slice(0, 48) ?? null,
        note,
        result: { code, ...details } as Prisma.InputJsonValue,
        completedAt: new Date(),
      },
    });
    throw new PaymentRecoveryError(code, message, details);
  };

  if (!availableRecoveryActions(d).includes(input.action)) {
    return reject(
      d.status !== PaymentDiscrepancyStatus.open && input.action !== "recheck" ? "ALREADY_RESOLVED" : "ACTION_NOT_ALLOWED",
      `Action ${input.action} is not available for ${d.kind} (${d.status}).`,
    );
  }
  if (input.action === "repair" || input.action === "approve_reversal") {
    if (input.confirm !== true) return reject("CONFIRMATION_REQUIRED", input.action === "repair" ? "Confirm the repair." : "Confirm the transfer reversal.");
    if (!note || note.length < 10) return reject("REASON_REQUIRED", "Give a reason of at least 10 characters.");
  }
  let approvedAmountCents: number | null = null;
  if (input.action === "approve_reversal") {
    const raw = input.approvedAmountCents;
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0 || raw > MAX_APPROVED_AMOUNT_CENTS) {
      return reject("APPROVED_AMOUNT_REQUIRED", "Approve the exact amount shown (whole cents). Reload the request and try again.", {
        approvedAmountCents: typeof raw === "number" && Number.isFinite(raw) ? raw : null,
      });
    }
    approvedAmountCents = raw;
  }
  if (input.action === "reject_reversal" && (!note || note.length < 10)) {
    return reject("REASON_REQUIRED", "Give a reason of at least 10 characters.");
  }
  let resolution: RecoveryResolution | null = null;
  if (input.action === "record_resolution") {
    if (!RECOVERY_RESOLUTIONS.includes(input.resolution as RecoveryResolution)) {
      return reject("INVALID_RESOLUTION", "Choose a resolution.");
    }
    resolution = input.resolution as RecoveryResolution;
    if (!note || note.length < 10) return reject("REASON_REQUIRED", "Give a reason of at least 10 characters.");
  }

  // One action per discrepancy at a time, across instances.
  const lease = await tryAcquirePaymentOperationLease(`discrepancy_action:${d.id}`, 5 * 60_000);
  if (!lease) return reject("IN_PROGRESS", "Another action on this discrepancy is running.");
  // Re-read under the lease: an action that finished between our first read and the lease (e.g. a
  // concurrent approval) may have resolved the discrepancy. Acting on the stale read would report a
  // status change we did not cause. Outcomes are judged against this state.
  const current = await prisma.paymentDiscrepancy.findUnique({ where: { id: d.id } });
  if (!current || !availableRecoveryActions(current).includes(input.action)) {
    await releasePaymentOperationLease(lease).catch(() => {});
    return reject("ALREADY_RESOLVED", `Action ${input.action} is no longer available for ${d.kind}.`);
  }
  const statusAtStart = current.status;

  // Recorded before anything runs, so an approval is on file even if the process dies mid-way.
  const action = await prisma.paymentDiscrepancyAction.create({
    data: {
      discrepancyId: d.id,
      action: input.action,
      outcome: "started",
      actorUserId: input.actorUserId,
      resolution,
      note,
      result: {
        kind: d.kind,
        subjectKey: d.subjectKey,
        statusBefore: statusAtStart,
        ...(approvedAmountCents != null ? { approvedAmountCents } : {}),
      } as Prisma.InputJsonValue,
    },
  });

  let outcome: RecoveryActionResult["outcome"] = "no_change";
  let detail: Record<string, unknown> = {};
  /** Set when an approved reversal moved money: decides "succeeded" vs "partial" (review L3). */
  let movedMoney: { approved: number; reversed: number } | null = null;
  try {
    if (input.action === "recheck") {
      detail = await runRecheck(d);
    } else if (input.action === "repair") {
      const { reconcileSingleCheckoutSession } = await import("./paymentReconciliation.service.js");
      const r = await reconcileSingleCheckoutSession(d.stripeCheckoutSessionId!, { repair: true });
      detail = { workflow: r.workflow, repaired: r.summary.repaired, discrepanciesOpen: r.summary.discrepanciesOpen, repairEffect: policy.repairEffect };
    } else if (input.action === "approve_reversal") {
      // Decision 3b: the only refund-related transfer reversal, after explicit approval. The service
      // revalidates ledger + Stripe immediately before acting and uses an idempotent Stripe key.
      const payableId = d.subjectKey.slice("payable:".length);
      const { executeApprovedPlatformHoldRefundReversal, RefundReversalApprovalError } = await import(
        "../finance/platformHoldRefundReversal.service.js"
      );
      try {
        const r = await executeApprovedPlatformHoldRefundReversal({
          payableId,
          approvedByUserId: input.actorUserId,
          approvalRef: action.id,
          approvedAmountCents: approvedAmountCents!,
        });
        movedMoney = { approved: r.approvedAmountCents, reversed: r.amountCents };
        detail = {
          approvedAmountCents: r.approvedAmountCents,
          requestedCents: r.approvedAmountCents,
          reversedCents: r.amountCents,
          remainingCents: Math.max(0, r.approvedAmountCents - r.amountCents),
          stillRequiredCents: r.requirementAfter?.requiredCents ?? 0,
          stripeReversalId: r.stripeReversalId,
          adoptedExistingReversal: r.adopted,
          idempotencyKey: r.idempotencyKey,
          requiredCentsBefore: r.requirementBefore.requiredCents,
        };
      } catch (err) {
        if (err instanceof RefundReversalApprovalError && err.code === "APPROVAL_STALE") {
          throw new PaymentRecoveryError("APPROVAL_STALE", err.message, err.details);
        }
        if (err instanceof RefundReversalApprovalError && err.code === "RETRY_LIMIT") {
          throw new PaymentRecoveryError("REVERSAL_RETRY_LIMIT", err.message, err.details);
        }
        if (err instanceof RefundReversalApprovalError) {
          detail = { reversal: err.code, message: err.message };
          // Nothing to reverse any more (e.g. already reversed): re-evaluate so the request closes.
          const { evaluatePlatformHoldRefundReversal } = await import("../finance/platformHoldRefundReversal.service.js");
          await evaluatePlatformHoldRefundReversal(payableId);
        } else {
          throw err;
        }
      }
    } else if (input.action === "reject_reversal") {
      const payableId = d.subjectKey.slice("payable:".length);
      const { evaluatePlatformHoldRefundReversal } = await import("../finance/platformHoldRefundReversal.service.js");
      const requirement = await evaluatePlatformHoldRefundReversal(payableId);
      const fresh = await prisma.paymentDiscrepancy.findUniqueOrThrow({ where: { id: d.id }, select: { details: true } });
      await prisma.paymentDiscrepancy.update({
        where: { id: d.id },
        data: {
          status: PaymentDiscrepancyStatus.resolved,
          resolvedAt: new Date(),
          adminResolution: "reversal_rejected",
          adminResolutionNote: note,
          adminResolvedBy: input.actorUserId,
          adminResolvedAt: new Date(),
          details: {
            ...((fresh.details as Record<string, unknown> | null) ?? {}),
            rejectedRequiredCents: requirement?.requiredCents ?? 0,
          } as Prisma.InputJsonValue,
        },
      });
      detail = { rejectedRequiredCents: requirement?.requiredCents ?? 0, movedMoney: false };
    } else {
      // record_resolution
      if (resolution === "corrected_in_stripe") {
        // Never take "fixed in Stripe" on trust: re-verify; it resolves only if Stripe agrees.
        detail = { verification: await runRecheck(d) };
      } else {
        await prisma.paymentDiscrepancy.update({
          where: { id: d.id },
          data: {
            status: PaymentDiscrepancyStatus.resolved,
            resolvedAt: new Date(),
            adminResolution: resolution,
            adminResolutionNote: note,
            adminResolvedBy: input.actorUserId,
            adminResolvedAt: new Date(),
          },
        });
        if (d.subjectKey.startsWith("refund:")) {
          // Keep the reversal evidence but stop automatic re-checks from reopening the decision.
          await prisma.tipRefund.updateMany({
            where: { stripeRefundId: d.subjectKey.slice("refund:".length) },
            data: { transferReversalCheckStatus: "admin_resolved", transferReversalCheckedAt: new Date() },
          });
        }
      }
    }
    const after = await prisma.paymentDiscrepancy.findUniqueOrThrow({ where: { id: d.id }, select: { status: true } });
    if (movedMoney) {
      // Money moved: never report "no change", even if the request stays open (review L3).
      outcome = movedMoney.reversed < movedMoney.approved ? "partial" : "succeeded";
      detail.finalStatus = after.status;
    } else {
      outcome = after.status !== statusAtStart ? "succeeded" : "no_change";
    }
    await prisma.paymentDiscrepancyAction.update({
      where: { id: action.id },
      data: {
        outcome,
        result: { kind: d.kind, subjectKey: d.subjectKey, statusBefore: statusAtStart, statusAfter: after.status, ...detail } as Prisma.InputJsonValue,
        completedAt: new Date(),
      },
    });
    await writeAuditLog({
      userId: input.actorUserId,
      action: `payment_discrepancy.${input.action}`,
      metadata: JSON.stringify({
        discrepancyId: d.id,
        kind: d.kind,
        outcome,
        statusAfter: after.status,
        resolution,
        ...(approvedAmountCents != null ? { approvedAmountCents, reversedCents: movedMoney?.reversed ?? 0 } : {}),
      }),
    });
    return { actionId: action.id, outcome, discrepancyStatus: after.status, detail };
  } catch (err) {
    if (err instanceof PaymentRecoveryError) {
      // A refusal decided inside the action (stale approval, retry limit): nothing was sent to Stripe.
      await prisma.paymentDiscrepancyAction.update({
        where: { id: action.id },
        data: { outcome: "rejected", result: { kind: d.kind, code: err.code, ...err.details } as Prisma.InputJsonValue, completedAt: new Date() },
      });
      await writeAuditLog({
        userId: input.actorUserId,
        action: `payment_discrepancy.${input.action}`,
        metadata: JSON.stringify({ discrepancyId: d.id, kind: d.kind, outcome: "rejected", code: err.code, ...err.details }),
      });
      throw err;
    }
    const { RefundReversalStripeError } = await import("../employeeTipRelease.service.js");
    const stripeFailure =
      err instanceof RefundReversalStripeError
        ? {
            stripeRefusal: err.definite ? "definite" : "uncertain",
            idempotencyKey: err.idempotencyKey,
            stripeStatusCode: err.statusCode,
            stripeCode: err.stripeCode,
            ...(approvedAmountCents != null ? { approvedAmountCents } : {}),
          }
        : {};
    await prisma.paymentDiscrepancyAction.update({
      where: { id: action.id },
      data: {
        outcome: "failed",
        result: { kind: d.kind, error: err instanceof Error ? err.message.slice(0, 300) : "failed", ...stripeFailure } as Prisma.InputJsonValue,
        completedAt: new Date(),
      },
    });
    await writeAuditLog({
      userId: input.actorUserId,
      action: `payment_discrepancy.${input.action}`,
      metadata: JSON.stringify({ discrepancyId: d.id, kind: d.kind, outcome: "failed" }),
    });
    const status = (await prisma.paymentDiscrepancy.findUnique({ where: { id: d.id }, select: { status: true } }))?.status ?? d.status;
    return { actionId: action.id, outcome: "failed", discrepancyStatus: status, detail: { error: err instanceof Error ? err.message.slice(0, 300) : "failed" } };
  } finally {
    await releasePaymentOperationLease(lease).catch(() => {});
  }
}

export async function listRecoveryActions(discrepancyId: string) {
  return prisma.paymentDiscrepancyAction.findMany({
    where: { discrepancyId },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
}
