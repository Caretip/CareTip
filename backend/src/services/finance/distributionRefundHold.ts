/**
 * Per-tip distribution hold for refund splits that Stripe could not verify (review M3, 2026-11-29).
 *
 * When Stripe's application-fee refund cannot be read, the refund split is NOT invented: the payable
 * keeps its previous allocation and is marked `refund_allocation_status = 'unverified'`. Until Stripe
 * answers, the true payable share of the refunds is unknown. It lies between `refunds − fee` and
 * `refunds` (never above the payable left after lost disputes). A business must not distribute money
 * that may belong to the refund, so the distributable amount of THAT tip is computed with the worst
 * case: the whole succeeded refund total charged to the payable.
 *
 *   hold = max(0, min(payable − disputedLost, succeededRefundTotal) − refundedCents)
 *
 * Properties:
 * - Per tip: other tips, other employees and other businesses are unaffected.
 * - Derived, not stored: nothing is written, so there is no adjustment to undo. When reconciliation
 *   verifies the split (status `stripe_verified`), the hold is simply no longer computed. Repeated
 *   reconciliation cannot duplicate anything.
 * - A confirmed zero fee refund is `stripe_verified` (the payable bears the whole refund in its
 *   recorded share), so it is never held; only unavailable evidence is.
 * - It never moves money and never creates a correction or a transfer reversal.
 * Integer cents only.
 */
import { Prisma, TipRefundKind, TipRefundStatus } from "@prisma/client";

export const UNVERIFIED_REFUND_ALLOCATION = "unverified";

export function unverifiedRefundHoldCents(row: {
  refundAllocationStatus: string | null;
  payableCents: number;
  disputedLostCents: number;
  refundedCents: number;
  /** Sum of distinct succeeded guest refunds for the tip (cents). */
  succeededRefundTotalCents: number;
}): number {
  if (row.refundAllocationStatus !== UNVERIFIED_REFUND_ALLOCATION) return 0;
  const cap = Math.max(0, row.payableCents - row.disputedLostCents);
  const worstCaseShare = Math.min(cap, Math.max(0, row.succeededRefundTotalCents));
  return Math.max(0, worstCaseShare - row.refundedCents);
}

/**
 * Succeeded refund totals (cents) per tip id, for the given tips only. Same arithmetic as the refund
 * ledger (`succeededRefundTotalCentsForTip`): SUM(amount_eur) of distinct refund rows, rounded once.
 */
export async function succeededRefundTotalsForTips(
  db: Prisma.TransactionClient | { tipRefund: Prisma.TransactionClient["tipRefund"] },
  tipIds: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (tipIds.length === 0) return out;
  const rows = await db.tipRefund.groupBy({
    by: ["tipId"],
    where: { tipId: { in: tipIds }, kind: TipRefundKind.refund, status: TipRefundStatus.succeeded },
    _sum: { amountEur: true },
  });
  for (const r of rows) {
    if (r.tipId) out.set(r.tipId, Math.round(Number(r._sum.amountEur ?? 0) * 100));
  }
  return out;
}

/** SQL fragment: the same hold for `employee_tip_payables p`, used by the Postgres-summed figures. */
export const UNVERIFIED_REFUND_HOLD_SQL = Prisma.sql`
  CASE WHEN p.refund_allocation_status = 'unverified' THEN
    GREATEST(
      LEAST(
        GREATEST(p.payable_cents - p.disputed_lost_cents, 0),
        COALESCE((
          SELECT ROUND(SUM(r.amount_eur) * 100)::int
          FROM tip_refunds r
          WHERE r.tip_id = p.transaction_id AND r.kind = 'refund' AND r.status = 'succeeded'
        ), 0)
      ) - p.refunded_cents,
      0
    )
  ELSE 0 END
`;
