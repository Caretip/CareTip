import { Prisma } from "@prisma/client";

/**
 * One definition of a business's tip money for every dashboard figure (integrity fix, 2026-12-21).
 *
 * Source of truth is Stripe, through the ledger: a `tips` row is only `success` after Stripe confirmed
 * the payment, and `tip_refunds` rows come from Stripe refund / dispute events. Per tip:
 *
 *   net = max(gross − succeeded refunds − lost disputes/chargebacks, 0)
 *
 * which is the hero headline's formula (`loadBusinessFinancialMetrics`). Counts are unchanged: every
 * Stripe-confirmed tip still counts as one tip, as on the hero.
 *
 * Same rule as the employee figures (`employeeFinancialMetrics`): EUR refunds that succeeded, and
 * disputes or chargebacks that were lost.
 *
 * A refund row belongs to a tip by `tip_id`, or by PaymentIntent when it was written before the tip
 * existed (`tip_id` NULL). `stripe_refund_id` / `stripe_dispute_id` are unique, and a PaymentIntent
 * belongs to one tip, so nothing is counted twice.
 */
export const TIP_RETURN_ROW_COUNTS = Prisma.sql`(lower(r.currency) = 'eur' AND ((r.kind = 'refund' AND r.status = 'succeeded') OR (r.kind IN ('dispute', 'chargeback') AND r.status = 'lost')))`;

/**
 * Drop-in replacement for `FROM tips` in business dashboard queries: same columns the queries use,
 * `amount` = Stripe-confirmed net, `gross_amount` = what the guest paid. Scoped to one business, so
 * the refund aggregate is one indexed pass per query, not one per tip.
 */
export function businessNetTipsSource(businessId: string): Prisma.Sql {
  return Prisma.sql`(
    SELECT
      t.id,
      t.business_id,
      t.employee_id,
      t.location_id,
      t.table_id,
      t.status,
      t.created_at,
      t.stripe_payment_intent_id,
      t.amount AS gross_amount,
      (GREATEST(ROUND(t.amount * 100) - COALESCE(adj.returned_cents, 0), 0) / 100.0)::numeric(12, 2) AS amount
    FROM tips t
    LEFT JOIN (
      SELECT
        COALESCE(r.tip_id, pt.id) AS tip_id,
        SUM(ROUND(r.amount_eur * 100)) AS returned_cents
      FROM tip_refunds r
      LEFT JOIN tips pt
        ON r.tip_id IS NULL
       AND pt.stripe_payment_intent_id = r.stripe_payment_intent_id
      WHERE r.business_id = ${businessId}
        AND ${TIP_RETURN_ROW_COUNTS}
      GROUP BY COALESCE(r.tip_id, pt.id)
    ) adj ON adj.tip_id = t.id
    WHERE t.business_id = ${businessId}
  )`;
}
