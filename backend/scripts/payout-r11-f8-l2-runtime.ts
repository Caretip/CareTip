/**
 * R11 corrections:
 *   F8 — scheduled bank payout create / reconcile and platform admin reconcile are live Stripe reads,
 *        not webhook events: no webhook provenance overwritten, no server-clock "webhook" time, and
 *        valid delayed webhooks are not rejected as stale (including rows written before the fix).
 *   L2 — bank-return detection allows the 5-minute clock skew only when a payout.failed webhook is
 *        compared with a live-read time; duplicate returns are impossible and genuinely older events
 *        are still ignored.
 * Stripe is faked in-process; nothing reaches the network.
 *
 * Run only against a disposable database:
 *   CARETIP_ISOLATED_POSTGRES_URL=… node scripts/safe-test.mjs test:payout-r11-f8-l2
 */
import "dotenv/config";
import "../src/loadEnv.js";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type Stripe from "stripe";
import { Role, StripeConnectPayoutStatus, StripeConnectStatus } from "@prisma/client";
import bcrypt from "bcrypt";
import { prisma } from "../src/prisma.js";
import {
  __setListPayoutBalanceTransactionsFnForTests,
  __setListPayoutBalanceTransactionPageFnForTests,
  __setRetrievePayoutForReconFnForTests,
  detectPayoutReturn,
  handleConnectPayoutEvent,
  ingestStripePayoutObjectForBusiness,
  isPayoutApiObservation,
  PAYOUT_API_READ_CLOCK_SKEW_SEC,
  PAYOUT_LIVE_READ_EVENT_TYPES,
  payoutReturnClockAllowanceSec,
  storedPayoutTimes,
} from "../src/services/stripeConnectPayout.service.js";
import { persistEmployeePayoutFromStripeObject } from "../src/services/employeeStripePayout.service.js";

let passed = 0;
let failed = 0;
function check(id: string, ok: boolean, detail: string) {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`  ${ok ? "✓" : "✗"} ${id}: ${detail}`);
}
const nowSec = () => Math.floor(Date.now() / 1000);
const S = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let seq = 0;

const STRIPE_PAYOUT_EVENT_TYPES = [
  "payout.created",
  "payout.updated",
  "payout.paid",
  "payout.failed",
  "payout.canceled",
  "payout.reconciliation_completed",
];

function payout(id: string, status: string, extra: Partial<Stripe.Payout> = {}): Stripe.Payout {
  const created = extra.created ?? nowSec() - 3600;
  return {
    id,
    object: "payout",
    amount: 2500,
    currency: "eur",
    status,
    created,
    arrival_date: created + 86_400,
    method: "standard",
    type: "bank_account",
    automatic: false,
    destination: "ba_f8l2_dest",
    failure_code: null,
    failure_message: null,
    ...extra,
  } as unknown as Stripe.Payout;
}
function event(type: string, account: string, obj: Stripe.Payout, created: number): Stripe.Event {
  return { id: `evt_f8l2_${S}_${++seq}`, object: "event", type, account, created, livemode: false, data: { object: obj } } as unknown as Stripe.Event;
}
const bizRow = (id: string) => prisma.stripeConnectPayout.findUnique({ where: { stripePayoutId: id } });
const empRow = (id: string) => prisma.employeeStripePayout.findUnique({ where: { stripePayoutId: id } });
const returnsFor = (id: string) =>
  prisma.$queryRawUnsafe<{ n: number; detected_via: string | null }[]>(
    `SELECT count(*)::int AS n, max("detected_via") AS detected_via FROM "stripe_payout_returns" WHERE "stripe_payout_id" = $1`,
    id,
  ).then((r) => r[0]!);

async function main() {
  console.log("R11 corrections F8 (live-read classification) and L2 (return-detection clock allowance)");
  __setListPayoutBalanceTransactionsFnForTests(async () => []);
  __setListPayoutBalanceTransactionPageFnForTests(async () => ({ data: [], hasMore: false, lastId: null }));
  __setRetrievePayoutForReconFnForTests(async () => null);

  const hash = await bcrypt.hash("F8l2Test!23", 4);
  const mgr = await prisma.user.create({ data: { email: `mgr_f8l2_${S}@example.com`, passwordHash: hash, role: Role.MANAGER, emailVerified: true } });
  const empUser = await prisma.user.create({ data: { email: `emp_f8l2_${S}@example.com`, passwordHash: hash, role: Role.EMPLOYEE, emailVerified: true, isActive: true } });
  const bizAcct = `acct_f8l2_biz_${S}`;
  const empAcct = `acct_f8l2_emp_${S}`;
  const biz = await prisma.business.create({ data: { name: `F8L2 ${S}`, slug: `f8l2-${S}`, userId: mgr.id, stripeAccountId: bizAcct } });
  const emp = await prisma.employee.create({ data: { name: `E ${S}`, jobTitle: "w", businessId: biz.id, userId: empUser.id, isActive: true, activationStatus: "active" } });
  await prisma.employeeStripeAccount.create({
    data: { employeeId: emp.id, stripeAccountId: empAcct, stripeConnectStatus: StripeConnectStatus.ready, stripePayoutsEnabled: true, stripeDetailsSubmitted: true },
  });

  try {
    // ============================================================ F8
    console.log("\n[F8] live-read classification");
    check("F8.1", [...PAYOUT_LIVE_READ_EVENT_TYPES].every(isPayoutApiObservation) && isPayoutApiObservation("payout.api_sync") && isPayoutApiObservation("payout.api_create"),
      "scheduled_create, scheduled_reconcile, admin_reconcile, api_sync and api_create are live reads");
    check("F8.2", STRIPE_PAYOUT_EVENT_TYPES.every((t) => !isPayoutApiObservation(t)), "Stripe's payout.* webhook event types are never treated as live reads");

    // Every payout event-type literal CareTip itself writes is either a Stripe webhook type or a live read.
    const srcDir = join(process.cwd(), "src", "services");
    const files = readdirSync(srcDir, { recursive: true }).map(String).filter((f) => f.endsWith(".ts"));
    const literals = new Set<string>();
    for (const f of files) {
      const text = readFileSync(join(srcDir, f), "utf8");
      for (const m of text.matchAll(/eventType:\s*"(payout\.[a-z_]+)"/g)) literals.add(m[1]!);
    }
    const unclassified = [...literals].filter((t) => !STRIPE_PAYOUT_EVENT_TYPES.includes(t) && !isPayoutApiObservation(t));
    check("F8.3", unclassified.length === 0 && ["payout.scheduled_create", "payout.scheduled_reconcile", "payout.admin_reconcile"].every((t) => literals.has(t)),
      `all CareTip-written payout event types are classified (${[...literals].sort().join(", ")}${unclassified.length ? `; UNCLASSIFIED ${unclassified.join(", ")}` : ""})`);

    const ids: Record<string, string> = {
      "payout.scheduled_create": "scheduled",
      "payout.scheduled_reconcile": "scheduled_reconcile",
      "payout.admin_reconcile": "admin_reconcile",
    };
    for (const [type, prefix] of Object.entries(ids)) {
      const tag = type.split(".")[1];
      const po = `po_f8l2_${tag}_${S}`;
      const created = nowSec() - 1800;
      // Same arguments as the production call sites (event type and synthetic event id).
      await ingestStripePayoutObjectForBusiness({
        businessId: biz.id,
        stripeAccountId: bizAcct,
        payout: payout(po, "in_transit", { created }),
        eventType: type,
        eventId: `${prefix}:idem_${S}`,
      });
      let row = await bizRow(po);
      check(`F8.${tag}.a`, row?.lastStripeEventCreated === 0 && row.lastStripeEventId === null && row.lastStripeEventType === type && row.lastApiSyncAt !== null,
        `${type}: recorded as a live read (no webhook time, no synthetic event id)`);

      const hook = event("payout.paid", bizAcct, payout(po, "paid", { created }), nowSec() - 120);
      const r = await handleConnectPayoutEvent(hook);
      row = await bizRow(po);
      check(`F8.${tag}.b`, r.matched && !r.skippedStale && row?.status === "paid" && row.lastStripeEventId === hook.id && row.lastStripeEventType === "payout.paid" && row.lastStripeEventCreated === hook.created,
        `${type}: delayed webhook created before the read is applied with its own provenance`);

      const syncBefore = row!.lastApiSyncAt!.getTime();
      await new Promise((res) => setTimeout(res, 15));
      await ingestStripePayoutObjectForBusiness({
        businessId: biz.id,
        stripeAccountId: bizAcct,
        payout: payout(po, "paid", { created }),
        eventType: type,
        eventId: `${prefix}:idem2_${S}`,
      });
      row = await bizRow(po);
      check(`F8.${tag}.c`, row?.lastStripeEventId === hook.id && row.lastStripeEventType === "payout.paid" && row.lastStripeEventCreated === hook.created && row.lastApiSyncAt!.getTime() > syncBefore,
        `${type}: a later read keeps the genuine webhook provenance and only stamps last_api_sync_at`);
    }

    // Row written by the old code: type payout.scheduled_create with the server clock as "event time".
    const poLegacy = `po_f8l2_legacy_${S}`;
    const lc = nowSec() - 3000;
    await handleConnectPayoutEvent(event("payout.created", bizAcct, payout(poLegacy, "pending", { created: lc }), lc + 1));
    await prisma.stripeConnectPayout.update({
      where: { stripePayoutId: poLegacy },
      data: { status: StripeConnectPayoutStatus.in_transit, lastStripeEventType: "payout.scheduled_create", lastStripeEventCreated: nowSec(), lastStripeEventId: `scheduled:legacy_${S}`, lastApiSyncAt: null },
    });
    const legacyHook = event("payout.paid", bizAcct, payout(poLegacy, "paid", { created: lc }), nowSec() - 60);
    const lr = await handleConnectPayoutEvent(legacyHook);
    const lrow = await bizRow(poLegacy);
    check("F8.legacy", !lr.skippedStale && lrow?.status === "paid" && lrow.lastStripeEventId === legacyHook.id && lrow.lastApiSyncAt !== null,
      "row written by the pre-fix scheduled path: an older webhook now applies; its server time moves to last_api_sync_at");

    // A read that would move the status back is still refused.
    const poBack = `po_f8l2_back_${S}`;
    await handleConnectPayoutEvent(event("payout.paid", bizAcct, payout(poBack, "paid"), nowSec() - 30));
    const back = await ingestStripePayoutObjectForBusiness({ businessId: biz.id, stripeAccountId: bizAcct, payout: payout(poBack, "in_transit"), eventType: "payout.admin_reconcile", eventId: `admin_reconcile:x_${S}` });
    check("F8.noregress", back.skippedStale === true && (await bizRow(poBack))?.status === "paid", `admin reconcile cannot move paid back to in transit (${back.reason})`);

    // ============================================================ L2
    console.log("\n[L2] bank-return detection clock allowance");
    {
      const live = storedPayoutTimes({ lastStripeEventType: "payout.api_sync", lastStripeEventCreated: 0, lastApiSyncAt: new Date() });
      const hookOnly = storedPayoutTimes({ lastStripeEventType: "payout.paid", lastStripeEventCreated: nowSec() - 100, lastApiSyncAt: null });
      const hookNewer = storedPayoutTimes({ lastStripeEventType: "payout.paid", lastStripeEventCreated: nowSec(), lastApiSyncAt: new Date(Date.now() - 60_000) });
      check("L2.1", payoutReturnClockAllowanceSec("webhook", live) === PAYOUT_API_READ_CLOCK_SKEW_SEC && payoutReturnClockAllowanceSec("webhook", hookOnly) === 0 && payoutReturnClockAllowanceSec("webhook", hookNewer) === 0 && payoutReturnClockAllowanceSec("api", live) === 0,
        "allowance only when a webhook is compared with a newer live-read time");
      const t = nowSec();
      const base = { storedStatus: "paid" as const, storedEventCreated: t, storedPaidAt: null, incomingStatus: "failed" as const };
      check("L2.2", detectPayoutReturn({ ...base, incomingEventCreated: t - 60 }) === null && detectPayoutReturn({ ...base, incomingEventCreated: t - 60, clockAllowanceSec: 300 }) !== null && detectPayoutReturn({ ...base, incomingEventCreated: t - 400, clockAllowanceSec: 300 }) === null,
        "paid→failed within the allowance is a return; beyond it, or with no allowance, it is not");
      check("L2.3", detectPayoutReturn({ storedStatus: "failed", storedEventCreated: t, storedPaidAt: null, incomingStatus: "paid", incomingEventCreated: t - 30, clockAllowanceSec: 300 }) !== null
        && detectPayoutReturn({ storedStatus: "failed", storedEventCreated: t, storedPaidAt: null, incomingStatus: "paid", incomingEventCreated: t + 30, clockAllowanceSec: 300 }) === null,
        "reverse order (stored failed, late paid) is unchanged by the allowance");
    }

    // Business: live read paid, then a slightly earlier payout.failed webhook.
    const poRet = `po_f8l2_ret_${S}`;
    await ingestStripePayoutObjectForBusiness({ businessId: biz.id, stripeAccountId: bizAcct, payout: payout(poRet, "paid"), eventType: "payout.scheduled_reconcile", eventId: `scheduled_reconcile:r_${S}` });
    const failedHook = event("payout.failed", bizAcct, payout(poRet, "failed", { failure_code: "account_closed" }), nowSec() - 60);
    const r1 = await handleConnectPayoutEvent(failedHook);
    let ret = await returnsFor(poRet);
    check("L2.4", r1.returnRecorded === true && ret.n === 1 && ret.detected_via === "webhook" && (await bizRow(poRet))?.status === "paid",
      "business: live read paid + slightly earlier payout.failed → return recorded, row keeps paid history");
    const r2 = await handleConnectPayoutEvent(failedHook);
    const r3 = await handleConnectPayoutEvent(event("payout.failed", bizAcct, payout(poRet, "failed", { failure_code: "account_closed" }), nowSec() - 50));
    ret = await returnsFor(poRet);
    check("L2.5", !r2.returnRecorded && !r3.returnRecorded && ret.n === 1, "duplicate and repeated payout.failed deliveries never create a second return");

    // Employee: same scenario through the employee mirror.
    const poEmp = `po_f8l2_empret_${S}`;
    await persistEmployeePayoutFromStripeObject({ employeeId: emp.id, stripeAccountId: empAcct, payout: payout(poEmp, "paid") });
    const e1 = await handleConnectPayoutEvent(event("payout.failed", empAcct, payout(poEmp, "failed", { failure_code: "could_not_process" }), nowSec() - 90));
    const eret = await returnsFor(poEmp);
    check("L2.6", e1.returnRecorded === true && eret.n === 1 && (await empRow(poEmp))?.status === "paid", "employee: live read paid + slightly earlier payout.failed → return recorded once");

    // Genuinely older: between two webhook times there is no allowance.
    const poOld = `po_f8l2_old_${S}`;
    const paidAt = nowSec() - 1000;
    await handleConnectPayoutEvent(event("payout.paid", bizAcct, payout(poOld, "paid"), paidAt));
    const o1 = await handleConnectPayoutEvent(event("payout.failed", bizAcct, payout(poOld, "failed"), paidAt - 120));
    check("L2.7", !o1.returnRecorded && (await returnsFor(poOld)).n === 0 && (await bizRow(poOld))?.status === "paid",
      "a payout.failed older than the stored payout.paid webhook (both Stripe times) is not a return");

    // Genuinely older than the live read by more than the allowance.
    const poOld2 = `po_f8l2_old2_${S}`;
    await ingestStripePayoutObjectForBusiness({ businessId: biz.id, stripeAccountId: bizAcct, payout: payout(poOld2, "paid"), eventType: "payout.admin_reconcile", eventId: `admin_reconcile:o_${S}` });
    const o2 = await handleConnectPayoutEvent(event("payout.failed", bizAcct, payout(poOld2, "failed"), nowSec() - (PAYOUT_API_READ_CLOCK_SKEW_SEC + 300)));
    check("L2.8", !o2.returnRecorded && (await returnsFor(poOld2)).n === 0, "a payout.failed far older than the live read (beyond 5 minutes) is not a return");

    // A live read reporting failed after paid is still detected (api_sync label).
    const poApiRet = `po_f8l2_apiret_${S}`;
    await handleConnectPayoutEvent(event("payout.paid", bizAcct, payout(poApiRet, "paid"), nowSec() - 500));
    const a1 = await ingestStripePayoutObjectForBusiness({ businessId: biz.id, stripeAccountId: bizAcct, payout: payout(poApiRet, "failed"), eventType: "payout.scheduled_reconcile", eventId: `scheduled_reconcile:a_${S}` });
    const aret = await returnsFor(poApiRet);
    check("L2.9", a1.returnRecorded === true && aret.n === 1 && aret.detected_via === "api_sync", "live read failed after a paid webhook → return recorded and labelled as found by a live read");
  } finally {
    __setListPayoutBalanceTransactionsFnForTests(null);
    __setListPayoutBalanceTransactionPageFnForTests(null);
    __setRetrievePayoutForReconFnForTests(null);
    await new Promise((res) => setTimeout(res, 300));
    await prisma.$executeRawUnsafe(`DELETE FROM "stripe_payout_returns" WHERE "business_id" = $1`, biz.id).catch(() => undefined);
    await prisma.notification.deleteMany({ where: { userId: { in: [mgr.id, empUser.id] } } }).catch(() => undefined);
    await prisma.employeeStripePayout.deleteMany({ where: { employeeId: emp.id } });
    await prisma.$executeRawUnsafe(
      `DELETE FROM "stripe_connect_payout_balance_lines" WHERE "payout_id" IN (SELECT id FROM "stripe_connect_payouts" WHERE "business_id" = $1)`,
      biz.id,
    ).catch(() => undefined);
    await prisma.stripeConnectPayout.deleteMany({ where: { businessId: biz.id } });
    await prisma.employeeStripeAccount.deleteMany({ where: { employeeId: emp.id } });
    await prisma.employee.deleteMany({ where: { id: emp.id } });
    await prisma.business.deleteMany({ where: { id: biz.id } });
    await prisma.user.deleteMany({ where: { id: { in: [mgr.id, empUser.id] } } }).catch(() => undefined);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  await prisma.$disconnect();
  if (failed > 0) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exit(1);
});
