/**
 * Audit P1-2 — Dashboard refunds on destination charges must not silently skip the transfer reversal.
 *
 *   CARETIP_ISOLATED_POSTGRES_URL=postgresql://…@127.0.0.1:…/db node scripts/safe-test.mjs test:refund-transfer-reversal
 *
 * Disposable loopback Postgres only. Stripe is never contacted: refunds.retrieve and the platform-hold
 * reversal are stubbed. Covers the 10 scenarios of p1-remediation-plan-2026-11-28 plus the read-only
 * historical scan and the admin read model.
 */
import assert from "node:assert/strict";
import type Stripe from "stripe";
import { PaymentDiscrepancyStatus } from "@prisma/client";
import { prisma } from "../src/prisma.js";
import { __setApplicationFeeEvidenceFnForTests, __setRefundsRetrieveFnForTests } from "../src/services/stripe.service.js";
import { __setEmployeeTipTransferReversalFnForTests } from "../src/services/employeeTipRelease.service.js";
import { upsertStripeRefundEvent } from "../src/services/finance/tipRefunds.service.js";
import {
  assessDestinationRefundReversal,
  checkRefundTransferReversal,
  recheckPendingRefundTransferReversals,
  REFUND_REVERSAL_UNVERIFIED,
  REFUND_WITHOUT_TRANSFER_REVERSAL,
} from "../src/services/finance/refundTransferReversal.service.js";
import { listPaymentDiscrepancies, paymentDiscrepancySummary } from "../src/services/payments/paymentDiscrepancyAdmin.service.js";

let passed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${err instanceof Error ? (err.stack ?? err.message).split("\n").slice(0, 4).join(" | ") : String(err)}`);
  }
}

// ── Stripe stubs: refunds.retrieve answers from this map; a missing id throws like a network error.
const stripeRefunds = new Map<string, Stripe.Refund>();
let retrieveCalls = 0;
__setRefundsRetrieveFnForTests(async (id) => {
  retrieveCalls += 1;
  const r = stripeRefunds.get(id);
  if (!r) throw new Error("stubbed Stripe unavailable");
  return r;
});
const reversalCalls: number[] = [];
__setEmployeeTipTransferReversalFnForTests(async (_transferId, params) => {
  reversalCalls.push(Number(params.amount));
  return { id: `trr_stub_${reversalCalls.length}` } as Stripe.TransferReversal;
});
function stripeRefund(id: string, amount: number, status: string, reversed: number | null): Stripe.Refund {
  return {
    id,
    object: "refund",
    amount,
    status,
    transfer_reversal: reversed == null ? null : ({ id: `trr_${id}`, object: "transfer_reversal", amount: reversed } as Stripe.TransferReversal),
  } as unknown as Stripe.Refund;
}

// Partial-refund policy (2026-11-29): destination allocations need Stripe application-fee evidence.
// These transfer-reversal checks model Dashboard refunds without a fee refund (decision 4), so the
// payable bears the whole refund and the amounts below stay in gross cents.
__setApplicationFeeEvidenceFnForTests(async () => ({ kind: "stripe", applicationFeeId: "fee_mock", feeAmountCents: 149, feeRefundedCents: 0, currency: "eur" }));

const sfx = Date.now().toString(36);
const user = await prisma.user.create({
  data: { email: `rtr-${sfx}@example.com`, passwordHash: "x", role: "MANAGER", emailVerified: true },
});
const business = await prisma.business.create({ data: { name: `RTR ${sfx}`, slug: `rtr-${sfx}`, userId: user.id } });
const employee = await prisma.employee.create({ data: { name: "RTR Emp", jobTitle: "Server", businessId: business.id } });

let seq = 0;
type Model = "destination_employee" | "destination_business" | "platform_hold";
async function tip(model: Model, grossCents = 1000, opts?: { payable?: boolean; transferredCents?: number }) {
  seq += 1;
  const pi = `pi_rtr_${sfx}_${seq}`;
  const t = await prisma.transaction.create({
    data: { amount: grossCents / 100, status: "success", businessId: business.id, employeeId: employee.id, stripePaymentIntentId: pi },
  });
  if (opts?.payable !== false) {
    const fee = Math.floor(grossCents / 10) + 49;
    await prisma.employeeTipPayable.create({
      data: {
        transactionId: t.id,
        businessId: business.id,
        employeeId: employee.id,
        routingMode: model === "destination_business" ? "business_distribution" : "direct_to_employee",
        chargeModel: model,
        status: model === "destination_employee" ? "destination_settled" : model === "destination_business" ? "held_business" : "transferred",
        grossCents,
        platformFeeCents: fee,
        payableCents: grossCents - fee,
        transferredCents: opts?.transferredCents ?? (model === "destination_employee" ? grossCents - fee : 0),
        stripePaymentIntentId: pi,
        stripeDestinationAccountId: model === "platform_hold" ? null : `acct_rtr_${seq}`,
        stripeTransferId: `tr_rtr_${sfx}_${seq}`,
      },
    });
  }
  return { tipId: t.id, pi };
}
const refundEvt = (pi: string, id: string, cents: number, status: string) =>
  upsertStripeRefundEvent({ stripeRefundId: id, stripePaymentIntentId: pi, amountCents: cents, currency: "eur", status, occurredAt: new Date() });
const discrepancies = (refundId: string, kind?: string) =>
  prisma.paymentDiscrepancy.findMany({ where: { subjectKey: `refund:${refundId}`, ...(kind ? { kind } : {}) } });
const evidence = (refundId: string) => prisma.tipRefund.findUniqueOrThrow({ where: { stripeRefundId: refundId } });
const payable = (tipId: string) => prisma.employeeTipPayable.findUniqueOrThrow({ where: { transactionId: tipId } });

await check("P0 assessment is pure and fail-safe", async () => {
  assert.equal(assessDestinationRefundReversal(stripeRefund("r", 500, "succeeded", null), "destination_employee")?.status, "missing");
  assert.equal(assessDestinationRefundReversal(stripeRefund("r", 500, "succeeded", 500), "destination_employee")?.status, "ok");
  assert.equal(assessDestinationRefundReversal(stripeRefund("r", 500, "succeeded", 499), "destination_employee")?.status, "ok", "1-cent tolerance");
  assert.equal(assessDestinationRefundReversal(stripeRefund("r", 500, "succeeded", 300), "destination_business")?.status, "short");
  assert.equal(assessDestinationRefundReversal(stripeRefund("r", 500, "pending", null), "destination_employee"), null, "pending is not assessed");
  assert.equal(assessDestinationRefundReversal(stripeRefund("r", 500, "succeeded", null), "platform_hold")?.status, "not_applicable");
});

await check("S1 destination_employee full Dashboard refund WITHOUT reversal → one open discrepancy", async () => {
  const { tipId, pi } = await tip("destination_employee", 1000);
  const id = `re_s1_${sfx}`;
  stripeRefunds.set(id, stripeRefund(id, 1000, "succeeded", null));
  await refundEvt(pi, id, 1000, "succeeded");
  const rows = await discrepancies(id, REFUND_WITHOUT_TRANSFER_REVERSAL);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.status, PaymentDiscrepancyStatus.open);
  const d = rows[0]!.details as Record<string, unknown>;
  assert.equal(d.shortfallCents, 1000);
  assert.equal(d.automaticAction, "none");
  const ev = await evidence(id);
  assert.equal(ev.transferReversalCheckStatus, "missing");
  assert.equal(ev.transferReversedCents, 0);
  assert.equal(ev.expectedTransferReversalCents, 1000);
  const p = await payable(tipId);
  assert.equal(p.refundedCents, p.payableCents, "ledger still records what the customer got back (capped)");
  assert.equal(p.status, "refunded");
  assert.equal(reversalCalls.length, 0, "no automatic reversal");
});

await check("S2 same refund WITH full reversal → no discrepancy, evidence ok", async () => {
  const { pi } = await tip("destination_employee", 1000);
  const id = `re_s2_${sfx}`;
  stripeRefunds.set(id, stripeRefund(id, 1000, "succeeded", 1000));
  await refundEvt(pi, id, 1000, "succeeded");
  assert.equal((await discrepancies(id)).length, 0);
  const ev = await evidence(id);
  assert.equal(ev.transferReversalCheckStatus, "ok");
  assert.equal(ev.stripeTransferReversalId, `trr_${id}`);
  assert.equal(ev.transferReversedCents, 1000);
});

await check("S3 partial refund: proportional reversal ok; >1 cent short → short + shortfall", async () => {
  const a = await tip("destination_employee", 1000);
  const okId = `re_s3ok_${sfx}`;
  stripeRefunds.set(okId, stripeRefund(okId, 500, "succeeded", 500));
  await refundEvt(a.pi, okId, 500, "succeeded");
  assert.equal((await evidence(okId)).transferReversalCheckStatus, "ok");
  assert.equal((await discrepancies(okId)).length, 0);

  const b = await tip("destination_employee", 1000);
  const shortId = `re_s3short_${sfx}`;
  stripeRefunds.set(shortId, stripeRefund(shortId, 500, "succeeded", 300));
  await refundEvt(b.pi, shortId, 500, "succeeded");
  const rows = await discrepancies(shortId, REFUND_WITHOUT_TRANSFER_REVERSAL);
  assert.equal(rows.length, 1);
  assert.equal((rows[0]!.details as Record<string, unknown>).shortfallCents, 200);
  assert.equal((rows[0]!.details as Record<string, unknown>).result, "short");
  assert.equal((await payable(b.tipId)).refundedCents, 500);
});

await check("S4 replays (refund.updated ×3) and charge.refunded in the other order → one discrepancy, no double count", async () => {
  const { tipId, pi } = await tip("destination_employee", 2000);
  const id = `re_s4_${sfx}`;
  stripeRefunds.set(id, stripeRefund(id, 800, "succeeded", null));
  // charge.refunded path first, then refund.updated three times (same refund object).
  await upsertStripeRefundEvent({ stripeRefundId: id, stripePaymentIntentId: pi, stripeChargeId: `ch_s4_${sfx}`, amountCents: 800, currency: "eur", status: "succeeded", occurredAt: new Date() });
  for (let i = 0; i < 3; i += 1) await refundEvt(pi, id, 800, "succeeded");
  const rows = await discrepancies(id);
  assert.equal(rows.length, 1, "exactly one discrepancy row");
  assert.ok(rows[0]!.occurrences >= 4, "each sighting is counted on the same row");
  assert.equal((await payable(tipId)).refundedCents, 800, "refund applied once");
  assert.equal(await prisma.tipRefund.count({ where: { stripeRefundId: id } }), 1);
});

await check("S5 pending → succeeded: not assessed while pending; reversal attached on the later read → ok", async () => {
  const { pi } = await tip("destination_employee", 1000);
  const id = `re_s5_${sfx}`;
  stripeRefunds.set(id, stripeRefund(id, 1000, "pending", null));
  const before = retrieveCalls;
  await refundEvt(pi, id, 1000, "pending");
  assert.equal(retrieveCalls, before, "no Stripe read for a pending refund");
  assert.equal((await evidence(id)).transferReversalCheckStatus, null);
  stripeRefunds.set(id, stripeRefund(id, 1000, "succeeded", 1000));
  await refundEvt(pi, id, 1000, "succeeded");
  assert.equal((await evidence(id)).transferReversalCheckStatus, "ok");
  assert.equal((await discrepancies(id)).length, 0, "no false positive");
});

await check("S6 admin reverses later in the Dashboard; reconciliation re-check auto-resolves", async () => {
  const { pi } = await tip("destination_business", 1500);
  const id = `re_s6_${sfx}`;
  stripeRefunds.set(id, stripeRefund(id, 1500, "succeeded", null));
  await refundEvt(pi, id, 1500, "succeeded");
  assert.equal((await discrepancies(id, REFUND_WITHOUT_TRANSFER_REVERSAL))[0]?.status, "open");
  stripeRefunds.set(id, stripeRefund(id, 1500, "succeeded", 1500));
  const summary = await recheckPendingRefundTransferReversals({ limit: 500, refundIds: [id] });
  assert.equal(summary.scanned, 1);
  assert.equal(summary.ok, 1);
  const row = (await discrepancies(id, REFUND_WITHOUT_TRANSFER_REVERSAL))[0]!;
  assert.equal(row.status, PaymentDiscrepancyStatus.resolved);
  assert.ok(row.resolvedAt);
  assert.equal((await evidence(id)).transferReversalCheckStatus, "ok");
});

await check("S7 platform_hold is not applicable to this check and is NOT reversed automatically (decision 3b); destination_business is assessed", async () => {
  const ph = await tip("platform_hold", 1000, { transferredCents: 851 });
  const id = `re_s7ph_${sfx}`;
  const before = retrieveCalls;
  const callsBefore = reversalCalls.length;
  await refundEvt(ph.pi, id, 1000, "succeeded");
  assert.equal(retrieveCalls, before, "no Stripe refund read for platform hold");
  assert.equal((await evidence(id)).transferReversalCheckStatus, "not_applicable");
  assert.equal((await discrepancies(id)).length, 0);
  assert.equal(reversalCalls.length, callsBefore, "refund processing never reverses a transfer");
  const p = await payable(ph.tipId);
  assert.equal(p.reversedCents, 0);
  assert.deepEqual([p.refundedCents, p.feeRefundedCents], [851, 149], "full refund: proportional split is exact");
  const request = await prisma.paymentDiscrepancy.findFirst({ where: { subjectKey: `payable:${p.id}`, kind: "platform_hold_refund_reversal_required" } });
  assert.equal(request?.status, "open", "an administrator reversal request instead");
  assert.equal((request!.details as Record<string, unknown>).requiredCents, 851);

  const db = await tip("destination_business", 1000);
  const dbId = `re_s7db_${sfx}`;
  stripeRefunds.set(dbId, stripeRefund(dbId, 1000, "succeeded", null));
  await refundEvt(db.pi, dbId, 1000, "succeeded");
  assert.equal((await evidence(dbId)).transferReversalCheckStatus, "missing");
});

await check("S8 Stripe read fails → refund still recorded, unverified (no alert); later read supersedes, no duplicates", async () => {
  const { tipId, pi } = await tip("destination_employee", 1000);
  const id = `re_s8_${sfx}`;
  stripeRefunds.delete(id); // stub throws
  await refundEvt(pi, id, 1000, "succeeded");
  assert.equal((await payable(tipId)).refundedCents > 0, true, "ledger not blocked by the failed read");
  assert.equal((await evidence(id)).transferReversalCheckStatus, "unverified");
  const unverified = await discrepancies(id, REFUND_REVERSAL_UNVERIFIED);
  assert.equal(unverified.length, 1);
  await refundEvt(pi, id, 1000, "succeeded"); // webhook retry while Stripe still down
  assert.equal((await discrepancies(id, REFUND_REVERSAL_UNVERIFIED)).length, 1, "still one row");
  stripeRefunds.set(id, stripeRefund(id, 1000, "succeeded", null));
  await recheckPendingRefundTransferReversals({ limit: 500, refundIds: [id] });
  assert.equal((await discrepancies(id, REFUND_REVERSAL_UNVERIFIED))[0]!.status, PaymentDiscrepancyStatus.resolved);
  assert.equal((await discrepancies(id, REFUND_WITHOUT_TRANSFER_REVERSAL))[0]!.status, PaymentDiscrepancyStatus.open);
  assert.equal((await discrepancies(id)).length, 2, "one row per kind");
});

await check("S9 legacy tip without payable → no crash, no discrepancy, no Stripe read", async () => {
  const { pi } = await tip("destination_employee", 1000, { payable: false });
  const id = `re_s9_${sfx}`;
  const before = retrieveCalls;
  await refundEvt(pi, id, 1000, "succeeded");
  assert.equal(retrieveCalls, before);
  assert.equal((await discrepancies(id)).length, 0);
  assert.equal((await evidence(id)).transferReversalCheckStatus, "not_applicable");
});

await check("S10 concurrent deliveries of the same refund → one discrepancy, refund applied once", async () => {
  const { tipId, pi } = await tip("destination_employee", 1200);
  const id = `re_s10_${sfx}`;
  stripeRefunds.set(id, stripeRefund(id, 600, "succeeded", null));
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => refundEvt(pi, id, 600, "succeeded")));
  assert.deepEqual(results.filter((r) => r.status === "rejected"), [], "no delivery fails");
  assert.equal((await discrepancies(id)).length, 1);
  assert.equal((await payable(tipId)).refundedCents, 600);
  assert.equal(await prisma.tipRefund.count({ where: { stripeRefundId: id } }), 1);
});

await check("S10b 12 simultaneous first sightings of one new discrepancy → one row, every sighting counted", async () => {
  const { recordPaymentDiscrepancy } = await import("../src/services/payments/paymentDiscrepancy.service.js");
  const subjectKey = `refund:re_s10b_${sfx}`;
  const results = await Promise.allSettled(
    Array.from({ length: 12 }, () =>
      recordPaymentDiscrepancy({ workflow: "refund", kind: REFUND_WITHOUT_TRANSFER_REVERSAL, subjectKey, alert: false }),
    ),
  );
  assert.deepEqual(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason)), []);
  const rows = await prisma.paymentDiscrepancy.findMany({ where: { subjectKey } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.occurrences, 12);
  const opened = results.filter((r) => r.status === "fulfilled" && r.value === true).length;
  assert.equal(opened, 1, "exactly one caller reports opening it (one alert)");
});

await check("B1 breaker: 3 Stripe-wide failures stop the pass; a per-refund 4xx never does", async () => {
  const ids: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    const t = await tip("destination_employee", 1000);
    const id = `re_b1_${i}_${sfx}`;
    ids.push(id);
    stripeRefunds.delete(id);
    await refundEvt(t.pi, id, 1000, "succeeded"); // unverified (stub throws a non-Stripe error)
  }
  const transient = await recheckPendingRefundTransferReversals({
    refundIds: ids,
    retrieve: async () => { throw Object.assign(new Error("connection"), { type: "StripeConnectionError" }); },
  });
  assert.equal(transient.stoppedEarly, "stripe_unreachable");
  assert.equal(transient.scanned, 3, "stops after three consecutive Stripe-wide failures");

  const perRefund = await recheckPendingRefundTransferReversals({
    refundIds: ids,
    retrieve: async () => { throw Object.assign(new Error("No such refund"), { type: "StripeInvalidRequestError", statusCode: 404 }); },
  });
  assert.equal(perRefund.stoppedEarly, undefined);
  assert.equal(perRefund.scanned, 5, "a refund Stripe rejects does not block the others");
  assert.equal(perRefund.unverified, 5);
});

await check("B2 time budget bounds the pass", async () => {
  const t = await tip("destination_employee", 1000);
  const id = `re_b2_${sfx}`;
  stripeRefunds.delete(id);
  await refundEvt(t.pi, id, 1000, "succeeded");
  const r = await recheckPendingRefundTransferReversals({
    refundIds: [id],
    budgetMs: 1_000,
    retrieve: async () => {
      await new Promise((res) => setTimeout(res, 1_200));
      return stripeRefund(id, 1000, "succeeded", 1000);
    },
  });
  assert.equal(r.scanned, 1);
  assert.equal(r.ok, 1, "the read in flight completes; the budget is checked between refunds");
});

await check("H1 historical scan (dryRun) reports without writing", async () => {
  const { pi } = await tip("destination_employee", 1000);
  const id = `re_h1_${sfx}`;
  stripeRefunds.delete(id);
  await refundEvt(pi, id, 1000, "succeeded"); // unverified
  const before = await prisma.paymentDiscrepancy.count();
  const evBefore = await evidence(id);
  stripeRefunds.set(id, stripeRefund(id, 1000, "succeeded", null));
  const r = await checkRefundTransferReversal({ stripeRefundId: id, source: "historical_scan", dryRun: true });
  assert.equal(r.outcome, "missing");
  assert.equal(r.assessment?.expectedCents, 1000);
  assert.equal(await prisma.paymentDiscrepancy.count(), before, "no discrepancy written");
  const evAfter = await evidence(id);
  assert.equal(evAfter.transferReversalCheckStatus, evBefore.transferReversalCheckStatus, "no evidence written");
});

await check("A1 admin read model lists open refund discrepancies oldest-first, with summary counts", async () => {
  const list = await listPaymentDiscrepancies({ status: "open", workflow: "refund", kind: REFUND_WITHOUT_TRANSFER_REVERSAL, take: 100, skip: 0 });
  assert.ok(list.total >= 4, `expected several open refund discrepancies, got ${list.total}`);
  assert.ok(list.items.every((i) => i.businessName === `RTR ${sfx}` || i.businessId !== business.id));
  const times = list.items.map((i) => i.firstSeenAt);
  assert.deepEqual([...times].sort(), times, "oldest first");
  const summary = await paymentDiscrepancySummary();
  assert.ok(summary.open >= list.total);
  assert.ok(summary.byKind.some((k) => k.kind === REFUND_WITHOUT_TRANSFER_REVERSAL));
});

__setRefundsRetrieveFnForTests(null);
__setApplicationFeeEvidenceFnForTests(null);
__setEmployeeTipTransferReversalFnForTests(null);
console.log(`refund-transfer-reversal: ${passed} passed, ${failures.length} failed`);
await prisma.$disconnect();
process.exit(failures.length ? 1 : 0);
