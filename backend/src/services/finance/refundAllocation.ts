/**
 * Partial-refund allocation (owner-approved policy, Option 1 — proportional; 2026-11-29).
 * Pure functions only: integer cents in, integer cents out. No floating-point money arithmetic.
 *
 * A guest refund is split between the employee/business payable and CareTip's application fee in
 * proportion to their original shares of the tip:
 *
 *   gross = applicationFee + payable                     e.g. 1000 = 149 + 851
 *
 * - Destination charges (destination_employee / destination_business): Stripe is authoritative.
 *   CareTip's fee share is what Stripe actually refunded of the application fee
 *   (ApplicationFee.amount_refunded, cumulative); the payable share is the rest of the refund.
 *   Never recomputed from the ratio. See `destinationAllocationFromStripe`.
 * - Platform hold: there is no Stripe fee object, so CareTip computes the split with cumulative
 *   round-half-even rounding (`platformHoldCumulativeAllocation`). Recomputing from the cumulative
 *   total makes replays, out-of-order events and many small refunds converge to the same numbers,
 *   and a full refund yields exactly (payable, fee).
 */

export type RefundAllocation = {
  /** Cumulative guest refunds considered (capped at gross). */
  refundedGrossCents: number;
  /** Cumulative employee/business payable share of those refunds. */
  payableShareCents: number;
  /** Cumulative CareTip application-fee share of those refunds. */
  feeShareCents: number;
};

function assertCents(name: string, v: number): void {
  if (!Number.isSafeInteger(v) || v < 0) throw new RangeError(`${name} must be a non-negative integer number of cents`);
}

/**
 * round_half_even(numerator / denominator) for non-negative integers, exact (BigInt, no floats).
 * 425.5 → 426 (even), 426.5 → 426, 638.25 → 638, 0.5 → 0, 1.5 → 2.
 */
export function roundHalfEvenDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new RangeError("denominator must be positive");
  if (numerator < 0n) throw new RangeError("numerator must be non-negative");
  const q = numerator / denominator;
  const r = numerator % denominator;
  const twice = r * 2n;
  if (twice < denominator) return q;
  if (twice > denominator) return q + 1n;
  return q % 2n === 0n ? q : q + 1n;
}

/**
 * Platform-hold split from the cumulative succeeded refund total:
 *   payableShare = round_half_even(total × payable / gross), feeShare = total − payableShare.
 * The total is capped at gross; both shares are bounded by their originals.
 */
export function platformHoldCumulativeAllocation(input: {
  grossCents: number;
  payableCents: number;
  totalRefundedCents: number;
}): RefundAllocation {
  const { grossCents, payableCents } = input;
  assertCents("grossCents", grossCents);
  assertCents("payableCents", payableCents);
  assertCents("totalRefundedCents", input.totalRefundedCents);
  if (grossCents === 0) return { refundedGrossCents: 0, payableShareCents: 0, feeShareCents: 0 };
  if (payableCents > grossCents) throw new RangeError("payable cannot exceed gross");
  const feeCents = grossCents - payableCents;
  const total = Math.min(input.totalRefundedCents, grossCents);
  let payableShare = Number(roundHalfEvenDiv(BigInt(total) * BigInt(payableCents), BigInt(grossCents)));
  // Defensive bounds (mathematically implied by the formula; kept explicit for auditors).
  payableShare = Math.min(payableShare, payableCents, total);
  let feeShare = total - payableShare;
  if (feeShare > feeCents) {
    feeShare = feeCents;
    payableShare = total - feeShare;
  }
  return { refundedGrossCents: total, payableShareCents: payableShare, feeShareCents: feeShare };
}

/** Incremental split of one new refund, given the cumulative totals before and after it. */
export function incrementalAllocation(before: RefundAllocation, after: RefundAllocation): RefundAllocation {
  return {
    refundedGrossCents: after.refundedGrossCents - before.refundedGrossCents,
    payableShareCents: after.payableShareCents - before.payableShareCents,
    feeShareCents: after.feeShareCents - before.feeShareCents,
  };
}

/**
 * Destination-charge split from Stripe's actual figures (cumulative):
 *   feeShare = ApplicationFee.amount_refunded (capped at the fee), payableShare = refunds − feeShare.
 * A fee refund of 0 is only passed here after Stripe was actually read (the caller distinguishes
 * "verified zero" from "unavailable").
 */
export function destinationAllocationFromStripe(input: {
  grossCents: number;
  payableCents: number;
  totalRefundedCents: number;
  stripeApplicationFeeRefundedCents: number;
}): RefundAllocation {
  const { grossCents, payableCents } = input;
  assertCents("grossCents", grossCents);
  assertCents("payableCents", payableCents);
  assertCents("totalRefundedCents", input.totalRefundedCents);
  assertCents("stripeApplicationFeeRefundedCents", input.stripeApplicationFeeRefundedCents);
  if (payableCents > grossCents) throw new RangeError("payable cannot exceed gross");
  const feeCents = grossCents - payableCents;
  const total = Math.min(input.totalRefundedCents, grossCents);
  const feeShare = Math.min(input.stripeApplicationFeeRefundedCents, feeCents, total);
  const payableShare = Math.min(payableCents, total - feeShare);
  return { refundedGrossCents: total, payableShareCents: payableShare, feeShareCents: feeShare };
}
