/**
 * Business dashboard figures are net of Stripe-confirmed returns everywhere (integrity fix 1), with
 * lost chargebacks treated like lost disputes (fix 2), plus "remind team to connect Stripe".
 *
 *   CARETIP_ISOLATED_POSTGRES_URL=… node scripts/safe-test.mjs test:business-net-figures-and-reminders
 */
import "dotenv/config";
import "../src/loadEnv.js";
import assert from "node:assert/strict";
import {
  EmployeeTipPayoutMode,
  Role,
  StripeConnectStatus,
  TipRefundKind,
  TipRefundStatus,
  TipStatus,
} from "@prisma/client";
import bcrypt from "bcrypt";
import { prisma } from "../src/prisma.js";
import { businessUtcRangeForTimeframe } from "../src/utils/businessTime.js";
import { getBusinessStats, invalidateBusinessStatsCache } from "../src/services/business.service.js";
import { loadBusinessFinancialMetrics } from "../src/services/businessFinancialMetrics.service.js";
import {
  __setStripeConnectReminderClockForTests,
  remindEmployeesToConnectStripe,
} from "../src/services/notifications/employeeStripeConnectReminder.service.js";

function pass(msg: string) {
  console.log(`  ✓ ${msg}`);
}
function approx(a: number, b: number, label: string) {
  assert.ok(Math.abs(a - b) < 0.006, `${label}: expected ${b}, got ${a}`);
}

const suffix = `today_${Date.now()}`;
let passwordHash = "";

async function makeUser(tag: string, role: Role) {
  return prisma.user.create({
    data: { email: `${tag}-${suffix}@example.com`, passwordHash, role, emailVerified: true },
  });
}

async function makeBusiness(tag: string, mode: EmployeeTipPayoutMode) {
  const manager = await makeUser(`${tag}-mgr`, Role.MANAGER);
  return prisma.business.create({
    data: {
      name: `Venue ${tag}`,
      slug: `venue-${tag}-${suffix}`,
      userId: manager.id,
      timezone: "Europe/Berlin",
      stripeAccountId: `acct_${tag}_${suffix}`,
      stripeConnectStatus: StripeConnectStatus.ready,
      stripeChargesEnabled: true,
      stripePayoutsEnabled: true,
      employeeTipPayoutMode: mode,
    },
  });
}

async function makeEmployee(businessId: string, tag: string) {
  const user = await makeUser(`${tag}-emp`, Role.EMPLOYEE);
  const employee = await prisma.employee.create({
    data: { name: `Emp ${tag}`, jobTitle: "Server", businessId, userId: user.id },
  });
  return { user, employee };
}

async function testNetFigures() {
  const business = await makeBusiness("net", EmployeeTipPayoutMode.direct_to_employee);
  const a = await makeEmployee(business.id, "a");
  const b = await makeEmployee(business.id, "b");

  const range = businessUtcRangeForTimeframe("today", "Europe/Berlin")!;
  // Safely inside today in Berlin, whatever the time the test runs.
  const inToday = new Date(range.startUtc.getTime() + Math.max(1000, (Date.now() - range.startUtc.getTime()) / 2));
  const longAgo = new Date(range.startUtc.getTime() - 400 * 24 * 60 * 60_000);

  const tip = (amount: number, employeeId: string | null, status: TipStatus, createdAt: Date, key: string) =>
    prisma.transaction.create({
      data: { amount, status, employeeId, businessId: business.id, createdAt, stripePaymentIntentId: `pi_${key}_${suffix}` },
    });
  const ret = (tipId: string | null, kind: TipRefundKind, status: TipRefundStatus, amountEur: number, key: string, extra: Record<string, unknown> = {}) =>
    prisma.tipRefund.create({
      data: {
        businessId: business.id,
        tipId,
        ...(kind === TipRefundKind.refund ? { stripeRefundId: `re_${key}_${suffix}` } : { stripeDisputeId: `dp_${key}_${suffix}` }),
        kind,
        status,
        amountEur,
        occurredAt: new Date(),
        ...extra,
      },
    });

  await tip(10, a.employee.id, TipStatus.success, inToday, "a10");
  const a20 = await tip(20, a.employee.id, TipStatus.success, inToday, "a20");
  const b15 = await tip(15, b.employee.id, TipStatus.success, inToday, "b15");
  const b12 = await tip(12, b.employee.id, TipStatus.success, inToday, "b12");
  await tip(7, null, TipStatus.success, inToday, "venue7");
  const old = await tip(100, a.employee.id, TipStatus.success, longAgo, "a100old");
  await tip(50, a.employee.id, TipStatus.pending, inToday, "a50p");
  await tip(30, b.employee.id, TipStatus.failed, inToday, "b30f");

  await ret(a20.id, TipRefundKind.refund, TipRefundStatus.succeeded, 5, "a20");
  await ret(a20.id, TipRefundKind.refund, TipRefundStatus.pending, 3, "a20p"); // not confirmed: ignored
  await ret(a20.id, TipRefundKind.refund, TipRefundStatus.succeeded, 2, "a20usd", { currency: "usd" }); // not EUR: ignored
  await ret(b15.id, TipRefundKind.dispute, TipRefundStatus.lost, 15, "b15");
  await ret(b12.id, TipRefundKind.chargeback, TipRefundStatus.lost, 4, "b12"); // fix 2: chargebacks count
  await ret(null, TipRefundKind.refund, TipRefundStatus.succeeded, 40, "old", { stripePaymentIntentId: old.stripePaymentIntentId }); // matched by PaymentIntent

  // Today: gross 64, returned 5 + 15 + 4 = 24 -> net 40; 5 tips.
  const today = await loadBusinessFinancialMetrics(business.id, { period: "today", businessTimezone: "Europe/Berlin" });
  approx(today.totalCustomerTipsEur, 64, "hero gross today");
  approx(today.netCustomerTipsEur, 40, "hero net today (refund + lost dispute + lost chargeback)");
  approx(today.disputesLostEur, 19, "lost disputes + chargebacks");
  assert.equal(today.tipCount, 5);
  pass("hero: EUR succeeded refunds, lost disputes and lost chargebacks are deducted; pending / non-EUR ignored");

  invalidateBusinessStatsCache(business.id);
  const week = (await getBusinessStats(business.id, "week", "summary")) as unknown as {
    totalTips: number;
    tipCount: number;
    operationalPulse: { tipsToday: { amount: number; count: number } };
  };
  approx(week.operationalPulse.tipsToday.amount, today.netCustomerTipsEur, "overview Tips today = hero net today");
  assert.equal(week.operationalPulse.tipsToday.count, today.tipCount, "overview today count = hero count");
  const weekMetrics = await loadBusinessFinancialMetrics(business.id, { period: "week", businessTimezone: "Europe/Berlin" });
  approx(week.totalTips, weekMetrics.netCustomerTipsEur, "Total tips (week) = hero net week");
  assert.equal(week.tipCount, weekMetrics.tipCount);
  pass("overview Tips today and period cards use the hero net figure (fix 1)");

  const roster = (await getBusinessStats(business.id, "all", "roster")) as unknown as {
    employees: Array<{ id: string; tipsTotal: number }>;
  };
  const all = await loadBusinessFinancialMetrics(business.id, { period: "all", businessTimezone: "Europe/Berlin" });
  const rowA = roster.employees.find((e) => e.id === a.employee.id)!;
  const rowB = roster.employees.find((e) => e.id === b.employee.id)!;
  approx(rowA.tipsTotal, 10 + 15 + 60, "Team page A: 10 + (20-5) + (100-40)");
  approx(rowB.tipsTotal, 0 + 8, "Team page B: (15-15) + (12-4)");
  approx(rowA.tipsTotal + rowB.tipsTotal + 7, all.netCustomerTipsEur, "team rows + venue-level = hero net all time");
  pass("Team page per-person totals are net and add up to the hero (fix 1)");

  // Another venue never leaks in.
  const other = await makeBusiness("other", EmployeeTipPayoutMode.direct_to_employee);
  await prisma.transaction.create({
    data: { amount: 999, status: TipStatus.success, businessId: other.id, createdAt: inToday, stripePaymentIntentId: `pi_other_${suffix}` },
  });
  invalidateBusinessStatsCache(business.id);
  const again = (await getBusinessStats(business.id, "week", "summary")) as unknown as { operationalPulse: { tipsToday: { amount: number } } };
  approx(again.operationalPulse.tipsToday.amount, 40, "isolation");
  pass("only the venue's own tips and refunds");
}

async function testReminders() {
  const business = await makeBusiness("remind", EmployeeTipPayoutMode.direct_to_employee);
  const notReady = await makeEmployee(business.id, "nr");
  const ready = await makeEmployee(business.id, "rd");
  await prisma.employeeStripeAccount.create({
    data: {
      employeeId: ready.employee.id,
      stripeAccountId: `acct_rd_${suffix}`,
      stripeConnectStatus: StripeConnectStatus.ready,
      stripePayoutsEnabled: true,
      stripeDetailsSubmitted: true,
    },
  });
  const stalled = await makeEmployee(business.id, "st");
  await prisma.employeeStripeAccount.create({
    data: {
      employeeId: stalled.employee.id,
      stripeAccountId: `acct_st_${suffix}`,
      stripeConnectStatus: StripeConnectStatus.requires_information,
      stripePayoutsEnabled: false,
    },
  });
  const inactive = await makeEmployee(business.id, "in");
  await prisma.employee.update({ where: { id: inactive.employee.id }, data: { isActive: false } });
  const otherBiz = await makeBusiness("remind-other", EmployeeTipPayoutMode.direct_to_employee);
  const outsider = await makeEmployee(otherBiz.id, "out");

  const count = (userId: string) =>
    prisma.notification.count({ where: { userId, dedupeKey: { startsWith: "stripe-connect-reminder:" } } });

  let t = Date.now();
  __setStripeConnectReminderClockForTests(() => t);

  const first = await remindEmployeesToConnectStripe(business.id);
  assert.deepEqual(first, { ok: true, reminded: 2, alreadyReminded: 0, eligible: 2 });
  assert.equal(await count(notReady.user.id), 1);
  assert.equal(await count(stalled.user.id), 1);
  assert.equal(await count(ready.user.id), 0, "ready staff are not reminded");
  assert.equal(await count(inactive.user.id), 0, "inactive staff are not reminded");
  assert.equal(await count(outsider.user.id), 0, "other venues are never touched");
  const note = await prisma.notification.findFirst({ where: { userId: notReady.user.id }, orderBy: { createdAt: "desc" } });
  assert.ok(note && note.channels.includes("in_app") && note.channels.includes("push") && !note.channels.includes("email"));
  pass("reminds only not-ready, active staff of this venue; inbox + push, no email");

  const second = await remindEmployeesToConnectStripe(business.id);
  assert.deepEqual(second, { ok: true, reminded: 0, alreadyReminded: 2, eligible: 2 });
  const [c1, c2] = await Promise.all([
    remindEmployeesToConnectStripe(business.id),
    remindEmployeesToConnectStripe(business.id),
  ]);
  assert.equal(c1.ok && c1.reminded, 0);
  assert.equal(c2.ok && c2.reminded, 0);
  assert.equal(await count(notReady.user.id), 1);
  pass("at most once per employee per 24 h, also under double clicks");

  t += 25 * 60 * 60_000;
  const later = await remindEmployeesToConnectStripe(business.id);
  assert.deepEqual(later, { ok: true, reminded: 2, alreadyReminded: 0, eligible: 2 });
  pass("can remind again after 24 h");

  await prisma.business.update({
    where: { id: business.id },
    data: { employeeTipPayoutMode: EmployeeTipPayoutMode.business_distribution },
  });
  const bizMode = await remindEmployeesToConnectStripe(business.id);
  assert.deepEqual(bizMode, { ok: false, reason: "not_direct_mode" });
  pass("business-distribution mode: no reminders (staff do not need Stripe)");

  __setStripeConnectReminderClockForTests(null);
}

async function main() {
  passwordHash = await bcrypt.hash("Testpass1!", 4);
  console.log("net dashboard figures + stripe reminders");
  await testNetFigures();
  await testReminders();
  console.log("ALL PASS");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
