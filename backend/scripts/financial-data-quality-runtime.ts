/**
 * Audit P3-1 / P3-2 / P3-5 / P3-6 — business net tips, Stripe payment timestamps, precise employee
 * payout labels, and payout-history deletion safeguards.
 *
 *   CARETIP_ISOLATED_POSTGRES_URL=postgresql://…@127.0.0.1:…/db node scripts/safe-test.mjs test:financial-data-quality
 *
 * Disposable loopback Postgres only. Every Stripe call is stubbed.
 */
import assert from "node:assert/strict";
import type Stripe from "stripe";
import bcrypt from "bcrypt";
import { OnboardingVerificationStatus, Role, StripeConnectStatus } from "@prisma/client";
import { prisma } from "../src/prisma.js";
import {
  __setConnectedAccountRetrieveFnForTests,
  __setPaymentIntentsRetrieveFnForTests,
  __setRefundsListFnForTests,
  handleSuccessfulTipPayment,
  stripePaymentTimestamp,
} from "../src/services/stripe.service.js";
import { loadBusinessFinancialMetrics } from "../src/services/businessFinancialMetrics.service.js";
import { payoutStatusLabel } from "../src/services/employeeAnalytics.service.js";
import { BusinessHardDeleteBlockedError, deleteBusinessCascadeUsers } from "../src/services/business.service.js";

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

const sfx = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
async function venue(tag: string) {
  const hash = await bcrypt.hash("DataQuality!23", 4);
  const manager = await prisma.user.create({ data: { email: `dq-mgr-${tag}-${sfx}@example.com`, passwordHash: hash, role: Role.MANAGER, emailVerified: true, hasCompletedOnboarding: true } });
  const empUser = await prisma.user.create({ data: { email: `dq-emp-${tag}-${sfx}@example.com`, passwordHash: hash, role: Role.EMPLOYEE, emailVerified: true, isActive: true } });
  const business = await prisma.business.create({
    data: {
      name: `DQ ${tag} ${sfx}`, slug: `dq-${tag}-${sfx}`, userId: manager.id,
      onboardingVerificationStatus: OnboardingVerificationStatus.approved, operationalStatus: "active",
      stripeAccountId: `acct_dq_${tag}_${sfx}`, stripeConnectStatus: StripeConnectStatus.ready,
      employeeTipPayoutMode: "business_distribution", stripeChargesEnabled: true, stripePayoutsEnabled: true, stripeDetailsSubmitted: true,
    },
  });
  const employee = await prisma.employee.create({
    data: { name: `DQ Staff ${tag}`, jobTitle: "Server", businessId: business.id, userId: empUser.id, isActive: true, activationStatus: "active" },
  });
  return { manager, empUser, business, employee };
}

await check("E1 stripePaymentTimestamp: charge time, then PaymentIntent time; never in the future", async () => {
  const now = new Date("2026-11-28T12:00:00Z");
  const t = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
  assert.equal(
    stripePaymentTimestamp({ created: t("2026-11-25T09:00:00Z"), latest_charge: { created: t("2026-11-25T09:00:07Z") } as Stripe.Charge }, now).toISOString(),
    "2026-11-25T09:00:07.000Z",
  );
  assert.equal(stripePaymentTimestamp({ created: t("2026-11-25T09:00:00Z"), latest_charge: "ch_x" }, now).toISOString(), "2026-11-25T09:00:00.000Z");
  assert.equal(stripePaymentTimestamp({ created: t("2026-11-29T00:00:00Z"), latest_charge: null }, now).getTime(), now.getTime(), "future clamps to now");
  assert.equal(stripePaymentTimestamp({ created: 0 as unknown as number, latest_charge: null }, now).getTime(), now.getTime());
});

await check("E2 a webhook arriving 3 days late dates the tip at the payment, keeps arrival as recorded_at", async () => {
  const v = await venue("late");
  const paidAt = new Date(Date.now() - 3 * 86_400_000);
  paidAt.setUTCMilliseconds(0);
  const pi = `pi_dq_late_${sfx}`;
  __setPaymentIntentsRetrieveFnForTests(async (id) => ({
    id, object: "payment_intent", amount: 1000, amount_received: 1000, currency: "eur", status: "succeeded",
    application_fee_amount: 149, transfer_data: { destination: v.business.stripeAccountId },
    created: Math.floor(paidAt.getTime() / 1000) - 30,
    latest_charge: { id: `ch_${pi}`, object: "charge", created: Math.floor(paidAt.getTime() / 1000) } as Stripe.Charge,
  } as Stripe.PaymentIntent));
  __setConnectedAccountRetrieveFnForTests(async (id) => ({ id, charges_enabled: true, payouts_enabled: true }));
  __setRefundsListFnForTests(async () => []);
  const before = Date.now();
  await handleSuccessfulTipPayment({
    id: `cs_dq_late_${sfx}`, object: "checkout.session", payment_status: "paid", currency: "eur", amount_total: 1000,
    payment_intent: pi, metadata: { employeeId: v.employee.id, businessId: v.business.id },
  } as unknown as Stripe.Checkout.Session);
  const tip = await prisma.transaction.findUniqueOrThrow({ where: { stripePaymentIntentId: pi } });
  assert.equal(tip.status, "success");
  assert.equal(tip.createdAt.toISOString(), paidAt.toISOString(), "created_at = Stripe charge time");
  assert.ok(tip.recordedAt && tip.recordedAt.getTime() >= before - 1000, "recorded_at = webhook arrival");
  assert.ok(tip.recordedAt!.getTime() - tip.createdAt.getTime() > 2.9 * 86_400_000);
  const yy = String(paidAt.getUTCFullYear()).slice(-2);
  assert.ok(tip.receiptNumber?.startsWith(`CT-${yy}-`), `receipt dated by the payment year (${tip.receiptNumber})`);
  // A replay keeps the original row and its dates.
  await handleSuccessfulTipPayment({
    id: `cs_dq_late_${sfx}`, object: "checkout.session", payment_status: "paid", currency: "eur", amount_total: 1000,
    payment_intent: pi, metadata: { employeeId: v.employee.id, businessId: v.business.id },
  } as unknown as Stripe.Checkout.Session);
  assert.equal(await prisma.transaction.count({ where: { stripePaymentIntentId: pi } }), 1);
  __setPaymentIntentsRetrieveFnForTests(null);
  __setConnectedAccountRetrieveFnForTests(null);
  __setRefundsListFnForTests(null);
});

await check("E3 existing tips keep their dates: recorded_at is NULL on legacy rows (no backfilled evidence)", async () => {
  const cols = await prisma.$queryRaw<Array<{ column_default: string | null; is_nullable: string }>>`
    SELECT column_default, is_nullable FROM information_schema.columns WHERE table_name = 'tips' AND column_name = 'recorded_at'`;
  assert.equal(cols[0]?.is_nullable, "YES");
  assert.match(String(cols[0]?.column_default), /CURRENT_TIMESTAMP/i);
});

await check("E4 business net tips: refunds (by tip or PaymentIntent) and lost disputes, capped per tip, failed tips excluded", async () => {
  const v = await venue("net");
  const mk = (pi: string, amount: number, status: "success" | "failed" = "success") =>
    prisma.transaction.create({ data: { amount, status, businessId: v.business.id, employeeId: v.employee.id, stripePaymentIntentId: pi } });
  const a = await mk(`pi_dq_a_${sfx}`, 10);
  const b = await mk(`pi_dq_b_${sfx}`, 20);
  const c = await mk(`pi_dq_c_${sfx}`, 5);
  await mk(`pi_dq_f_${sfx}`, 50, "failed");
  await prisma.tipRefund.createMany({
    data: [
      // a: partial refund linked by tip id + a failed refund that must not count.
      { businessId: v.business.id, tipId: a.id, stripeRefundId: `re_dq_a1_${sfx}`, kind: "refund", status: "succeeded", amountEur: 3, occurredAt: new Date() },
      { businessId: v.business.id, tipId: a.id, stripeRefundId: `re_dq_a2_${sfx}`, kind: "refund", status: "failed", amountEur: 4, occurredAt: new Date() },
      // b: refund row written before the tip existed (tip_id NULL, matched by PaymentIntent) + lost dispute.
      { businessId: v.business.id, tipId: null, stripePaymentIntentId: b.stripePaymentIntentId, stripeRefundId: `re_dq_b1_${sfx}`, kind: "refund", status: "succeeded", amountEur: 5, occurredAt: new Date() },
      { businessId: v.business.id, tipId: b.id, stripeDisputeId: `dp_dq_b_${sfx}`, kind: "dispute", status: "lost", amountEur: 20, occurredAt: new Date() },
      // c: an open dispute does not reduce net.
      { businessId: v.business.id, tipId: c.id, stripeDisputeId: `dp_dq_c_${sfx}`, kind: "dispute", status: "needs_response", amountEur: 5, occurredAt: new Date() },
    ],
  });
  const m = await loadBusinessFinancialMetrics(v.business.id, { period: "all" });
  assert.equal(m.totalCustomerTipsEur, 35, "gross of success tips only");
  assert.equal(m.refundedEur, 8, "3 (a) + 5 (b, matched by PaymentIntent)");
  assert.equal(m.disputesLostEur, 15, "b's lost dispute capped at what was left after its refund (20 − 5)");
  assert.equal(m.netCustomerTipsEur, 12, "a 7 + b 0 + c 5");
  assert.equal(m.tipCount, 3);
});

await check("E5 employee payout labels say where the money is; refunded is never shown as completed", async () => {
  assert.equal(payoutStatusLabel("business_distribution", "held_business", true), "paid_to_business");
  assert.equal(payoutStatusLabel("business_distribution", "refunded", true), "refunded");
  assert.equal(payoutStatusLabel("direct_to_employee", "refunded", true), "refunded");
  assert.equal(payoutStatusLabel("direct_to_employee", "destination_settled", true), "transferred");
  assert.equal(payoutStatusLabel("direct_to_employee", "held_platform", true), "pending_release");
  const en = (await import("../../src/i18n/locales/en.json", { with: { type: "json" } })).default as Record<string, any>;
  const de = (await import("../../src/i18n/locales/de.json", { with: { type: "json" } })).default as Record<string, any>;
  for (const key of ["paid_to_business", "destination_settled", "transferred", "refunded"]) {
    for (const [lang, d] of [["en", en], ["de", de]] as const) {
      const label = d.employee.analytics.payoutStatus[key];
      assert.ok(typeof label === "string" && label.length > 0, `${lang}.${key}`);
      assert.ok(!/^(Completed|Abgeschlossen)$/.test(label), `${lang}.${key} must not say just "Completed" (${label})`);
    }
  }
});

await check("E6 payout evidence blocks business hard delete with a clear reason; the rows survive", async () => {
  const v = await venue("del");
  await prisma.employeeStripePayout.create({
    data: {
      employeeId: v.employee.id, businessId: v.business.id, stripeAccountId: `acct_dq_emp_${sfx}`, stripePayoutId: `po_dq_${sfx}`,
      amountCents: 1234, currency: "eur", status: "paid", stripeCreatedAt: new Date(), lastStripeEventCreated: 1, lastStripeEventType: "payout.paid",
    },
  });
  await assert.rejects(
    () => deleteBusinessCascadeUsers(v.business.id),
    (err: unknown) => err instanceof BusinessHardDeleteBlockedError && err.blocker === "payout_history",
  );
  assert.equal(await prisma.employeeStripePayout.count({ where: { stripePayoutId: `po_dq_${sfx}` } }), 1);
  assert.ok(await prisma.business.findUnique({ where: { id: v.business.id } }));
});

await check("E7 the database itself refuses to cascade-delete employee payout history", async () => {
  const v = await venue("fk");
  await prisma.employeeInstantPayoutRequest.create({
    data: { employeeId: v.employee.id, idempotencyKey: `dq_ip_${sfx}`, amountCents: 500, currency: "eur", status: "submitted", stripePayoutId: `po_dq_ip_${sfx}` },
  });
  await assert.rejects(() => prisma.employee.delete({ where: { id: v.employee.id } }), /Foreign key constraint|violates|P2003/i);
  assert.equal(await prisma.employeeInstantPayoutRequest.count({ where: { idempotencyKey: `dq_ip_${sfx}` } }), 1);
  const acct = await prisma.employeeStripeAccount.create({ data: { employeeId: v.employee.id, stripeAccountId: `acct_dq_sched_${sfx}` } });
  await prisma.employeeStripeScheduledPayoutRequest.create({
    data: { employeeId: v.employee.id, scheduleWindowKey: `w_${sfx}`, idempotencyKey: `dq_sp_${sfx}`, amountCents: 700, currency: "eur", status: "submitted" },
  });
  await assert.rejects(() => prisma.employeeStripeAccount.delete({ where: { id: acct.id } }), /Foreign key constraint|violates|P2003/i);
});

await check("E8 a business without financial history still hard-deletes (existing behaviour preserved)", async () => {
  const v = await venue("clean");
  await deleteBusinessCascadeUsers(v.business.id);
  assert.equal(await prisma.business.findUnique({ where: { id: v.business.id } }), null);
  assert.equal(await prisma.employee.count({ where: { id: v.employee.id } }), 0);
});

console.log(`financial-data-quality: ${passed} passed, ${failures.length} failed`);
await prisma.$disconnect();
process.exit(failures.length ? 1 : 0);
