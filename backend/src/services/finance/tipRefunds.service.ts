/**
 * Tip refund / chargeback / dispute ledger — Stripe SSOT.
 * Never invent rows from tip status=failed.
 */
import Stripe from "stripe";
import { Prisma, TipRefundKind, TipRefundStatus } from "@prisma/client";
import { prisma } from "../../prisma.js";

export type TipRefundListItem = {
  id: string;
  businessId: string;
  businessName: string;
  tipId: string | null;
  stripeRefundId: string | null;
  stripePaymentIntentId: string | null;
  stripeChargeId: string | null;
  stripeDisputeId: string | null;
  kind: TipRefundKind;
  status: TipRefundStatus;
  amountEur: number;
  originalAmountEur: number | null;
  currency: string;
  reason: string | null;
  occurredAt: string;
};

async function resolveBusinessFromPaymentIntent(
  paymentIntentId: string | null | undefined,
): Promise<{ businessId: string; tipId: string; amountEur: number } | null> {
  if (!paymentIntentId?.trim()) return null;
  const tip = await prisma.transaction.findFirst({
    where: { stripePaymentIntentId: paymentIntentId.trim() },
    select: { id: true, businessId: true, amount: true },
  });
  if (!tip) return null;
  return {
    businessId: tip.businessId,
    tipId: tip.id,
    amountEur: Number(tip.amount),
  };
}

/**
 * Dashboard figures are net of refunds and lost disputes, so a recorded return must not wait for the
 * cache TTL. Fire-and-forget like the new-tip path (emitTip): never blocks or fails the ledger write.
 */
function refreshBusinessFiguresAfterReturn(businessId: string): void {
  void import("../business.service.js")
    .then(({ invalidateBusinessStatsTipCaches, invalidateBusinessStatsRosterCache }) => {
      invalidateBusinessStatsTipCaches(businessId);
      invalidateBusinessStatsRosterCache(businessId);
    })
    .catch(() => undefined);
}

export async function upsertStripeRefundEvent(input: {
  stripeRefundId: string;
  stripePaymentIntentId?: string | null;
  stripeChargeId?: string | null;
  amountCents: number;
  currency?: string;
  status: string;
  reason?: string | null;
  occurredAt: Date;
  /** When known from eligibility path */
  businessId?: string | null;
  tipId?: string | null;
  /** Audit trail for the transfer-reversal check (P1-2). */
  reversalCheckSource?: "webhook" | "reconciliation" | "backfill";
}): Promise<void> {
  const linked =
    (await resolveBusinessFromPaymentIntent(input.stripePaymentIntentId)) ??
    (input.businessId
      ? {
          businessId: input.businessId,
          tipId: input.tipId ?? null,
          amountEur: input.amountCents / 100,
        }
      : null);
  if (!linked?.businessId) {
    const { applyPhysicalQrRefundEvent } = await import("../physicalQr/physicalQrPayments.service.js");
    if (await applyPhysicalQrRefundEvent(input)) return;
    console.warn("[tipRefunds] skip refund — no business link", {
      stripeRefundId: input.stripeRefundId,
      paymentIntentId: input.stripePaymentIntentId,
    });
    return;
  }

  const status = mapStripeRefundStatus(input.status);
  const amountEur = Number((input.amountCents / 100).toFixed(2));

  /**
   * Writes the refund row under the state machine. Returns the status actually stored, or null when
   * the event was stale (its status may not follow the stored one) and nothing changed.
   */
  const recordRefund = async (db: Prisma.TransactionClient): Promise<TipRefundStatus | null> => {
    const previous = await db.tipRefund.findUnique({
      where: { stripeRefundId: input.stripeRefundId },
      select: { status: true },
    });
    if (previous && !isAllowedRefundTransition(previous.status, status)) {
      console.info("[tipRefunds] stale refund status ignored", {
        stripeRefundId: input.stripeRefundId,
        stored: previous.status,
        incoming: status,
      });
      return null;
    }
    await db.tipRefund.upsert({
      where: { stripeRefundId: input.stripeRefundId },
      create: {
        businessId: linked.businessId,
        tipId: linked.tipId ?? input.tipId ?? null,
        stripeRefundId: input.stripeRefundId,
        stripePaymentIntentId: input.stripePaymentIntentId ?? null,
        stripeChargeId: input.stripeChargeId ?? null,
        kind: TipRefundKind.refund,
        status,
        amountEur,
        currency: (input.currency ?? "eur").toLowerCase(),
        reason: input.reason?.slice(0, 120) ?? null,
        originalAmountEur: linked.amountEur ?? null,
        occurredAt: input.occurredAt,
      },
      update: {
        status,
        amountEur,
        reason: input.reason?.slice(0, 120) ?? undefined,
        stripeChargeId: input.stripeChargeId ?? undefined,
        tipId: linked.tipId ?? undefined,
      },
    });
    return status;
  };

  // With a payable, the refund row is written under the payable row lock and the payable's
  // refunded total is recomputed from the distinct succeeded refunds in the same transaction, so
  // replays and out-of-order events (charge.refunded / refund.updated / refund.failed, any
  // instance) can never apply the same refund twice.
  const tipId = linked.tipId ?? input.tipId ?? null;
  const { syncEmployeePayableRefundTotal } = await import("../employeeTipPayable.service.js");
  // Partial-refund policy: for destination charges, CareTip's fee share is what Stripe actually
  // refunded of the application fee. Read before the payable lock (no network call inside it).
  const feeEvidence = tipId ? await applicationFeeEvidenceForTip(tipId) : undefined;
  const handled = tipId
    ? await syncEmployeePayableRefundTotal({
        transactionId: tipId,
        recordRefund: async (tx) => (await recordRefund(tx)) !== null,
        succeededRefundTotalCents: (tx) => succeededRefundTotalCentsForTip(tx, tipId),
        succeededRefundCount: (tx) => succeededRefundCountForTip(tx, tipId),
        feeEvidence,
      })
    : false;
  if (!handled) await recordRefund(prisma);
  refreshBusinessFiguresAfterReturn(linked.businessId);

  // P1-2: a succeeded refund on a destination charge must have reversed the connected account's
  // transfer. Detection only; runs after the refund row commits and never blocks the ledger write.
  if (status === TipRefundStatus.succeeded && tipId) {
    const { checkRefundTransferReversal } = await import("./refundTransferReversal.service.js");
    await checkRefundTransferReversal({
      stripeRefundId: input.stripeRefundId,
      source: input.reversalCheckSource ?? "webhook",
    });
  }
}

/**
 * Recomputes one tip's refund allocation from the current ledger and a fresh Stripe read, without
 * recording a new refund (reconciliation / admin re-check). Idempotent.
 */
export async function resyncTipRefundAllocation(tipId: string): Promise<boolean> {
  return (await resyncTipRefundAllocationWithEvidence(tipId)).handled;
}

/** Same as resyncTipRefundAllocation, also returning the Stripe evidence that was used. */
async function resyncTipRefundAllocationWithEvidence(
  tipId: string,
): Promise<{ handled: boolean; feeEvidence: import("../stripe.service.js").ApplicationFeeEvidence | undefined }> {
  const { syncEmployeePayableRefundTotal } = await import("../employeeTipPayable.service.js");
  const feeEvidence = await applicationFeeEvidenceForTip(tipId);
  const handled = await syncEmployeePayableRefundTotal({
    transactionId: tipId,
    recordRefund: async () => true,
    succeededRefundTotalCents: (tx) => succeededRefundTotalCentsForTip(tx, tipId),
    succeededRefundCount: (tx) => succeededRefundCountForTip(tx, tipId),
    feeEvidence,
  });
  return { handled, feeEvidence };
}

/**
 * Reconciliation pass (bounded, oldest first): destination payables whose allocation is unverified,
 * or whose last Stripe-verified allocation predates a refund change. Legacy allocations (status NULL)
 * are NOT touched here — decision 5: historical rows are assessed read-only first.
 */
export async function recheckRefundAllocations(opts?: { limit?: number }): Promise<{ scanned: number; verified: number; unverified: number }> {
  const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 500);
  const rows = await prisma.$queryRaw<Array<{ transaction_id: string }>>`
    SELECT p.transaction_id
    FROM employee_tip_payables p
    WHERE p.charge_model IN ('destination_employee', 'destination_business')
      AND (
        p.refund_allocation_status = 'unverified'
        OR (p.refund_allocation_status = 'stripe_verified' AND EXISTS (
          SELECT 1 FROM tip_refunds r
          WHERE r.tip_id = p.transaction_id AND r.kind = 'refund'
            AND r.updated_at > COALESCE(p.refund_allocation_checked_at, to_timestamp(0))
        ))
      )
    ORDER BY p.refund_allocation_checked_at ASC NULLS FIRST
    LIMIT ${limit}
  `;
  let verified = 0;
  let unverified = 0;
  let consecutiveUnverified = 0;
  let scanned = 0;
  for (const r of rows) {
    // Stripe looks unavailable (three TRANSIENT failures in a row): stop; the rest stays queued for the
    // next run. Permanent failures (e.g. no charge on the PaymentIntent) say nothing about Stripe's
    // availability and do not count, so a few permanently unverifiable rows at the front of the queue
    // cannot stop later rows — whose distribution holds wait for verification — from being reached.
    if (consecutiveUnverified >= 3) break;
    scanned += 1;
    const { feeEvidence } = await resyncTipRefundAllocationWithEvidence(r.transaction_id);
    const after = await prisma.employeeTipPayable.findUnique({ where: { transactionId: r.transaction_id }, select: { refundAllocationStatus: true } });
    if (after?.refundAllocationStatus === "unverified") {
      unverified += 1;
      if (feeEvidence?.kind === "unavailable" && feeEvidence.transient) consecutiveUnverified += 1;
    } else {
      verified += 1;
      consecutiveUnverified = 0;
    }
  }
  return { scanned, verified, unverified };
}

/**
 * Stripe application-fee evidence for a tip's payable, only for destination charges (platform-hold
 * tips have no Stripe fee object; their split is computed). Undefined when not applicable.
 */
export async function applicationFeeEvidenceForTip(
  tipId: string,
): Promise<import("../stripe.service.js").ApplicationFeeEvidence | undefined> {
  const payable = await prisma.employeeTipPayable.findUnique({
    where: { transactionId: tipId },
    select: { chargeModel: true, stripeChargeId: true, stripePaymentIntentId: true },
  });
  if (!payable || payable.chargeModel === "platform_hold") return undefined;
  const { retrieveApplicationFeeEvidence } = await import("../stripe.service.js");
  return retrieveApplicationFeeEvidence({ chargeId: payable.stripeChargeId, paymentIntentId: payable.stripePaymentIntentId });
}

/** Stripe refund status → ledger status (unknown values stay pending, never succeeded). */
export function mapStripeRefundStatus(raw: string): TipRefundStatus {
  switch (String(raw).toLowerCase()) {
    case "succeeded":
      return TipRefundStatus.succeeded;
    case "failed":
      return TipRefundStatus.failed;
    case "canceled":
    case "cancelled":
      return TipRefundStatus.canceled;
    default:
      return TipRefundStatus.pending;
  }
}

/**
 * Stripe refund lifecycle: pending/requires_action → succeeded | failed | canceled, and Stripe may
 * report a succeeded refund as failed later. failed/canceled are final. Anything else (succeeded →
 * pending, failed → succeeded, …) is an out-of-order delivery and must not change the ledger.
 */
export function isAllowedRefundTransition(from: TipRefundStatus, to: TipRefundStatus): boolean {
  if (from === to) return true;
  if (from === TipRefundStatus.pending) return true;
  if (from === TipRefundStatus.succeeded) return to === TipRefundStatus.failed;
  return false;
}

async function succeededRefundCountForTip(db: Prisma.TransactionClient, tipId: string): Promise<number> {
  return db.tipRefund.count({ where: { tipId, kind: TipRefundKind.refund, status: TipRefundStatus.succeeded } });
}

async function succeededRefundTotalCentsForTip(db: Prisma.TransactionClient, tipId: string): Promise<number> {
  const sum = await db.tipRefund.aggregate({
    where: { tipId, kind: TipRefundKind.refund, status: TipRefundStatus.succeeded },
    _sum: { amountEur: true },
  });
  return Math.round(Number(sum._sum.amountEur ?? 0) * 100);
}

/** Catches refunds whose webhook arrived before the tip existed and was skipped. Safe to repeat. */
export async function applyExistingStripeRefundsAfterSuccessfulTip(input: {
  paymentIntentId: string;
  listRefunds: () => Promise<Stripe.Refund[]>;
}): Promise<number> {
  const refunds = await input.listRefunds();
  for (const refund of refunds) {
    await upsertStripeRefundEvent({
      stripeRefundId: refund.id,
      stripePaymentIntentId: input.paymentIntentId,
      stripeChargeId: typeof refund.charge === "string" ? refund.charge : refund.charge?.id ?? null,
      amountCents: refund.amount,
      currency: refund.currency,
      status: refund.status ?? "pending",
      reason: refund.reason,
      occurredAt: new Date(refund.created * 1000),
      reversalCheckSource: "backfill",
    });
  }
  return refunds.length;
}

function mapStripeDisputeStatus(statusRaw: string): TipRefundStatus {
  const s = String(statusRaw).toLowerCase();
  if (s === "won" || s === "warning_closed") return TipRefundStatus.won;
  if (s === "lost" || s === "charge_refunded") return TipRefundStatus.lost;
  return TipRefundStatus.needs_response;
}

function mergeDisputeLedgerStatus(
  previous: TipRefundStatus | undefined,
  incoming: TipRefundStatus,
): TipRefundStatus {
  const terminal = (status: TipRefundStatus) =>
    status === TipRefundStatus.won || status === TipRefundStatus.lost;
  if (previous && terminal(previous) && !terminal(incoming)) return previous;
  return incoming;
}

async function resolveBusinessFromChargeId(
  stripeChargeId: string | null | undefined,
): Promise<{ businessId: string; tipId: string; amountEur: number } | null> {
  const chargeId = stripeChargeId?.trim();
  if (!chargeId) return null;
  const payable = await prisma.employeeTipPayable.findFirst({
    where: { stripeChargeId: chargeId },
    select: { businessId: true, transactionId: true, transaction: { select: { amount: true } } },
  });
  if (!payable) return null;
  return {
    businessId: payable.businessId,
    tipId: payable.transactionId,
    amountEur: Number(payable.transaction.amount),
  };
}

export async function upsertStripeDisputeEvent(input: {
  stripeDisputeId: string;
  stripeChargeId?: string | null;
  stripePaymentIntentId?: string | null;
  amountCents: number;
  currency?: string;
  status: string;
  reason?: string | null;
  occurredAt: Date;
  stripeEventAccount?: string | null;
}): Promise<void> {
  const linked =
    (await resolveBusinessFromPaymentIntent(input.stripePaymentIntentId)) ??
    (await resolveBusinessFromChargeId(input.stripeChargeId));
  if (!linked?.businessId) {
    const { applyPhysicalQrDisputeEvent } = await import("../physicalQr/physicalQrPayments.service.js");
    if (await applyPhysicalQrDisputeEvent(input)) return;
    console.warn("[tipRefunds] skip dispute — no business link", {
      stripeDisputeId: input.stripeDisputeId,
    });
    return;
  }

  const incomingStatus = mapStripeDisputeStatus(input.status);
  const amountEur = Number((input.amountCents / 100).toFixed(2));

  /** Merges with the stored status and returns the phase status for the payable ledger. */
  const recordDispute = async (db: Prisma.TransactionClient): Promise<string> => {
    const existing = await db.tipRefund.findUnique({
      where: { stripeDisputeId: input.stripeDisputeId },
      select: { status: true },
    });
    const status = mergeDisputeLedgerStatus(existing?.status, incomingStatus);
    await db.tipRefund.upsert({
      where: { stripeDisputeId: input.stripeDisputeId },
      create: {
        businessId: linked.businessId,
        tipId: linked.tipId,
        stripeDisputeId: input.stripeDisputeId,
        stripePaymentIntentId: input.stripePaymentIntentId ?? null,
        stripeChargeId: input.stripeChargeId ?? null,
        kind: TipRefundKind.dispute,
        status,
        amountEur,
        currency: (input.currency ?? "eur").toLowerCase(),
        reason: input.reason?.slice(0, 120) ?? null,
        originalAmountEur: linked.amountEur,
        occurredAt: input.occurredAt,
      },
      update: {
        status,
        amountEur,
        reason: input.reason?.slice(0, 120) ?? undefined,
        stripeChargeId: input.stripeChargeId ?? undefined,
        tipId: linked.tipId ?? undefined,
      },
    });
    return status === TipRefundStatus.won ? "won" : status === TipRefundStatus.lost ? "lost" : input.status;
  };

  // With a payable, the dispute row is merged under the payable row lock so concurrent dispute
  // events cannot regress a terminal status or interleave ledger writes across instances.
  const { applyDisputeToEmployeePayable } = await import("../employeeTipPayable.service.js");
  const result = linked.tipId
    ? await applyDisputeToEmployeePayable({
        transactionId: linked.tipId,
        stripeDisputeId: input.stripeDisputeId,
        disputeAmountCents: input.amountCents,
        stripeStatus: input.status,
        stripeEventAccount: input.stripeEventAccount,
        recordDispute,
      })
    : "missing";
  if (result !== "applied") await recordDispute(prisma);
  refreshBusinessFiguresAfterReturn(linked.businessId);
  if (result === "skipped_mismatch") {
    console.warn("[tipRefunds] dispute payable skipped — connected account mismatch", {
      stripeDisputeId: input.stripeDisputeId,
    });
  }
}

/**
 * charge.dispute.created can arrive before checkout.session.completed writes the
 * Transaction. The webhook then skips (no business link) and marks the event
 * processed, so Stripe will not retry. Re-read the Charge after a successful tip
 * ledger write and apply any already-open dispute.
 */
export async function applyExistingStripeDisputeAfterSuccessfulTip(params: {
  paymentIntentId: string;
  stripeChargeId: string | null;
}): Promise<void> {
  const chargeId = params.stripeChargeId?.trim() ?? "";
  if (!chargeId.startsWith("ch_")) return;

  const { getStripeClient } = await import("../stripe.service.js");
  const stripe = getStripeClient();
  const charge = (await stripe.charges.retrieve(chargeId, {
    expand: ["dispute"],
  })) as Stripe.Charge & { dispute?: string | Stripe.Dispute | null };
  if (!charge.disputed) return;

  const disputeObj =
    charge.dispute && typeof charge.dispute === "object" ? (charge.dispute as Stripe.Dispute) : null;
  const disputeId =
    typeof charge.dispute === "string" ? charge.dispute : disputeObj?.id ?? null;
  if (!disputeId) return;

  const dispute =
    disputeObj && typeof disputeObj.status === "string"
      ? disputeObj
      : await stripe.disputes.retrieve(disputeId);

  // Same authoritative path as the webhook: projection + existing ledgers from a fresh read.
  const { syncStripeDisputeFromStripe } = await import("../disputes/stripeDisputeProjection.service.js");
  await syncStripeDisputeFromStripe(dispute.id, { source: "tip_backfill" });
}

export async function listTipRefunds(params: {
  q?: string;
  take?: number;
  skip?: number;
  kind?: string;
  status?: string;
}): Promise<{
  total: number;
  items: TipRefundListItem[];
  ledgerAvailable: true;
  /** Sum of ledger amounts for the filtered set — never part of tip GMV. */
  ledgerTotalEur: number;
}> {
  const take = Math.min(Math.max(params.take ?? 50, 1), 100);
  const skip = Math.max(params.skip ?? 0, 0);
  const where = buildTipRefundWhere(params);

  const [total, rows, sumRow] = await Promise.all([
    prisma.tipRefund.count({ where }),
    prisma.tipRefund.findMany({
      where,
      orderBy: { occurredAt: "desc" },
      take,
      skip,
      include: { business: { select: { name: true } } },
    }),
    prisma.tipRefund.aggregate({ where, _sum: { amountEur: true } }),
  ]);

  return {
    ledgerAvailable: true,
    total,
    ledgerTotalEur: Number(sumRow._sum.amountEur ?? 0),
    items: rows.map(mapTipRefundRow),
  };
}

function buildTipRefundWhere(params: {
  q?: string;
  kind?: string;
  status?: string;
}): Prisma.TipRefundWhereInput {
  const q = params.q?.trim();
  const and: Prisma.TipRefundWhereInput[] = [];

  if (q) {
    and.push({
      OR: [
        { stripeRefundId: { contains: q, mode: "insensitive" } },
        { stripeDisputeId: { contains: q, mode: "insensitive" } },
        { stripePaymentIntentId: { contains: q, mode: "insensitive" } },
        { tipId: { contains: q, mode: "insensitive" } },
        { business: { name: { contains: q, mode: "insensitive" } } },
      ],
    });
  }

  const kindRaw = params.kind?.trim().toLowerCase();
  if (kindRaw && kindRaw !== "all") {
    if (kindRaw === "chargeback" || kindRaw === "chargebacks") {
      and.push({ kind: { in: [TipRefundKind.chargeback, TipRefundKind.dispute] } });
    } else if (kindRaw === "refund" || kindRaw === "refunds") {
      and.push({ kind: TipRefundKind.refund });
    } else if (kindRaw === "dispute" || kindRaw === "disputes") {
      and.push({ kind: TipRefundKind.dispute });
    }
  }

  const statusRaw = params.status?.trim().toLowerCase();
  if (statusRaw && statusRaw !== "all") {
    const statusMap: Record<string, TipRefundStatus> = {
      pending: TipRefundStatus.pending,
      succeeded: TipRefundStatus.succeeded,
      failed: TipRefundStatus.failed,
      canceled: TipRefundStatus.canceled,
      cancelled: TipRefundStatus.canceled,
      needs_response: TipRefundStatus.needs_response,
      won: TipRefundStatus.won,
      lost: TipRefundStatus.lost,
    };
    const status = statusMap[statusRaw];
    if (status) and.push({ status });
  }

  if (and.length === 0) return {};
  if (and.length === 1) return and[0]!;
  return { AND: and };
}

function mapTipRefundRow(r: {
  id: string;
  businessId: string;
  business: { name: string };
  tipId: string | null;
  stripeRefundId: string | null;
  stripePaymentIntentId: string | null;
  stripeChargeId: string | null;
  stripeDisputeId: string | null;
  kind: TipRefundKind;
  status: TipRefundStatus;
  amountEur: Prisma.Decimal | number;
  originalAmountEur: Prisma.Decimal | number | null;
  currency: string;
  reason: string | null;
  occurredAt: Date;
}): TipRefundListItem {
  return {
    id: r.id,
    businessId: r.businessId,
    businessName: r.business.name,
    tipId: r.tipId,
    stripeRefundId: r.stripeRefundId,
    stripePaymentIntentId: r.stripePaymentIntentId,
    stripeChargeId: r.stripeChargeId,
    stripeDisputeId: r.stripeDisputeId,
    kind: r.kind,
    status: r.status,
    amountEur: Number(r.amountEur),
    originalAmountEur: r.originalAmountEur != null ? Number(r.originalAmountEur) : null,
    currency: r.currency,
    reason: r.reason,
    occurredAt: r.occurredAt.toISOString(),
  };
}

export const TIP_REFUNDS_CSV_HEADER = [
  "id",
  "kind",
  "status",
  "amount_eur",
  "original_amount_eur",
  "currency",
  "business",
  "tip_id",
  "stripe_refund_id",
  "stripe_dispute_id",
  "stripe_payment_intent_id",
  "reason",
  "occurred_at",
  // Appended 2026-11-28 (audit P1-2): what Stripe did to the connected account's transfer.
  "transfer_reversal_check",
  "transfer_reversed_eur",
  "expected_transfer_reversal_eur",
] as const;

/**
 * Admin refund-ledger CSV — never includes tip GMV. Complete (no row cap): keyset pages ordered by
 * (occurred_at, id) and pinned to the moment the export started, written through `write` as they are
 * read. Every user-controlled cell is formula-injection safe (utils/csvSafe.ts).
 * Returns the number of rows written; the caller compares it with `countTipRefundsForExport`.
 */
export async function streamTipRefundsCsv(
  params: { q?: string; kind?: string; status?: string; snapshotAt: Date },
  write: (chunk: string) => Promise<void>,
  opts?: { pageSize?: number },
): Promise<number> {
  const { csvEur, csvRow } = await import("../../utils/csvSafe.js");
  const pageSize = Math.min(Math.max(opts?.pageSize ?? 1000, 1), 5000);
  const base: Prisma.TipRefundWhereInput = {
    AND: [buildTipRefundWhere(params), { createdAt: { lte: params.snapshotAt } }],
  };
  await write(TIP_REFUNDS_CSV_HEADER.join(",") + "\n");
  let written = 0;
  let cursor: { occurredAt: Date; id: string } | null = null;
  type ExportRefundRow = Prisma.TipRefundGetPayload<{ include: { business: { select: { name: true } } } }>;
  for (;;) {
    const rows: ExportRefundRow[] = await prisma.tipRefund.findMany({
      where: cursor
        ? {
            AND: [
              base,
              {
                OR: [
                  { occurredAt: { lt: cursor.occurredAt } },
                  { occurredAt: cursor.occurredAt, id: { lt: cursor.id } },
                ],
              },
            ],
          }
        : base,
      orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
      take: pageSize,
      include: { business: { select: { name: true } } },
    });
    if (rows.length === 0) break;
    let chunk = "";
    for (const r of rows) {
      const item = mapTipRefundRow(r);
      chunk +=
        csvRow([
          item.id,
          item.kind,
          item.status,
          csvEur(item.amountEur),
          item.originalAmountEur != null ? csvEur(item.originalAmountEur) : "",
          item.currency,
          item.businessName,
          item.tipId ?? "",
          item.stripeRefundId ?? "",
          item.stripeDisputeId ?? "",
          item.stripePaymentIntentId ?? "",
          item.reason ?? "",
          item.occurredAt,
          r.transferReversalCheckStatus ?? "",
          r.transferReversedCents != null ? csvEur(r.transferReversedCents / 100) : "",
          r.expectedTransferReversalCents != null ? csvEur(r.expectedTransferReversalCents / 100) : "",
        ]) + "\n";
    }
    await write(chunk);
    written += rows.length;
    const last: ExportRefundRow = rows[rows.length - 1]!;
    cursor = { occurredAt: last.occurredAt, id: last.id };
    if (rows.length < pageSize) break;
  }
  return written;
}

export async function countTipRefundsForExport(params: {
  q?: string;
  kind?: string;
  status?: string;
  snapshotAt: Date;
}): Promise<number> {
  return prisma.tipRefund.count({
    where: { AND: [buildTipRefundWhere(params), { createdAt: { lte: params.snapshotAt } }] },
  });
}

/** Whole ledger as one string (small exports and tests). Same rows and cells as the stream. */
export async function exportTipRefundsCsv(params: { q?: string; kind?: string; status?: string }): Promise<string> {
  let out = "";
  await streamTipRefundsCsv({ ...params, snapshotAt: new Date() }, async (chunk) => {
    out += chunk;
  });
  return out.replace(/\n$/, "");
}
