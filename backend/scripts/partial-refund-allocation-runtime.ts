/**
 * Partial-refund accounting (owner-approved policy, 2026-11-29): proportional allocation, Stripe-
 * authoritative destination fee refunds, cumulative round-half-even platform-hold split, administrator-
 * approved platform-hold reversals, Dashboard refunds without fee refund, reporting consistency and the
 * read-only historical assessment.
 *
 *   CARETIP_ISOLATED_POSTGRES_URL=postgresql://…@127.0.0.1:…/db node scripts/safe-test.mjs test:partial-refund-allocation
 *
 * Disposable loopback Postgres with synthetic data only. Every Stripe call is a deterministic mock
 * shaped like stripe@17.7.0 / API 2025-02-24.acacia objects. No network.
 */
import assert from "node:assert/strict";
import type Stripe from "stripe";
import { Prisma } from "@prisma/client";
import { prisma } from "../src/prisma.js";
import {
  destinationAllocationFromStripe,
  incrementalAllocation,
  platformHoldCumulativeAllocation,
  roundHalfEvenDiv,
} from "../src/services/finance/refundAllocation.js";
import {
  __setApplicationFeeEvidenceFnForTests,
  __setRefundsRetrieveFnForTests,
  type ApplicationFeeEvidence,
} from "../src/services/stripe.service.js";
import {
  __setEmployeeTipTransferListReversalsFnForTests,
  __setEmployeeTipTransferRetrieveFnForTests,
  __setEmployeeTipTransferReversalFnForTests,
} from "../src/services/employeeTipRelease.service.js";
import { upsertStripeRefundEvent, recheckRefundAllocations } from "../src/services/finance/tipRefunds.service.js";
import { remainingPayableCents } from "../src/services/employeeTipPayable.service.js";
import { PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED, computeRefundReversalRequirement } from "../src/services/finance/platformHoldRefundReversal.service.js";
import { executeRecoveryAction, PaymentRecoveryError, availableRecoveryActions } from "../src/services/payments/paymentRecovery.service.js";
import { assessHistoricalPartialRefunds } from "../src/services/finance/partialRefundHistoricalAssessment.service.js";
import { loadBusinessFinancialMetrics } from "../src/services/businessFinancialMetrics.service.js";
import { loadEmployeeFinancialMetrics } from "../src/services/employeeFinancialMetrics.service.js";
import { loadTipDistributionSummaryForBusiness } from "../src/services/tipDistribution.service.js";
import { listGlobalTransactions } from "../src/services/platform.service.js";
import { requirePlatformAdmin } from "../src/middleware/auth.middleware.js";
import { postDiscrepancyAction } from "../src/controllers/platformPaymentDiscrepancies.controller.js";
import { exportTransactions } from "../src/controllers/transactions.controller.js";

let passed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${err instanceof Error ? (err.stack ?? err.message).split("\n").slice(0, 5).join(" | ") : String(err)}`);
  }
}
async function rejectsWith(code: string, fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof PaymentRecoveryError, `expected PaymentRecoveryError(${code}), got ${String(err)}`);
    assert.equal(err.code, code);
    return;
  }
  assert.fail(`expected rejection ${code}`);
}

// ─────────────────────────────── Stripe mocks ───────────────────────────────
/** ApplicationFee.amount_refunded per charge id (cumulative, as Stripe reports it). */
const feeRefunded = new Map<string, number>();
const feeUnavailable = new Set<string>();
let feeReads = 0;
__setApplicationFeeEvidenceFnForTests(async ({ chargeId }): Promise<ApplicationFeeEvidence> => {
  feeReads += 1;
  // Like production: no charge is a permanent failure (no_charge_on_payment_intent); an outage is transient.
  if (!chargeId) return { kind: "unavailable", reason: "no_charge_on_payment_intent", transient: false };
  if (feeUnavailable.has(chargeId)) return { kind: "unavailable", reason: "stubbed_unavailable", transient: true };
  return { kind: "stripe", applicationFeeId: `fee_${chargeId}`, feeAmountCents: 0, feeRefundedCents: feeRefunded.get(chargeId) ?? 0, currency: "eur" };
});
// P1-2 transfer-reversal check: by default the Dashboard refund reversed the transfer in full.
const refundReversal = new Map<string, number | null>();
__setRefundsRetrieveFnForTests(async (id) => {
  const reversed = refundReversal.has(id) ? refundReversal.get(id)! : null;
  const r = refundObjects.get(id);
  return {
    id,
    object: "refund",
    amount: r?.amount ?? 0,
    status: r?.status ?? "succeeded",
    transfer_reversal: reversed == null ? null : ({ id: `trr_${id}`, object: "transfer_reversal", amount: reversed } as Stripe.TransferReversal),
  } as unknown as Stripe.Refund;
});
const refundObjects = new Map<string, { amount: number; status: string }>();
// Platform-hold transfer and reversal mocks.
const transfers = new Map<string, { amount: number; amount_reversed: number; destination: string; reversals: Array<{ id: string; amount: number; metadata: Record<string, string> }> }>();
const reversalCalls: Array<{ transferId: string; amount: number; key: string }> = [];
let failNextReversal = false;
const keyResults = new Map<string, { id: string; amount: number }>();
__setEmployeeTipTransferRetrieveFnForTests(async (id) => {
  const t = transfers.get(id);
  if (!t) throw new Error("no such transfer");
  return { id, amount: t.amount, amount_reversed: t.amount_reversed, destination: t.destination, currency: "eur" };
});
__setEmployeeTipTransferListReversalsFnForTests(async (id) => transfers.get(id)?.reversals ?? []);
__setEmployeeTipTransferReversalFnForTests(async (transferId, params, options) => {
  const key = String(options.idempotencyKey);
  // Stripe idempotency: the same key returns the same reversal.
  const seen = keyResults.get(key);
  if (seen) return seen;
  if (failNextReversal) {
    failNextReversal = false;
    throw Object.assign(new Error("insufficient funds in connected account"), { type: "StripeInvalidRequestError", statusCode: 400 });
  }
  reversalCalls.push({ transferId, amount: Number(params.amount), key });
  const t = transfers.get(transferId)!;
  t.amount_reversed += Number(params.amount);
  const rev = { id: `trr_appr_${reversalCalls.length}`, amount: Number(params.amount), metadata: (params.metadata ?? {}) as Record<string, string> };
  t.reversals.push(rev);
  keyResults.set(key, { id: rev.id, amount: rev.amount });
  return { id: rev.id, amount: rev.amount };
});

// ─────────────────────────────── fixtures ───────────────────────────────
const sfx = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const admin = await prisma.user.create({ data: { email: `pra-admin-${sfx}@example.com`, passwordHash: "x", role: "SUPER_ADMIN", isPlatformAdmin: true, emailVerified: true, isActive: true } });
const managerUser = await prisma.user.create({ data: { email: `pra-mgr-${sfx}@example.com`, passwordHash: "x", role: "MANAGER", emailVerified: true, hasCompletedOnboarding: true, onboardingCompletedAt: new Date() } });
const business = await prisma.business.create({ data: { name: `PRA ${sfx}`, slug: `pra-${sfx}`, userId: managerUser.id } });
const employee = await prisma.employee.create({ data: { name: "PRA Staff", jobTitle: "Server", businessId: business.id } });
const manager2 = await prisma.user.create({ data: { email: `pra-mgr2-${sfx}@example.com`, passwordHash: "x", role: "MANAGER", emailVerified: true } });
const business2 = await prisma.business.create({ data: { name: `PRA2 ${sfx}`, slug: `pra2-${sfx}`, userId: manager2.id } });
const employee2 = await prisma.employee.create({ data: { name: "PRA Staff 2", jobTitle: "Host", businessId: business2.id } });

type Model = "destination_employee" | "destination_business" | "platform_hold";
let seq = 0;
async function tip(model: Model, grossCents = 1000, opts?: { released?: boolean; biz?: typeof business; emp?: typeof employee; status?: string; allocationStatus?: string | null }) {
  seq += 1;
  const biz = opts?.biz ?? business;
  const emp = opts?.emp ?? employee;
  const pi = `pi_pra_${sfx}_${seq}`;
  const charge = `ch_pra_${sfx}_${seq}`;
  const t = await prisma.transaction.create({ data: { amount: grossCents / 100, status: "success", businessId: biz.id, employeeId: emp.id, stripePaymentIntentId: pi } });
  const fee = Math.floor((grossCents * 10) / 100) + 49;
  const payable = grossCents - fee;
  const transferId = `tr_pra_${sfx}_${seq}`;
  const released = model === "platform_hold" && opts?.released === true;
  if (released) transfers.set(transferId, { amount: payable, amount_reversed: 0, destination: `acct_emp_${sfx}`, reversals: [] });
  const p = await prisma.employeeTipPayable.create({
    data: {
      transactionId: t.id, businessId: biz.id, employeeId: emp.id,
      routingMode: model === "destination_business" ? "business_distribution" : "direct_to_employee",
      chargeModel: model,
      status: (opts?.status as never) ?? (model === "destination_employee" ? "destination_settled" : model === "destination_business" ? "held_business" : released ? "transferred" : "held_platform"),
      grossCents, platformFeeCents: fee, payableCents: payable,
      transferredCents: model === "destination_employee" ? payable : released ? payable : 0,
      stripePaymentIntentId: pi, stripeChargeId: charge,
      stripeDestinationAccountId: model === "platform_hold" ? `acct_emp_${sfx}` : `acct_dest_${sfx}`,
      stripeTransferId: model === "platform_hold" ? (released ? transferId : null) : `tr_dest_${sfx}_${seq}`,
      ...(opts?.allocationStatus !== undefined ? { refundAllocationStatus: opts.allocationStatus } : {}),
    },
  });
  return { tipId: t.id, pi, charge, payableId: p.id, transferId, fee, payable };
}
let refundSeq = 0;
async function refund(t: { pi: string; charge: string }, cents: number, status = "succeeded", id?: string) {
  refundSeq += 1;
  const rid = id ?? `re_pra_${sfx}_${refundSeq}`;
  refundObjects.set(rid, { amount: cents, status });
  if (!refundReversal.has(rid)) refundReversal.set(rid, cents);
  await upsertStripeRefundEvent({ stripeRefundId: rid, stripePaymentIntentId: t.pi, stripeChargeId: t.charge, amountCents: cents, currency: "eur", status, occurredAt: new Date() });
  return rid;
}
const row = (payableId: string) => prisma.employeeTipPayable.findUniqueOrThrow({ where: { id: payableId } });
const disc = (payableId: string, kind: string) => prisma.paymentDiscrepancy.findFirst({ where: { subjectKey: `payable:${payableId}`, kind } });

// ═══════════════════════════ A. allocation mathematics ═══════════════════════════
await check("A1 round-half-even: exact BigInt, ties to even", () => {
  const r = (n: number, d: number) => Number(roundHalfEvenDiv(BigInt(n), BigInt(d)));
  assert.equal(r(4255, 10), 426, "425.5 → 426 (even)");
  assert.equal(r(4265, 10), 426, "426.5 → 426 (even)");
  assert.equal(r(1, 2), 0, "0.5 → 0");
  assert.equal(r(3, 2), 2, "1.5 → 2");
  assert.equal(r(5, 2), 2, "2.5 → 2");
  assert.equal(r(63825, 100), 638, "638.25 → 638");
  assert.equal(r(63875, 100), 639, "638.75 → 639");
  assert.equal(r(0, 7), 0);
  assert.throws(() => roundHalfEvenDiv(1n, 0n));
  assert.throws(() => roundHalfEvenDiv(-1n, 2n));
  // Large values stay exact (no float rounding).
  assert.equal(roundHalfEvenDiv(9_007_199_254_740_993n * 851n, 1000n), 7_665_126_565_784_585n);
});

await check("A2 €10 tip, €5 refund: 426 / 74; then €2.50 → 638 / 112; then €2.50 → 851 / 149", () => {
  const g = 1000, p = 851;
  const s1 = platformHoldCumulativeAllocation({ grossCents: g, payableCents: p, totalRefundedCents: 500 });
  const s2 = platformHoldCumulativeAllocation({ grossCents: g, payableCents: p, totalRefundedCents: 750 });
  const s3 = platformHoldCumulativeAllocation({ grossCents: g, payableCents: p, totalRefundedCents: 1000 });
  assert.deepEqual([s1.payableShareCents, s1.feeShareCents], [426, 74]);
  assert.deepEqual([s2.payableShareCents, s2.feeShareCents], [638, 112]);
  assert.deepEqual([s3.payableShareCents, s3.feeShareCents], [851, 149]);
  const zero = platformHoldCumulativeAllocation({ grossCents: g, payableCents: p, totalRefundedCents: 0 });
  assert.deepEqual(incrementalAllocation(zero, s1), { refundedGrossCents: 500, payableShareCents: 426, feeShareCents: 74 });
  assert.deepEqual(incrementalAllocation(s1, s2), { refundedGrossCents: 250, payableShareCents: 212, feeShareCents: 38 });
  assert.deepEqual(incrementalAllocation(s2, s3), { refundedGrossCents: 250, payableShareCents: 213, feeShareCents: 37 });
});

await check("A3 full refund is exact; over-refund capped; zero refund; invalid inputs rejected", () => {
  for (const [g, p] of [[1000, 851], [101, 1], [5000, 4451], [50000, 44951], [137, 75]] as const) {
    const full = platformHoldCumulativeAllocation({ grossCents: g, payableCents: p, totalRefundedCents: g });
    assert.deepEqual([full.payableShareCents, full.feeShareCents], [p, g - p], `full ${g}`);
    const over = platformHoldCumulativeAllocation({ grossCents: g, payableCents: p, totalRefundedCents: g * 3 });
    assert.deepEqual([over.refundedGrossCents, over.payableShareCents, over.feeShareCents], [g, p, g - p], `over ${g}`);
  }
  const z = platformHoldCumulativeAllocation({ grossCents: 1000, payableCents: 851, totalRefundedCents: 0 });
  assert.deepEqual([z.payableShareCents, z.feeShareCents], [0, 0]);
  assert.throws(() => platformHoldCumulativeAllocation({ grossCents: 1000, payableCents: 851, totalRefundedCents: -1 }));
  assert.throws(() => platformHoldCumulativeAllocation({ grossCents: 1000, payableCents: 851, totalRefundedCents: 1.5 }));
  assert.throws(() => platformHoldCumulativeAllocation({ grossCents: 1000, payableCents: 1001, totalRefundedCents: 1 }));
  assert.throws(() => destinationAllocationFromStripe({ grossCents: 1000, payableCents: 851, totalRefundedCents: 500, stripeApplicationFeeRefundedCents: Number.NaN }));
});

await check("A4 1-cent refunds: repeated small refunds converge exactly, monotonic, never exceed originals", () => {
  const g = 1000, p = 851;
  let prev = platformHoldCumulativeAllocation({ grossCents: g, payableCents: p, totalRefundedCents: 0 });
  let sumP = 0, sumF = 0;
  for (let c = 1; c <= g; c += 1) {
    const cur = platformHoldCumulativeAllocation({ grossCents: g, payableCents: p, totalRefundedCents: c });
    const inc = incrementalAllocation(prev, cur);
    assert.equal(inc.payableShareCents + inc.feeShareCents, 1);
    assert.ok(inc.payableShareCents >= 0 && inc.feeShareCents >= 0, `non-negative increment at ${c}`);
    sumP += inc.payableShareCents;
    sumF += inc.feeShareCents;
    prev = cur;
  }
  assert.deepEqual([sumP, sumF], [p, g - p]);
  const one = platformHoldCumulativeAllocation({ grossCents: g, payableCents: p, totalRefundedCents: 1 });
  assert.deepEqual([one.payableShareCents, one.feeShareCents], [1, 0], "0.851 → 1");
});

await check("A5 property test: 4,000 random tips/refund sequences — bounds, monotonicity, order independence, exact full refund", () => {
  let seed = 20261129;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let i = 0; i < 4000; i += 1) {
    const g = 100 + rnd(50_000);
    const fee = Math.floor((g * 10) / 100) + 49;
    const p = g - fee;
    const parts: number[] = [];
    let left = g;
    while (left > 0 && parts.length < 8) { const x = 1 + rnd(Math.max(1, Math.min(left, Math.ceil(g / 3)))); parts.push(Math.min(x, left)); left -= Math.min(x, left); }
    const run = (order: number[]) => {
      let total = 0; let last = platformHoldCumulativeAllocation({ grossCents: g, payableCents: p, totalRefundedCents: 0 });
      for (const x of order) {
        total += x;
        const cur = platformHoldCumulativeAllocation({ grossCents: g, payableCents: p, totalRefundedCents: total });
        assert.ok(cur.payableShareCents >= last.payableShareCents && cur.feeShareCents >= last.feeShareCents, "monotonic");
        assert.ok(cur.payableShareCents <= p && cur.feeShareCents <= fee, "bounded");
        assert.equal(cur.payableShareCents + cur.feeShareCents, Math.min(total, g));
        last = cur;
      }
      return last;
    };
    const a = run(parts);
    const b = run([...parts].reverse());
    assert.deepEqual(a, b, "the order of refunds does not matter");
    if (parts.reduce((s, x) => s + x, 0) === g) assert.deepEqual([a.payableShareCents, a.feeShareCents], [p, fee]);
  }
});

await check("A6 destination split uses Stripe's figure: fee refund 74 (down), 75 (up), 0 (not refunded), capped", () => {
  const f = (fee: number, total = 500) => destinationAllocationFromStripe({ grossCents: 1000, payableCents: 851, totalRefundedCents: total, stripeApplicationFeeRefundedCents: fee });
  assert.deepEqual([f(74).payableShareCents, f(74).feeShareCents], [426, 74]);
  assert.deepEqual([f(75).payableShareCents, f(75).feeShareCents], [425, 75]);
  assert.deepEqual([f(0).payableShareCents, f(0).feeShareCents], [500, 0], "fee not refunded: payable bears all");
  assert.deepEqual([f(999).payableShareCents, f(999).feeShareCents], [351, 149], "fee share capped at the fee");
  assert.deepEqual([f(149, 1000).payableShareCents, f(149, 1000).feeShareCents], [851, 149]);
  assert.deepEqual([f(0, 1000).payableShareCents, f(0, 1000).feeShareCents], [851, 0], "payable share capped at payable");
});

// ═══════════════════════════ B. destination charges ═══════════════════════════
await check("B1 €5 Dashboard refund with fee refunded (Stripe rounds down to 74): 426 / 74, verified, no discrepancy", async () => {
  const t = await tip("destination_employee");
  feeRefunded.set(t.charge, 74);
  await refund(t, 500);
  const r = await row(t.payableId);
  assert.deepEqual([r.refundedCents, r.feeRefundedCents, r.refundAllocationStatus], [426, 74, "stripe_verified"]);
  assert.equal(await disc(t.payableId, "application_fee_not_refunded"), null);
  assert.equal(await disc(t.payableId, "refund_allocation_unverified"), null);
});

await check("B2 Stripe rounds up (75): 425 / 75 — Stripe's figure wins over CareTip's own rounding", async () => {
  const t = await tip("destination_employee");
  feeRefunded.set(t.charge, 75);
  await refund(t, 500);
  const r = await row(t.payableId);
  assert.deepEqual([r.refundedCents, r.feeRefundedCents], [425, 75]);
});

await check("B3 Dashboard refund WITHOUT 'Refund application fee': payable bears 500, fee kept, non-alerting discrepancy", async () => {
  const t = await tip("destination_business");
  feeRefunded.set(t.charge, 0);
  await refund(t, 500);
  const r = await row(t.payableId);
  assert.deepEqual([r.refundedCents, r.feeRefundedCents, r.refundAllocationStatus], [500, 0, "stripe_verified"]);
  const d = await disc(t.payableId, "application_fee_not_refunded");
  assert.ok(d && d.status === "open");
  assert.equal((d!.details as Record<string, unknown>).automaticAction, "none");
  // Distinct from the transfer-reversal discrepancy (P1-2): the transfer WAS reversed here.
  assert.equal(await prisma.paymentDiscrepancy.count({ where: { kind: "refund_without_transfer_reversal", transactionId: t.tipId } }), 0);
});

await check("B4 missing transfer reversal AND missing fee refund are two separate discrepancies", async () => {
  const t = await tip("destination_employee");
  feeRefunded.set(t.charge, 0);
  const rid = `re_pra_both_${sfx}`;
  refundReversal.set(rid, null);
  await refund(t, 400, "succeeded", rid);
  assert.ok(await disc(t.payableId, "application_fee_not_refunded"));
  const p1 = await prisma.paymentDiscrepancy.findFirst({ where: { subjectKey: `refund:${rid}`, kind: "refund_without_transfer_reversal" } });
  assert.ok(p1 && p1.status === "open");
});

await check("B5 Stripe unavailable: no allocation invented — previous kept, unverified discrepancy; reconciliation retry fixes it", async () => {
  const t = await tip("destination_employee");
  feeRefunded.set(t.charge, 74);
  await refund(t, 500);
  feeUnavailable.add(t.charge);
  feeRefunded.set(t.charge, 112);
  await refund(t, 250);
  let r = await row(t.payableId);
  assert.deepEqual([r.refundedCents, r.feeRefundedCents, r.refundAllocationStatus], [426, 74, "unverified"], "kept the verified 500-cent allocation");
  assert.equal((await disc(t.payableId, "refund_allocation_unverified"))?.status, "open");
  feeUnavailable.delete(t.charge);
  const summary = await recheckRefundAllocations({ limit: 500 });
  assert.ok(summary.verified >= 1);
  r = await row(t.payableId);
  assert.deepEqual([r.refundedCents, r.feeRefundedCents, r.refundAllocationStatus], [638, 112, "stripe_verified"]);
  assert.equal((await disc(t.payableId, "refund_allocation_unverified"))?.status, "resolved");
});

await check("B6 delayed visibility: fee refund 0 first (verified zero), appears later → discrepancy auto-resolves", async () => {
  const t = await tip("destination_employee");
  feeRefunded.set(t.charge, 0);
  await refund(t, 500);
  assert.equal((await disc(t.payableId, "application_fee_not_refunded"))?.status, "open");
  feeRefunded.set(t.charge, 74);
  // Simulate a later refund-row change so the allocation is due for a re-read.
  await prisma.tipRefund.updateMany({ where: { tipId: t.tipId }, data: { updatedAt: new Date(Date.now() + 1000) } });
  await recheckRefundAllocations({ limit: 500 });
  const r = await row(t.payableId);
  assert.deepEqual([r.refundedCents, r.feeRefundedCents], [426, 74]);
  assert.equal((await disc(t.payableId, "application_fee_not_refunded"))?.status, "resolved");
});

await check("B7 duplicate and out-of-order deliveries: same allocation, one row per refund", async () => {
  const t = await tip("destination_employee");
  feeRefunded.set(t.charge, 112);
  const a = await refund(t, 500, "pending");
  await refund(t, 500, "succeeded", a);
  const b = await refund(t, 250, "succeeded");
  for (let i = 0; i < 3; i += 1) await refund(t, 500, "succeeded", a); // replays
  await refund(t, 500, "pending", a); // stale, ignored
  await refund(t, 250, "succeeded", b);
  const r = await row(t.payableId);
  assert.deepEqual([r.refundedCents, r.feeRefundedCents], [638, 112]);
  assert.equal(await prisma.tipRefund.count({ where: { tipId: t.tipId } }), 2);
});

await check("B8 concurrent refund events on one tip converge (no double count, fee never regresses)", async () => {
  const t = await tip("destination_employee", 2000);
  // fee 249, payable 1751; four 250-cent refunds; Stripe reports the cumulative fee refund.
  feeRefunded.set(t.charge, 124);
  await Promise.all([1, 2, 3, 4].map((i) => refund(t, 250, "succeeded", `re_pra_conc_${sfx}_${i}`)));
  await recheckRefundAllocations({ limit: 500 });
  const r = await row(t.payableId);
  assert.equal(r.refundedCents + r.feeRefundedCents, 1000, "all four refunds counted once");
  assert.equal(r.feeRefundedCents, 124);
  assert.equal(r.refundedCents, 876);
});

await check("B9 refund later reported failed lowers the allocation from Stripe's figures", async () => {
  const t = await tip("destination_employee");
  feeRefunded.set(t.charge, 74);
  const a = await refund(t, 500);
  feeRefunded.set(t.charge, 0);
  await refund(t, 500, "failed", a);
  const r = await row(t.payableId);
  assert.deepEqual([r.refundedCents, r.feeRefundedCents], [0, 0]);
});

await check("B10 full refund after partial with fee refunded proportionally: exact 851 / 149, status refunded", async () => {
  const t = await tip("destination_employee");
  feeRefunded.set(t.charge, 74);
  await refund(t, 500);
  feeRefunded.set(t.charge, 149);
  await refund(t, 500);
  const r = await row(t.payableId);
  assert.deepEqual([r.refundedCents, r.feeRefundedCents, r.status], [851, 149, "refunded"]);
});

await check("B11 many fee refunds on one fee: only the cumulative amount_refunded is used (no list paging needed)", async () => {
  const t = await tip("destination_employee", 5000); // fee 549, payable 4451
  let fee = 0;
  for (let i = 1; i <= 12; i += 1) {
    fee = Math.min(549, Math.round((i * 400 * 549) / 5000));
    feeRefunded.set(t.charge, fee);
    await refund(t, 400);
  }
  const r = await row(t.payableId);
  assert.equal(r.feeRefundedCents, fee);
  assert.equal(r.refundedCents, 4800 - fee);
});

// ═══════════════════════════ C. platform hold ═══════════════════════════
await check("C1 held tip, €5 refund: 426 / 74 proportional, nothing reversed, release would pay the 425 left", async () => {
  const t = await tip("platform_hold");
  const before = reversalCalls.length;
  await refund(t, 500);
  const r = await row(t.payableId);
  assert.deepEqual([r.refundedCents, r.feeRefundedCents, r.refundAllocationStatus, r.status], [426, 74, "proportional", "held_platform"]);
  assert.equal(remainingPayableCents(r), 425);
  assert.equal(reversalCalls.length, before, "no transfer reversal");
  assert.equal(await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED), null, "nothing released → nothing to reverse");
  assert.equal(feeReads > 0, true);
});

let released: Awaited<ReturnType<typeof tip>>;
await check("C2 RELEASED tip, €5 refund: no automatic reversal; a reversal request for 426 is opened", async () => {
  released = await tip("platform_hold", 1000, { released: true });
  const before = reversalCalls.length;
  await refund(released, 500);
  assert.equal(reversalCalls.length, before, "refund webhook never reverses a transfer");
  const r = await row(released.payableId);
  assert.deepEqual([r.refundedCents, r.feeRefundedCents, r.reversedCents], [426, 74, 0]);
  const d = await disc(released.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED);
  assert.ok(d && d.status === "open");
  assert.equal((d!.details as Record<string, unknown>).requiredCents, 426);
  assert.deepEqual(availableRecoveryActions(d!), ["recheck", "approve_reversal", "reject_reversal"]);
});

await check("C3 second refund (€2.50) updates the same request to 638; replays change nothing", async () => {
  const rid = await refund(released, 250);
  await refund(released, 250, "succeeded", rid);
  await refund(released, 250, "succeeded", rid);
  const d = await disc(released.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED);
  assert.equal((d!.details as Record<string, unknown>).requiredCents, 638);
  assert.equal(await prisma.paymentDiscrepancy.count({ where: { subjectKey: `payable:${released.payableId}`, kind: PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED } }), 1);
  assert.equal(reversalCalls.length, 0);
});

await check("C4 approval needs confirmation and a written reason; refusals are recorded and move nothing", async () => {
  const d = (await disc(released.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  await rejectsWith("CONFIRMATION_REQUIRED", () => executeRecoveryAction({ discrepancyId: d.id, action: "approve_reversal", approvedAmountCents: (d.details as Record<string, number>).requiredCents, actorUserId: admin.id, note: "employee overpaid after refund" }));
  await rejectsWith("REASON_REQUIRED", () => executeRecoveryAction({ discrepancyId: d.id, action: "approve_reversal", approvedAmountCents: (d.details as Record<string, number>).requiredCents, actorUserId: admin.id, confirm: true, note: "ok" }));
  await rejectsWith("ACTION_NOT_ALLOWED", () => executeRecoveryAction({ discrepancyId: d.id, action: "repair", actorUserId: admin.id, confirm: true, note: "trying the wrong path here" }));
  assert.equal(reversalCalls.length, 0);
  const rejected = await prisma.paymentDiscrepancyAction.count({ where: { discrepancyId: d.id, outcome: "rejected" } });
  assert.equal(rejected, 3);
});

await check("C5 authorisation: no session → 401; a manager is refused by the platform-admin gate; body amounts rejected", async () => {
  const d = (await disc(released.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  const mkRes = () => { const out: { status?: number; body?: unknown } = {}; const res = { status(c: number) { out.status = c; return res; }, json(b: unknown) { out.body = b; return res; } }; return { out, res }; };
  const a = mkRes();
  await postDiscrepancyAction({ params: { id: d.id }, body: { action: "approve_reversal", confirm: true, note: "no session should fail" } } as never, a.res as never);
  assert.equal(a.out.status, 401);
  const b = mkRes();
  let nextCalled = false;
  await requirePlatformAdmin({ user: { userId: managerUser.id, id: managerUser.id, role: "MANAGER" }, headers: {}, get: () => undefined } as never, b.res as never, () => { nextCalled = true; });
  assert.equal(nextCalled, false, "manager does not pass the platform-admin gate");
  assert.ok(b.out.status === 403 || b.out.status === 401);
  const c = mkRes();
  await postDiscrepancyAction({ params: { id: d.id }, body: { action: "approve_reversal", confirm: true, note: "client tries to set amount", amountCents: 1 }, user: { userId: admin.id, id: admin.id } } as never, c.res as never);
  assert.equal(c.out.status, 400, "amounts come from the ledger and Stripe, never the request");
  assert.equal(reversalCalls.length, 0);
});

await check("C6 approved reversal: Stripe re-read, one reversal of 638, ledger + audit trail, request closed", async () => {
  const d = (await disc(released.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  const res = await executeRecoveryAction({ discrepancyId: d.id, action: "approve_reversal", approvedAmountCents: (d.details as Record<string, number>).requiredCents, actorUserId: admin.id, confirm: true, note: "Guest got €7.50 back; employee share 6.38 reversed" });
  assert.equal(res.outcome, "succeeded");
  assert.equal(reversalCalls.length, 1);
  assert.equal(reversalCalls[0]!.amount, 638);
  assert.equal(reversalCalls[0]!.key, `emp_tip_refund_reversal:${released.payableId}:638`);
  const r = await row(released.payableId);
  assert.equal(r.reversedCents, 638);
  const after = await prisma.paymentDiscrepancy.findUniqueOrThrow({ where: { id: d.id } });
  assert.equal(after.status, "resolved");
  const act = await prisma.paymentDiscrepancyAction.findFirst({ where: { discrepancyId: d.id, action: "approve_reversal", outcome: "succeeded" } });
  assert.ok(act && act.actorUserId === admin.id && act.note?.includes("6.38") && act.completedAt);
  const result = act!.result as Record<string, unknown>;
  assert.equal(result.reversedCents, 638);
  assert.equal(result.stripeReversalId, "trr_appr_1");
  assert.ok(await prisma.auditLog.findFirst({ where: { action: "payment_discrepancy.approve_reversal", userId: admin.id } }));
});

await check("C7 duplicate approval: refused (already resolved); still exactly one reversal", async () => {
  const d = (await disc(released.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  await rejectsWith("ALREADY_RESOLVED", () => executeRecoveryAction({ discrepancyId: d.id, action: "approve_reversal", approvedAmountCents: (d.details as Record<string, number>).requiredCents, actorUserId: admin.id, confirm: true, note: "clicking approve a second time" }));
  assert.equal(reversalCalls.length, 1);
});

await check("C8 final €2.50 refund reopens the request for the remaining 213 (full refund total 851)", async () => {
  await refund(released, 250);
  const d = (await disc(released.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  assert.equal(d.status, "open");
  assert.equal((d.details as Record<string, unknown>).requiredCents, 213);
  const r = await row(released.payableId);
  assert.deepEqual([r.refundedCents, r.feeRefundedCents, r.status], [851, 149, "refunded"]);
});

await check("C9 rejection: recorded with reason, no money moves; a larger later requirement reopens it", async () => {
  const t = await tip("platform_hold", 1000, { released: true });
  await refund(t, 500);
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  await rejectsWith("REASON_REQUIRED", () => executeRecoveryAction({ discrepancyId: d.id, action: "reject_reversal", actorUserId: admin.id }));
  const before = reversalCalls.length;
  const res = await executeRecoveryAction({ discrepancyId: d.id, action: "reject_reversal", actorUserId: admin.id, note: "Goodwill: employee keeps the tip" });
  assert.equal(res.outcome, "succeeded");
  assert.equal(reversalCalls.length, before);
  let row1 = await prisma.paymentDiscrepancy.findUniqueOrThrow({ where: { id: d.id } });
  assert.equal(row1.status, "resolved");
  assert.equal(row1.adminResolution, "reversal_rejected");
  assert.equal((row1.details as Record<string, unknown>).rejectedRequiredCents, 426);
  // Replay of the same refund: decision stands.
  await prisma.$executeRaw`SELECT 1`;
  const { evaluatePlatformHoldRefundReversal } = await import("../src/services/finance/platformHoldRefundReversal.service.js");
  await evaluatePlatformHoldRefundReversal(t.payableId);
  row1 = await prisma.paymentDiscrepancy.findUniqueOrThrow({ where: { id: d.id } });
  assert.equal(row1.status, "resolved", "same amount: rejection stands");
  await refund(t, 250);
  row1 = await prisma.paymentDiscrepancy.findUniqueOrThrow({ where: { id: d.id } });
  assert.equal(row1.status, "open", "more refunded since the rejection: fresh decision needed");
  assert.equal(row1.adminResolution, null);
});

await check("C10 Stripe reversal failure: action failed, request stays open, ledger untouched", async () => {
  const t = await tip("platform_hold", 1000, { released: true });
  await refund(t, 500);
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  failNextReversal = true;
  const res = await executeRecoveryAction({ discrepancyId: d.id, action: "approve_reversal", approvedAmountCents: (d.details as Record<string, number>).requiredCents, actorUserId: admin.id, confirm: true, note: "approve but Stripe rejects it" });
  assert.equal(res.outcome, "failed");
  assert.equal((await row(t.payableId)).reversedCents, 0);
  assert.equal((await prisma.paymentDiscrepancy.findUniqueOrThrow({ where: { id: d.id } })).status, "open");
  // Retry succeeds once.
  const ok = await executeRecoveryAction({ discrepancyId: d.id, action: "approve_reversal", approvedAmountCents: (d.details as Record<string, number>).requiredCents, actorUserId: admin.id, confirm: true, note: "retry after funds arrived" });
  assert.equal(ok.outcome, "succeeded");
  assert.equal((await row(t.payableId)).reversedCents, 426);
});

await check("C11 concurrent approvals: one reversal, others refused", async () => {
  const t = await tip("platform_hold", 1000, { released: true });
  await refund(t, 500);
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  const before = reversalCalls.length;
  const results = await Promise.allSettled([1, 2, 3, 4].map(() =>
    executeRecoveryAction({ discrepancyId: d.id, action: "approve_reversal", approvedAmountCents: (d.details as Record<string, number>).requiredCents, actorUserId: admin.id, confirm: true, note: "parallel approval click storm" }),
  ));
  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const refused = results.filter((r) => r.status === "rejected" && ["IN_PROGRESS", "ALREADY_RESOLVED"].includes((r.reason as PaymentRecoveryError).code));
  assert.equal(fulfilled.length + refused.length, 4);
  assert.equal(reversalCalls.length - before, 1, "exactly one reversal");
  assert.equal((await row(t.payableId)).reversedCents, 426);
});

await check("C12 crash after Stripe reversed, before the ledger write: retry adopts CareTip's own reversal (no second one)", async () => {
  const t = await tip("platform_hold", 1000, { released: true });
  await refund(t, 500);
  const tr = transfers.get(t.transferId)!;
  // Stripe already holds CareTip's approved reversal for target 426; the ledger never recorded it.
  tr.amount_reversed = 426;
  tr.reversals.push({ id: "trr_crashed", amount: 426, metadata: { caretip_payable_id: t.payableId, caretip_reason: "refund_employee_share", caretip_target_refund_reversed: "426" } });
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  const before = reversalCalls.length;
  const res = await executeRecoveryAction({ discrepancyId: d.id, action: "approve_reversal", approvedAmountCents: (d.details as Record<string, number>).requiredCents, actorUserId: admin.id, confirm: true, note: "retry after the crash" });
  assert.equal(res.outcome, "succeeded");
  assert.equal(reversalCalls.length, before, "no new Stripe reversal");
  assert.equal((res.detail as Record<string, unknown>).adoptedExistingReversal, true);
  assert.equal((await row(t.payableId)).reversedCents, 426);
});

await check("C13 an unrecorded Dashboard reversal blocks approval (no double reversal); request stays open", async () => {
  const t = await tip("platform_hold", 1000, { released: true });
  await refund(t, 500);
  transfers.get(t.transferId)!.amount_reversed = 300; // someone reversed in the Dashboard
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  const before = reversalCalls.length;
  const res = await executeRecoveryAction({ discrepancyId: d.id, action: "approve_reversal", approvedAmountCents: (d.details as Record<string, number>).requiredCents, actorUserId: admin.id, confirm: true, note: "approve with an unknown reversal" });
  assert.equal(res.outcome, "failed");
  assert.equal(reversalCalls.length, before);
  assert.equal((await row(t.payableId)).reversedCents, 0);
});

await check("C14 dispute recovery reversals are not counted as refund reversals", () => {
  const req = computeRefundReversalRequirement({ payableCents: 851, refundedCents: 426, transferredCents: 851, reversedCents: 300, disputeRecoveredCents: 300 });
  assert.equal(req.refundReversedCents, 0);
  assert.equal(req.requiredCents, Math.min(851 - 425, 851 - 300));
  const released2 = computeRefundReversalRequirement({ payableCents: 851, refundedCents: 638, transferredCents: 425, reversedCents: 0, disputeRecoveredCents: 0 });
  assert.equal(released2.requiredCents, 212, "released after the first refund: only the later refund's share");
});

// ═══════════════════════════ D. business distribution ═══════════════════════════
await check("D1 business-distribution obligation falls by the payable share (426), not the gross refund (500)", async () => {
  const before = (await loadTipDistributionSummaryForBusiness(business2.id)).totalToDistributeCents;
  const t = await tip("destination_business", 1000, { biz: business2, emp: employee2 });
  const afterTip = (await loadTipDistributionSummaryForBusiness(business2.id)).totalToDistributeCents;
  assert.equal(afterTip - before, 851);
  feeRefunded.set(t.charge, 74);
  await refund(t, 500);
  const afterRefund = (await loadTipDistributionSummaryForBusiness(business2.id)).totalToDistributeCents;
  assert.equal(afterRefund - before, 425);
  const t2 = await tip("destination_business", 1000, { biz: business2, emp: employee2 });
  feeRefunded.set(t2.charge, 0);
  await refund(t2, 500);
  const afterNoFee = (await loadTipDistributionSummaryForBusiness(business2.id)).totalToDistributeCents;
  assert.equal(afterNoFee - afterRefund, 351, "fee not refunded: the business bears the full 500");
  feeRefunded.set(t2.charge, 149);
  await refund(t2, 500);
  const afterFull = (await loadTipDistributionSummaryForBusiness(business2.id)).totalToDistributeCents;
  assert.equal(afterFull - afterRefund, 0, "fully refunded tip leaves nothing to distribute");
});

// ═══════════════════════════ E. reporting consistency ═══════════════════════════
await check("E1 CareTip fee revenue, employee earnings, staff net and CSV all use the split", async () => {
  const u = await prisma.user.create({ data: { email: `pra-rep-${sfx}@example.com`, passwordHash: "x", role: "MANAGER", emailVerified: true, hasCompletedOnboarding: true, onboardingCompletedAt: new Date() } });
  const b = await prisma.business.create({ data: { name: `PRA REP ${sfx}`, slug: `pra-rep-${sfx}`, userId: u.id } });
  const e = await prisma.employee.create({ data: { name: "PRA Rep Staff", jobTitle: "Server", businessId: b.id } });
  const t = await tip("destination_employee", 1000, { biz: b, emp: e });
  feeRefunded.set(t.charge, 74);
  await refund(t, 500);
  const m = await loadBusinessFinancialMetrics(b.id, { period: "all" });
  assert.equal(m.caretipFeesEur, 0.75, "fee 1.49 − refunded fee share 0.74");
  assert.equal(m.totalCustomerTipsEur, 10, "gross guest tips unchanged");
  assert.equal(m.refundedEur, 5, "gross guest refunds unchanged");
  assert.equal(m.netCustomerTipsEur, 5);
  const em = await loadEmployeeFinancialMetrics(e.id);
  assert.equal(em.employeeEarningsEur, 4.25, "851 − 426");
  const list = await listGlobalTransactions({ q: t.tipId, take: 5, skip: 0 });
  const item = (list as { items: Array<Record<string, unknown>> }).items.find((x) => x.id === t.tipId)!;
  assert.equal(item.caretipFeeEur, 0.75);
  assert.equal(item.netToStaffEur, 4.25);
  // CSV export columns.
  const out: { body: string } = { body: "" };
  await new Promise<void>((resolve, reject) => {
    const res = {
      setHeader() {}, status() { return res; }, json() { resolve(); return res; },
      write(c: string) { out.body += c; return true; }, once() { return res; }, end() { resolve(); }, destroy() { resolve(); },
    };
    exportTransactions({ user: { userId: u.id, id: u.id, role: "MANAGER" }, query: {}, headers: {}, get: () => undefined } as never, res as never).catch(reject);
  });
  const header = out.body.split("\n")[0]!.replace(/^﻿/, "").split(",");
  const line = out.body.split("\n").find((l) => l.startsWith(t.tipId + ","))!.split(",");
  const col = (n: string) => line[header.indexOf(n)];
  assert.equal(col("caretip_fee_eur"), "1.49");
  assert.equal(col("caretip_fee_refunded_eur"), "0.74");
  assert.equal(col("payable_share_refunded_eur"), "4.26");
  assert.equal(col("refunded_eur"), "5.00", "gross guest refund");
  assert.equal(col("refund_allocation"), "stripe_verified");
});

// ═══════════════════════════ F. historical assessment ═══════════════════════════
async function snapshot() {
  const rows = await prisma.$queryRaw<Array<{ t: string; h: string }>>`
    SELECT 'payables' AS t, md5(string_agg(p::text, '|' ORDER BY p.id)) AS h FROM employee_tip_payables p
    UNION ALL SELECT 'refunds', md5(string_agg(r::text, '|' ORDER BY r.id)) FROM tip_refunds r
    UNION ALL SELECT 'discrepancies', md5(COALESCE(string_agg(d::text, '|' ORDER BY d.id), '')) FROM payment_discrepancies d
    UNION ALL SELECT 'tips', md5(string_agg(x::text, '|' ORDER BY x.id)) FROM tips x`;
  return Object.fromEntries(rows.map((r) => [r.t, r.h]));
}

await check("F1 historical assessment classifies legacy rows and writes nothing (checksums identical)", async () => {
  const u = await prisma.user.create({ data: { email: `pra-hist-${sfx}@example.com`, passwordHash: "x", role: "MANAGER", emailVerified: true } });
  const b = await prisma.business.create({ data: { name: `PRA HIST ${sfx}`, slug: `pra-hist-${sfx}`, userId: u.id } });
  const e = await prisma.employee.create({ data: { name: "Hist", jobTitle: "Server", businessId: b.id } });
  const legacy = async (model: Model, refundCents: number[], opts: { refunded: number; reversed?: number; transferred?: number; fee?: number; status?: string; currency?: string } ) => {
    const t = await tip(model, 1000, { biz: b, emp: e, released: (opts.transferred ?? 0) > 0, allocationStatus: null });
    await prisma.employeeTipPayable.update({
      where: { id: t.payableId },
      data: { refundedCents: opts.refunded, feeRefundedCents: opts.fee ?? 0, reversedCents: opts.reversed ?? 0, ...(opts.transferred != null ? { transferredCents: opts.transferred } : {}), refundAllocationStatus: (opts.status as never) ?? null },
    });
    for (const [i, c] of refundCents.entries()) {
      await prisma.tipRefund.create({ data: { businessId: b.id, tipId: t.tipId, stripeRefundId: `re_hist_${t.payableId}_${i}`, stripePaymentIntentId: t.pi, kind: "refund", status: "succeeded", amountEur: c / 100, currency: opts.currency ?? "eur", occurredAt: new Date() } });
    }
    return t;
  };
  const wrong = await legacy("platform_hold", [500], { refunded: 500 }); // legacy gross-based
  const correct = await legacy("platform_hold", [500, 250], { refunded: 638, fee: 112, status: "proportional" });
  const overReversed = await legacy("platform_hold", [500], { refunded: 500, reversed: 500, transferred: 851 });
  const destOk = await legacy("destination_employee", [500], { refunded: 500 });
  feeRefunded.set(destOk.charge, 74);
  const destMissing = await legacy("destination_employee", [300], { refunded: 300 });
  feeUnavailable.add(destMissing.charge);
  const mixed = await legacy("platform_hold", [200], { refunded: 200, currency: "usd" });
  const fullLegacy = await legacy("platform_hold", [1000], { refunded: 851 });

  const before = await snapshot();
  const report = await assessHistoricalPartialRefunds();
  const after = await snapshot();
  assert.deepEqual(after, before, "no table changed");
  assert.equal(report.readOnly, true);
  const find = (id: string) => report.tips.find((x) => x.payableId === id)!;
  assert.equal(find(wrong.payableId).classification, "confirmed_difference");
  assert.deepEqual(find(wrong.payableId).proposed, { payableShareCents: 426, feeShareCents: 74 });
  assert.deepEqual(find(wrong.payableId).difference, { payableShareCents: -74, feeShareCents: 74 });
  assert.equal(find(correct.payableId).classification, "already_correct");
  assert.equal(find(overReversed.payableId).classification, "manual_review");
  assert.equal(find(overReversed.payableId).employeeOverReversedCents, 74, "legacy auto-reversal took 500, policy share is 426");
  assert.equal(find(destOk.payableId).classification, "confirmed_difference");
  assert.deepEqual(find(destOk.payableId).proposed, { payableShareCents: 426, feeShareCents: 74 });
  assert.equal(find(destMissing.payableId).classification, "incomplete_evidence");
  assert.equal(find(destMissing.payableId).proposed, null, "no invented allocation without Stripe evidence");
  assert.equal(find(mixed.payableId).classification, "manual_review");
  assert.equal(find(fullLegacy.payableId).partial, false);
  assert.deepEqual(find(fullLegacy.payableId).difference, { payableShareCents: 0, feeShareCents: 149 }, "full refunds: only the fee share was never recorded");
  assert.ok(report.byBusiness.some((x) => x.businessId === b.id));
  assert.ok(report.byEmployee.some((x) => x.employeeId === e.id));
  assert.ok(report.totals.some((x) => x.currency === "usd"), "per-currency totals");
  assert.equal(report.tips.filter((x) => x.payableId === wrong.payableId).length, 1, "no double counting");
  feeUnavailable.delete(destMissing.charge);
});

await check("F2 the database itself refuses writes inside the assessment's READ ONLY transaction", async () => {
  await assert.rejects(
    () => prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      await tx.$executeRaw`UPDATE employee_tip_payables SET fee_refunded_cents = fee_refunded_cents WHERE false`;
    }),
    (err: unknown) => /read-only transaction|25006/i.test(String((err as Error)?.message ?? err)),
  );
});

await check("F3 assessment has no write path: module source contains no write calls", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/services/finance/partialRefundHistoricalAssessment.service.ts", import.meta.url), "utf8");
  assert.ok(!/\.(update|updateMany|create|createMany|delete|deleteMany|upsert)\(/.test(src), "no Prisma write method");
  assert.ok(!/\b(INSERT|UPDATE|DELETE|ALTER|TRUNCATE)\b/.test(src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")), "no write SQL");
  assert.ok(src.includes("SET TRANSACTION READ ONLY"));
});

__setApplicationFeeEvidenceFnForTests(null);
__setRefundsRetrieveFnForTests(null);
__setEmployeeTipTransferRetrieveFnForTests(null);
__setEmployeeTipTransferReversalFnForTests(null);
__setEmployeeTipTransferListReversalsFnForTests(null);
void Prisma;
console.log(`partial-refund-allocation: ${passed} passed, ${failures.length} failed`);
await prisma.$disconnect();
process.exit(failures.length ? 1 : 0);
