/**
 * Audit P2-2 — the business "Paid out" total must exclude payouts the bank returned, consistently with
 * platform payout analytics. Payouts go through the real Connect payout webhook state machine.
 *
 *   CARETIP_ISOLATED_POSTGRES_URL=postgresql://…@127.0.0.1:…/db node scripts/safe-test.mjs test:payout-summary-returns
 *
 * Disposable loopback Postgres only. No Stripe call succeeds (egress blocked); the list sync and
 * balance-line reconciliation that run on the side fail closed and are not part of these totals.
 */
import assert from "node:assert/strict";
import type Stripe from "stripe";
import { prisma } from "../src/prisma.js";
import { handleConnectPayoutEvent, summarizePayoutsForBusiness } from "../src/services/stripeConnectPayout.service.js";
import { getPlatformPayoutAnalytics } from "../src/services/platformPayoutAnalytics.service.js";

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

const sfx = Date.now().toString(36);
const acct = `acct_psr${sfx}`;
const user = await prisma.user.create({ data: { email: `psr-${sfx}@example.com`, passwordHash: "x", role: "MANAGER", emailVerified: true } });
const business = await prisma.business.create({ data: { name: `PSR ${sfx}`, slug: `psr-${sfx}`, userId: user.id, stripeAccountId: acct } });

// All payouts are "created" inside one fixed window in 2003 so platform analytics sees only these.
const WINDOW_START = new Date("2003-03-01T00:00:00Z");
const WINDOW_END = new Date("2003-03-31T23:59:59Z");
const created = (day: number) => Math.floor(new Date(`2003-03-${String(day).padStart(2, "0")}T10:00:00Z`).getTime() / 1000);

let evtSeq = 0;
async function payoutEvent(type: string, id: string, amount: number, status: string, day: number, eventCreated: number) {
  evtSeq += 1;
  const event = {
    id: `evt_psr_${sfx}_${evtSeq}`,
    type,
    created: eventCreated,
    account: acct,
    livemode: false,
    data: {
      object: {
        id,
        object: "payout",
        amount,
        currency: "eur",
        status,
        created: created(day),
        arrival_date: created(day) + 86_400,
        method: "standard",
        type: "bank_account",
        failure_code: status === "failed" ? "account_closed" : null,
        failure_message: status === "failed" ? "The bank account has been closed" : null,
      },
    },
  } as unknown as Stripe.Event;
  return handleConnectPayoutEvent(event);
}

const T0 = 1_700_000_000;
// Platform analytics is global: compare deltas so earlier runs on a shared disposable DB do not count.
const platformBaseline = await getPlatformPayoutAnalytics({ startUtc: WINDOW_START, endUtc: WINDOW_END, timezone: "UTC" });
await check("setup: paid, pending, in_transit, failed, canceled and two returned payouts via webhooks", async () => {
  await payoutEvent("payout.paid", `po_psr_paid1_${sfx}`, 10_000, "paid", 2, T0 + 1);
  await payoutEvent("payout.paid", `po_psr_paid2_${sfx}`, 2_500, "paid", 3, T0 + 2);
  await payoutEvent("payout.created", `po_psr_pend_${sfx}`, 4_000, "pending", 4, T0 + 3);
  await payoutEvent("payout.updated", `po_psr_transit_${sfx}`, 1_500, "in_transit", 5, T0 + 4);
  await payoutEvent("payout.failed", `po_psr_fail_${sfx}`, 900, "failed", 6, T0 + 5);
  await payoutEvent("payout.canceled", `po_psr_cancel_${sfx}`, 700, "canceled", 7, T0 + 6);
  // Returned, usual order: paid, then failed.
  await payoutEvent("payout.paid", `po_psr_ret1_${sfx}`, 3_000, "paid", 8, T0 + 7);
  const r1 = await payoutEvent("payout.failed", `po_psr_ret1_${sfx}`, 3_000, "failed", 8, T0 + 8);
  assert.equal(r1.reason, "payout_returned");
  // Returned, reverse delivery order: failed first, the older paid arrives late.
  await payoutEvent("payout.failed", `po_psr_ret2_${sfx}`, 1_200, "failed", 9, T0 + 10);
  const r2 = await payoutEvent("payout.paid", `po_psr_ret2_${sfx}`, 1_200, "paid", 9, T0 + 9);
  assert.equal(r2.reason, "payout_returned");
  const rows = await prisma.stripeConnectPayout.findMany({ where: { businessId: business.id }, select: { stripePayoutId: true, status: true } });
  assert.equal(rows.length, 8);
});

await check("business summary: completed = paid and not returned; returned reported separately", async () => {
  const s = await summarizePayoutsForBusiness(business.id);
  assert.equal(s.completedCount, 2, "two genuine paid payouts");
  assert.equal(s.completedAmountCents, 12_500, "10 000 + 2 500 — returned 3 000 excluded");
  assert.equal(s.returnedCount, 1, "ret1 (paid → failed) keeps status paid and is a return");
  assert.equal(s.returnedAmountCents, 3_000);
  assert.equal(s.pendingCount, 2, "pending + in_transit");
  assert.equal(s.pendingAmountCents, 5_500);
  assert.equal(s.inTransitCount, 1);
  assert.equal(s.failedCount, 2, "failed + ret2 (its stored status stayed failed; it never counts as paid)");
  assert.equal(s.failedAmountCents, 2_100);
  assert.equal(s.canceledCount, 1);
  assert.equal(s.totalAmountSentCents, 15_500, "everything Stripe sent, including the returned payout");
  assert.equal(s.totalCount, 8);
});

await check("duplicate return events do not double-subtract", async () => {
  await payoutEvent("payout.failed", `po_psr_ret1_${sfx}`, 3_000, "failed", 8, T0 + 20);
  await payoutEvent("payout.failed", `po_psr_ret1_${sfx}`, 3_000, "failed", 8, T0 + 21);
  const s = await summarizePayoutsForBusiness(business.id);
  assert.equal(s.completedAmountCents, 12_500);
  assert.equal(s.returnedCount, 1);
  const returns = await prisma.$queryRaw<{ c: number }[]>`SELECT COUNT(*)::int AS c FROM stripe_payout_returns WHERE business_id = ${business.id}`;
  assert.equal(returns[0]!.c, 2, "one return row per Stripe payout (ret1, ret2)");
});

await check("business and platform analytics agree on paid payouts for the same data", async () => {
  const s = await summarizePayoutsForBusiness(business.id);
  const platform = await getPlatformPayoutAnalytics({ startUtc: WINDOW_START, endUtc: WINDOW_END, timezone: "UTC" });
  const base = platformBaseline.summary;
  assert.equal(platform.summary.businessPayoutCount - base.businessPayoutCount, 8);
  assert.equal(platform.summary.paidCount - base.paidCount, s.completedCount, "platform paid count = business completed count");
  assert.equal(platform.summary.returnedCount - base.returnedCount, s.returnedCount);
});

await check("a business with no returns is unchanged (no subtraction)", async () => {
  const u2 = await prisma.user.create({ data: { email: `psr2-${sfx}@example.com`, passwordHash: "x", role: "MANAGER", emailVerified: true } });
  const b2 = await prisma.business.create({ data: { name: `PSR2 ${sfx}`, slug: `psr2-${sfx}`, userId: u2.id } });
  await prisma.stripeConnectPayout.create({
    data: {
      businessId: b2.id, stripeAccountId: `acct_psr2${sfx}`, stripePayoutId: `po_psr2_${sfx}`, amountCents: 4_321,
      currency: "eur", status: "paid", stripeCreatedAt: new Date("2003-04-02T10:00:00Z"),
      lastStripeEventCreated: T0, lastStripeEventType: "payout.paid",
    },
  });
  const s = await summarizePayoutsForBusiness(b2.id);
  assert.equal(s.completedAmountCents, 4_321);
  assert.equal(s.returnedCount, 0);
  assert.equal(s.returnedAmountCents, 0);
});

await check("tenant isolation: another business's return never reduces this business's total", async () => {
  const u3 = await prisma.user.create({ data: { email: `psr3-${sfx}@example.com`, passwordHash: "x", role: "MANAGER", emailVerified: true } });
  const b3 = await prisma.business.create({ data: { name: `PSR3 ${sfx}`, slug: `psr3-${sfx}`, userId: u3.id } });
  await prisma.stripeConnectPayout.create({
    data: {
      businessId: b3.id, stripeAccountId: `acct_psr3${sfx}`, stripePayoutId: `po_psr3_${sfx}`, amountCents: 5_000,
      currency: "eur", status: "paid", stripeCreatedAt: new Date("2003-05-02T10:00:00Z"),
      lastStripeEventCreated: T0, lastStripeEventType: "payout.paid",
    },
  });
  const before = await summarizePayoutsForBusiness(b3.id);
  assert.equal(before.completedAmountCents, 5_000);
  const mine = await summarizePayoutsForBusiness(business.id);
  assert.equal(mine.completedAmountCents, 12_500, "unchanged by the other business");
});

// Remove this suite's payout fixtures: other suites (payout-returns) count paid payouts globally.
const ownBusinessIds = await prisma.business.findMany({ where: { slug: { startsWith: `psr` }, name: { contains: sfx } }, select: { id: true } });
const ids = ownBusinessIds.map((b) => b.id);
await prisma.$executeRaw`DELETE FROM stripe_payout_returns WHERE business_id = ANY(${ids})`;
await prisma.stripeConnectPayoutBalanceLine.deleteMany({ where: { payout: { businessId: { in: ids } } } });
await prisma.stripeConnectPayout.deleteMany({ where: { businessId: { in: ids } } });

console.log(`payout-summary-returns: ${passed} passed, ${failures.length} failed`);
await prisma.$disconnect();
process.exit(failures.length ? 1 : 0);
