/**
 * R11: payout history from the webhook mirror (employee and business), with F4 folded in.
 *   - payout.created / updated / paid / failed / canceled through the real webhook handler
 *   - duplicate and out-of-order events
 *   - API sync followed by a delayed webhook (no false "stale"), including rows written before R11
 *   - webhook provenance preserved across API syncs; API sync never moves a status back
 *   - mirror-first reads with live fallback (empty, overdue in flight, webhook health, Stripe down)
 *   - employee / business / colleague isolation
 * Stripe is faked in-process; nothing reaches the network.
 *
 * Run only against a disposable database:
 *   CARETIP_ISOLATED_POSTGRES_URL=… node scripts/safe-test.mjs test:payout-history-mirror
 */
import "dotenv/config";
import "../src/loadEnv.js";
import type Stripe from "stripe";
import { Role, StripeConnectPayoutStatus, StripeConnectStatus, StripeWebhookEventProcessingResult } from "@prisma/client";
import bcrypt from "bcrypt";
import { prisma } from "../src/prisma.js";
import {
  __clearConnectPayoutSyncThrottleForTests,
  __setListConnectPayoutsFnForTests,
  __setListPayoutBalanceTransactionsFnForTests,
  __setListPayoutBalanceTransactionPageFnForTests,
  __setRetrievePayoutForReconFnForTests,
  __waitForBusinessPayoutBackgroundSyncsForTests,
  decidePayoutWrite,
  handleConnectPayoutEvent,
  listPayoutsForBusiness,
  PAYOUT_API_READ_CLOCK_SKEW_SEC,
  storedPayoutTimes,
  summarizePayoutsForBusiness,
} from "../src/services/stripeConnectPayout.service.js";
import { persistEmployeePayoutFromStripeObject } from "../src/services/employeeStripePayout.service.js";
import {
  __clearEmployeePayoutMirrorResyncThrottleForTests,
  __setEmployeeStripePayoutListFnForTests,
  __waitForEmployeePayoutBackgroundResyncsForTests,
  listEmployeeStripeBankPayoutsForUser,
} from "../src/services/employeeStripeBankPayouts.service.js";
import {
  acquireStripeWebhookProcessingClaim,
  finalizeStripeWebhookClaimProcessed,
} from "../src/services/stripeWebhookProcessingClaim.service.js";

let passed = 0;
let failed = 0;
function check(id: string, ok: boolean, detail: string) {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${id}: ${detail}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${id}: ${detail}`);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nowSec = () => Math.floor(Date.now() / 1000);
const S = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
let seq = 0;

type Fixture = {
  userIds: string[];
  businessId: string;
  otherBusinessId: string;
  employeeUserId: string;
  employeeId: string;
  colleagueUserId: string;
  colleagueId: string;
  empAcct: string;
  colleagueAcct: string;
  bizAcct: string;
  otherBizAcct: string;
};

async function createFixture(): Promise<Fixture> {
  const passwordHash = await bcrypt.hash("MirrorTest!23", 4);
  const mk = (tag: string, role: Role) =>
    prisma.user.create({
      data: { email: `${tag}_r11_${S}@example.com`, passwordHash, role, emailVerified: true, isActive: true },
    });
  const mgr = await mk("mgr", Role.MANAGER);
  const mgr2 = await mk("mgr2", Role.MANAGER);
  const empUser = await mk("emp", Role.EMPLOYEE);
  const colUser = await mk("col", Role.EMPLOYEE);
  const bizAcct = `acct_r11_biz_${S}`;
  const otherBizAcct = `acct_r11_biz2_${S}`;
  const biz = await prisma.business.create({
    data: { name: `R11 ${S}`, slug: `r11-${S}`, userId: mgr.id, stripeAccountId: bizAcct },
  });
  const biz2 = await prisma.business.create({
    data: { name: `R11b ${S}`, slug: `r11b-${S}`, userId: mgr2.id, stripeAccountId: otherBizAcct },
  });
  const emp = await prisma.employee.create({
    data: { name: `Staff ${S}`, jobTitle: "Server", businessId: biz.id, userId: empUser.id, isActive: true, activationStatus: "active" },
  });
  const col = await prisma.employee.create({
    data: { name: `Col ${S}`, jobTitle: "Server", businessId: biz.id, userId: colUser.id, isActive: true, activationStatus: "active" },
  });
  const empAcct = `acct_r11_emp_${S}`;
  const colleagueAcct = `acct_r11_col_${S}`;
  for (const [employeeId, stripeAccountId] of [
    [emp.id, empAcct],
    [col.id, colleagueAcct],
  ] as const) {
    await prisma.employeeStripeAccount.create({
      data: {
        employeeId,
        stripeAccountId,
        stripeConnectStatus: StripeConnectStatus.ready,
        stripePayoutsEnabled: true,
        stripeDetailsSubmitted: true,
      },
    });
  }
  return {
    userIds: [mgr.id, mgr2.id, empUser.id, colUser.id],
    businessId: biz.id,
    otherBusinessId: biz2.id,
    employeeUserId: empUser.id,
    employeeId: emp.id,
    colleagueUserId: colUser.id,
    colleagueId: col.id,
    empAcct,
    colleagueAcct,
    bizAcct,
    otherBizAcct,
  };
}

async function destroyFixture(f: Fixture): Promise<void> {
  const empIds = [f.employeeId, f.colleagueId];
  const bizIds = [f.businessId, f.otherBusinessId];
  await prisma.$executeRawUnsafe(
    `DELETE FROM "stripe_payout_returns" WHERE "business_id" = ANY($1::text[])`,
    bizIds,
  ).catch(() => undefined);
  await prisma.notification.deleteMany({ where: { userId: { in: f.userIds } } }).catch(() => undefined);
  await prisma.employeeStripePayout.deleteMany({ where: { employeeId: { in: empIds } } });
  await prisma.$executeRawUnsafe(`DELETE FROM "stripe_connect_payout_balance_lines" WHERE "payout_id" IN (SELECT id FROM "stripe_connect_payouts" WHERE "business_id" = ANY($1::text[]))`, bizIds).catch(() => undefined);
  await prisma.stripeConnectPayout.deleteMany({ where: { businessId: { in: bizIds } } });
  await prisma.employeeStripeAccount.deleteMany({ where: { employeeId: { in: empIds } } });
  await prisma.employee.deleteMany({ where: { id: { in: empIds } } });
  await prisma.business.deleteMany({ where: { id: { in: bizIds } } });
  await prisma.user.deleteMany({ where: { id: { in: f.userIds } } }).catch(() => undefined);
  await prisma.stripeWebhookEvent.deleteMany({ where: { id: { startsWith: `evt_r11_${S}` } } });
}

function payout(id: string, status: string, extra: Partial<Stripe.Payout> = {}): Stripe.Payout {
  const created = extra.created ?? nowSec() - 3600;
  return {
    id,
    object: "payout",
    amount: 1234,
    currency: "eur",
    status,
    created,
    arrival_date: created + 86_400,
    method: "standard",
    type: "bank_account",
    automatic: true,
    destination: "ba_r11_dest",
    failure_code: null,
    failure_message: null,
    ...extra,
  } as unknown as Stripe.Payout;
}

function event(type: string, account: string, obj: Stripe.Payout, created: number, id?: string): Stripe.Event {
  return {
    id: id ?? `evt_r11_${S}_${++seq}`,
    object: "event",
    type,
    account,
    created,
    livemode: false,
    data: { object: obj },
  } as unknown as Stripe.Event;
}

const empRow = (stripePayoutId: string) => prisma.employeeStripePayout.findUnique({ where: { stripePayoutId } });
const bizRow = (stripePayoutId: string) => prisma.stripeConnectPayout.findUnique({ where: { stripePayoutId } });

async function main() {
  console.log("R11 payout history from the webhook mirror");
  // Reconciliation fakes for business webhook paths (no Stripe network).
  __setListPayoutBalanceTransactionsFnForTests(async () => []);
  __setListPayoutBalanceTransactionPageFnForTests(async () => ({ data: [], hasMore: false, lastId: null }));
  __setRetrievePayoutForReconFnForTests(async () => null);

  const f = await createFixture();
  try {
    // ---------------------------------------------------------------- unit: write rule
    console.log("\n[1] write rule (F4)");
    {
      const t = nowSec();
      const legacy = storedPayoutTimes({ lastStripeEventType: "payout.api_sync", lastStripeEventCreated: t, lastApiSyncAt: null });
      check("1.1", legacy.webhookCreated === 0 && legacy.apiObservedAt === t, "a pre-R11 API-sync row has no webhook time; its server time counts as a live-read time");
      const hook = storedPayoutTimes({ lastStripeEventType: "payout.paid", lastStripeEventCreated: t - 50, lastApiSyncAt: new Date((t - 10) * 1000) });
      check("1.2", hook.webhookCreated === t - 50 && hook.apiObservedAt === t - 10, "webhook and live-read times are kept apart");
      const d1 = decidePayoutWrite({ source: "webhook", storedStatus: "in_transit", stored: legacy, incomingStatus: "paid", incomingEventCreated: t - 60 });
      check("1.3", d1.apply, `older webhook advancing the status after a live read applies (${d1.reason})`);
      const d2 = decidePayoutWrite({ source: "webhook", storedStatus: "in_transit", stored: legacy, incomingStatus: "pending", incomingEventCreated: t - 60 });
      check("1.4", !d2.apply && d2.reason === "older_than_live_read", `older webhook cannot move the status behind a live read (${d2.reason})`);
      const d3 = decidePayoutWrite({ source: "webhook", storedStatus: "in_transit", stored: legacy, incomingStatus: "pending", incomingEventCreated: t + PAYOUT_API_READ_CLOCK_SKEW_SEC + 5 });
      check("1.5", d3.apply, "a webhook clearly newer than the live read keeps the existing ordering rules");
      const d4 = decidePayoutWrite({ source: "api", storedStatus: "paid", stored: hook, incomingStatus: "in_transit", incomingEventCreated: t });
      check("1.6", !d4.apply, `live read never moves paid back to in transit (${d4.reason})`);
      const d5 = decidePayoutWrite({ source: "api", storedStatus: "pending", stored: hook, incomingStatus: "in_transit", incomingEventCreated: t });
      check("1.7", d5.apply, "live read may advance pending → in transit");
      const d6 = decidePayoutWrite({ source: "api", storedStatus: "paid", stored: hook, incomingStatus: "failed", incomingEventCreated: t });
      check("1.8", !d6.apply && d6.reason === "terminal_conflict", "live read paid → failed is not an overwrite (handled as a bank return)");
      const d7 = decidePayoutWrite({ source: "webhook", storedStatus: "paid", stored: hook, incomingStatus: "in_transit", incomingEventCreated: t - 100 });
      check("1.9", !d7.apply && d7.reason === "stale_event", "older webhook than the last genuine webhook stays stale");
    }

    // ---------------------------------------------------------------- lifecycle via webhook
    console.log("\n[2] payout lifecycle through the webhook handler (employee)");
    const base = nowSec() - 7200;
    const poPaid = `po_r11_paid_${S}`;
    {
      const r1 = await handleConnectPayoutEvent(event("payout.created", f.empAcct, payout(poPaid, "pending", { created: base }), base + 1));
      let row = await empRow(poPaid);
      check("2.1", r1.matched && row?.status === "pending" && row.lastStripeEventType === "payout.created" && row.lastApiSyncAt === null, "payout.created → pending row with webhook provenance");
      await handleConnectPayoutEvent(event("payout.updated", f.empAcct, payout(poPaid, "in_transit", { created: base }), base + 60));
      row = await empRow(poPaid);
      check("2.2", row?.status === "in_transit" && row.lastStripeEventType === "payout.updated", "payout.updated → in transit");
      const paidEvt = event("payout.paid", f.empAcct, payout(poPaid, "paid", { created: base }), base + 600);
      await handleConnectPayoutEvent(paidEvt);
      row = await empRow(poPaid);
      check("2.3", row?.status === "paid" && row.paidAt !== null && row.lastStripeEventId === paidEvt.id, "payout.paid → paid, paid time recorded");

      // Duplicate delivery of the same event: no change, no second row.
      const before = JSON.stringify(await empRow(poPaid));
      await handleConnectPayoutEvent(paidEvt);
      const after = await empRow(poPaid);
      const count = await prisma.employeeStripePayout.count({ where: { stripePayoutId: poPaid } });
      check("2.4", count === 1 && after?.status === "paid" && after.lastStripeEventId === paidEvt.id && JSON.parse(before).lastStripeEventCreated === after.lastStripeEventCreated, "duplicate payout.paid leaves one unchanged row");

      // Event claim table: a second delivery of a processed event is a duplicate.
      const claimId = `evt_r11_${S}_claim`;
      const c1 = await acquireStripeWebhookProcessingClaim(claimId, "payout.paid");
      if (c1.action !== "duplicate") {
        await finalizeStripeWebhookClaimProcessed({ stripeEventId: claimId, claimToken: c1.claimToken, eventType: "payout.paid" });
      }
      const c2 = await acquireStripeWebhookProcessingClaim(claimId, "payout.paid");
      check("2.5", c1.action !== "duplicate" && c2.action === "duplicate", "webhook claim: re-delivered event id is skipped as a duplicate");

      // Out of order: an older payout.updated (in transit) arrives after paid.
      const late = await handleConnectPayoutEvent(event("payout.updated", f.empAcct, payout(poPaid, "in_transit", { created: base }), base + 120));
      row = await empRow(poPaid);
      check("2.6", late.skippedStale === true && row?.status === "paid", `late older event ignored (${late.reason})`);

      // payout.failed on a second payout.
      const poFail = `po_r11_fail_${S}`;
      await handleConnectPayoutEvent(event("payout.created", f.empAcct, payout(poFail, "pending", { created: base + 10 }), base + 11));
      const fr = await handleConnectPayoutEvent(
        event("payout.failed", f.empAcct, payout(poFail, "failed", { created: base + 10, failure_code: "account_closed", failure_message: "The bank account has been closed." }), base + 900),
      );
      const frow = await empRow(poFail);
      check("2.7", fr.matched && frow?.status === "failed" && frow.failureCode === "account_closed" && frow.failedAt !== null, "payout.failed → failed with failure code");
      // Out of order: payout.failed first, then a late payout.created.
      const poFail2 = `po_r11_fail2_${S}`;
      await handleConnectPayoutEvent(event("payout.failed", f.empAcct, payout(poFail2, "failed", { created: base + 20, failure_code: "no_account" }), base + 950));
      await handleConnectPayoutEvent(event("payout.created", f.empAcct, payout(poFail2, "pending", { created: base + 20 }), base + 21));
      check("2.8", (await empRow(poFail2))?.status === "failed", "late payout.created never reopens a failed payout");

      // payout.canceled.
      const poCancel = `po_r11_cancel_${S}`;
      await handleConnectPayoutEvent(event("payout.created", f.empAcct, payout(poCancel, "pending", { created: base + 30 }), base + 31));
      await handleConnectPayoutEvent(event("payout.canceled", f.empAcct, payout(poCancel, "canceled", { created: base + 30 }), base + 400));
      const crow = await empRow(poCancel);
      check("2.9", crow?.status === "canceled" && crow.canceledAt !== null, "payout.canceled → canceled");
    }

    // ---------------------------------------------------------------- API sync then delayed webhook
    console.log("\n[3] API sync followed by a delayed webhook; provenance");
    {
      const poA = `po_r11_api_${S}`;
      const created = nowSec() - 3000;
      await persistEmployeePayoutFromStripeObject({ employeeId: f.employeeId, stripeAccountId: f.empAcct, payout: payout(poA, "in_transit", { created }) });
      let row = await empRow(poA);
      check("3.1", row?.status === "in_transit" && row.lastStripeEventCreated === 0 && row.lastStripeEventType === "payout.api_sync" && row.lastStripeEventId === null && row.lastApiSyncAt !== null, "API sync row records a live-read time, not a webhook time");
      const delayedPaid = event("payout.paid", f.empAcct, payout(poA, "paid", { created }), nowSec() - 120);
      const r = await handleConnectPayoutEvent(delayedPaid);
      row = await empRow(poA);
      check("3.2", r.matched && !r.skippedStale && row?.status === "paid" && row.lastStripeEventType === "payout.paid" && row.lastStripeEventId === delayedPaid.id, "delayed webhook created before the sync is applied (no false stale)");
      check("3.3", row?.lastApiSyncAt !== null, "live-read time kept after the webhook");

      // Later API sync with the same status: webhook provenance untouched, live-read time refreshed.
      const syncBefore = row!.lastApiSyncAt!.getTime();
      await sleep(20);
      await persistEmployeePayoutFromStripeObject({ employeeId: f.employeeId, stripeAccountId: f.empAcct, payout: payout(poA, "paid", { created }) });
      row = await empRow(poA);
      check("3.4", row?.lastStripeEventType === "payout.paid" && row.lastStripeEventId === delayedPaid.id && row.lastStripeEventCreated === delayedPaid.created && row.lastApiSyncAt!.getTime() > syncBefore, "API sync keeps the genuine webhook event and stamps last_api_sync_at");

      // A row written by an API sync before R11 (server time in last_stripe_event_created).
      const poLegacy = `po_r11_legacy_${S}`;
      const legacyCreated = nowSec() - 5000;
      await handleConnectPayoutEvent(event("payout.created", f.empAcct, payout(poLegacy, "pending", { created: legacyCreated }), legacyCreated + 1));
      await prisma.employeeStripePayout.update({
        where: { stripePayoutId: poLegacy },
        data: { status: StripeConnectPayoutStatus.in_transit, lastStripeEventType: "payout.api_sync", lastStripeEventCreated: nowSec(), lastApiSyncAt: null },
      });
      const legacyPaid = event("payout.paid", f.empAcct, payout(poLegacy, "paid", { created: legacyCreated }), nowSec() - 60);
      const lr = await handleConnectPayoutEvent(legacyPaid);
      row = await empRow(poLegacy);
      check("3.5", !lr.skippedStale && row?.status === "paid" && row.lastStripeEventId === legacyPaid.id && row.lastApiSyncAt !== null, "pre-R11 API-sync row: older webhook now applies; the old sync time moves to last_api_sync_at");

      // Delayed older webhook that would move the status back behind a live read.
      const poBack = `po_r11_back_${S}`;
      const bc = nowSec() - 4000;
      await persistEmployeePayoutFromStripeObject({ employeeId: f.employeeId, stripeAccountId: f.empAcct, payout: payout(poBack, "in_transit", { created: bc }) });
      const back = await handleConnectPayoutEvent(event("payout.created", f.empAcct, payout(poBack, "pending", { created: bc }), bc + 1));
      check("3.6", back.skippedStale === true && (await empRow(poBack))?.status === "in_transit", `delayed payout.created cannot reset an in-transit live read to pending (${back.reason})`);

      // Paid then live read says failed: a bank return, row keeps paid history.
      const ret = await persistEmployeePayoutFromStripeObject({ employeeId: f.employeeId, stripeAccountId: f.empAcct, payout: payout(poA, "failed", { created, failure_code: "could_not_process" }) });
      row = await empRow(poA);
      check("3.7", ret.returnRecorded === true && row?.status === "paid" && row.lastStripeEventType === "payout.paid", "live read paid → failed records a return without overwriting webhook provenance");
    }

    // ---------------------------------------------------------------- employee mirror read
    console.log("\n[4] employee payout history from the mirror");
    {
      let liveCalls = 0;
      let liveDelayMs = 0;
      let liveDone = 0;
      let liveFail = false;
      let livePayouts: Stripe.Payout[] = [];
      __setEmployeeStripePayoutListFnForTests(async (acct) => {
        liveCalls += 1;
        if (liveDelayMs) await sleep(liveDelayMs);
        liveDone += 1;
        if (liveFail) throw new Error("stripe unavailable (test)");
        if (acct !== f.empAcct && acct !== f.colleagueAcct) throw new Error("unexpected account");
        return { object: "list", data: livePayouts, has_more: false, url: "/v1/payouts" } as unknown as Stripe.ApiList<Stripe.Payout>;
      });
      __clearEmployeePayoutMirrorResyncThrottleForTests();

      // Colleague and business payouts exist and must never show up.
      await handleConnectPayoutEvent(event("payout.paid", f.colleagueAcct, payout(`po_r11_col_${S}`, "paid", { amount: 99_999 }), nowSec() - 30));
      await handleConnectPayoutEvent(event("payout.paid", f.bizAcct, payout(`po_r11_biz_${S}`, "paid", { amount: 55_555 }), nowSec() - 30));
      // A row on an old account of the same employee is not shown for the current account.
      await prisma.employeeStripePayout.create({
        data: {
          employeeId: f.employeeId,
          businessId: f.businessId,
          stripeAccountId: `acct_r11_old_${S}`,
          stripePayoutId: `po_r11_oldacct_${S}`,
          amountCents: 77_777,
          currency: "eur",
          status: StripeConnectPayoutStatus.paid,
          stripeCreatedAt: new Date(),
          lastStripeEventCreated: nowSec(),
          lastStripeEventType: "payout.paid",
        },
      });

      liveDelayMs = 1500;
      const doneBefore = liveDone;
      const t0 = Date.now();
      const res = await listEmployeeStripeBankPayoutsForUser(f.employeeUserId, { take: 50 });
      const elapsed = Date.now() - t0;
      const ids = res.items.map((i) => i.stripePayoutId);
      check("4.1", res.source === "mirror" && res.stripeReadable && liveDone === doneBefore, `served from the mirror before the live Stripe call finished (${elapsed} ms, live fake ${liveDelayMs} ms)`);
      check("4.2", !ids.includes(`po_r11_col_${S}`) && !ids.includes(`po_r11_biz_${S}`) && !ids.includes(`po_r11_oldacct_${S}`) && !res.items.some((i) => i.amountCents >= 55_555), "no colleague, business or old-account payouts");
      const byId = new Map(res.items.map((i) => [i.stripePayoutId, i]));
      check("4.3", byId.get(`po_r11_fail_${S}`)?.status === "failed" && byId.get(`po_r11_fail_${S}`)?.failureCode === "account_closed", "failed payout shown as failed with its code");
      check("4.4", byId.get(`po_r11_cancel_${S}`)?.status === "canceled" && byId.get(`po_r11_back_${S}`)?.status === "in_transit", "canceled and in-transit shown as such (never as paid)");
      check("4.5", byId.get(`po_r11_api_${S}`)?.status === "failed", "a returned payout is shown as failed, as Stripe reports it");
      await __waitForEmployeePayoutBackgroundResyncsForTests();
      check("4.6", liveCalls === 1, `one background live re-sync ran after the response (${liveCalls})`);
      await listEmployeeStripeBankPayoutsForUser(f.employeeUserId, { take: 50 });
      await __waitForEmployeePayoutBackgroundResyncsForTests();
      check("4.7", liveCalls === 1, "background re-sync is throttled per employee");

      // Webhook health: a recent failed payout webhook → live read.
      liveDelayMs = 0;
      livePayouts = [payout(`po_r11_live_${S}`, "in_transit", { destination: { id: "ba_x", object: "bank_account", last4: "4321" } as unknown as Stripe.BankAccount })];
      await prisma.stripeWebhookEvent.create({
        data: { id: `evt_r11_${S}_health`, eventType: "payout.updated", processingResult: StripeWebhookEventProcessingResult.failed, processedAt: new Date() },
      });
      const h = await listEmployeeStripeBankPayoutsForUser(f.employeeUserId, { take: 50 });
      check("4.8", h.source === "stripe" && h.fallbackReason === "webhook_health" && h.items.length === 1 && h.items[0]!.destinationLast4 === "4321", "recent failed payout webhook → live Stripe list");
      await __waitForEmployeePayoutBackgroundResyncsForTests();
      const liveRow = await empRow(`po_r11_live_${S}`);
      check("4.9", liveRow?.destinationLast4 === "4321" && liveRow.lastStripeEventType === "payout.api_sync" && liveRow.lastStripeEventCreated === 0, "live rows are written to the mirror with last four and live-read provenance");
      await prisma.stripeWebhookEvent.delete({ where: { id: `evt_r11_${S}_health` } });

      // Stripe down while the mirror is suspect: mirror served rather than an error.
      liveFail = true;
      await prisma.stripeWebhookEvent.create({
        data: { id: `evt_r11_${S}_health2`, eventType: "payout.paid", processingResult: StripeWebhookEventProcessingResult.failed, processedAt: new Date() },
      });
      const down = await listEmployeeStripeBankPayoutsForUser(f.employeeUserId, { take: 50 });
      check("4.10", down.source === "mirror" && down.fallbackReason === "live_failed_mirror_served" && down.items.length > 0, "Stripe unavailable: mirror rows served, flagged");
      await prisma.stripeWebhookEvent.delete({ where: { id: `evt_r11_${S}_health2` } });
      liveFail = false;

      // Overdue in flight: a payout still in transit long past its arrival date → live read.
      const poOver = `po_r11_overdue_${S}`;
      const oc = nowSec() - 5 * 86_400;
      await handleConnectPayoutEvent(event("payout.updated", f.empAcct, payout(poOver, "in_transit", { created: oc, arrival_date: oc + 86_400 }), oc + 10));
      livePayouts = [payout(poOver, "paid", { created: oc, arrival_date: oc + 86_400 })];
      const ov = await listEmployeeStripeBankPayoutsForUser(f.employeeUserId, { take: 50 });
      check("4.11", ov.source === "stripe" && ov.fallbackReason === "overdue_in_flight" && ov.items[0]?.status === "paid", "overdue in-transit payout → live list (shows Stripe's paid)");
      await __waitForEmployeePayoutBackgroundResyncsForTests();
      check("4.12", (await empRow(poOver))?.status === "paid", "live read repaired the mirror row");

      // Empty mirror (colleague has only one row → use a fresh account by clearing it).
      await prisma.employeeStripePayout.deleteMany({ where: { employeeId: f.colleagueId } });
      livePayouts = [payout(`po_r11_colfirst_${S}`, "pending")];
      const empty = await listEmployeeStripeBankPayoutsForUser(f.colleagueUserId, { take: 20 });
      check("4.13", empty.source === "stripe" && empty.fallbackReason === "mirror_empty" && empty.items.length === 1, "empty mirror → live list (first view)");
      await __waitForEmployeePayoutBackgroundResyncsForTests();
      check("4.14", (await prisma.employeeStripePayout.count({ where: { employeeId: f.colleagueId } })) === 1, "first live view fills the mirror for that employee only");

      // Stripe down and mirror empty → error as before.
      await prisma.employeeStripePayout.deleteMany({ where: { employeeId: f.colleagueId } });
      liveFail = true;
      let threw = false;
      try {
        await listEmployeeStripeBankPayoutsForUser(f.colleagueUserId, { take: 20 });
      } catch {
        threw = true;
      }
      check("4.15", threw, "empty mirror and Stripe unavailable → error (unchanged)");
      liveFail = false;
      __setEmployeeStripePayoutListFnForTests(null);
    }

    // ---------------------------------------------------------------- business mirror read
    console.log("\n[5] business payout history from the mirror");
    {
      let calls = 0;
      let delay = 0;
      let bizDone = 0;
      let pages: Stripe.Payout[] = [];
      __setListConnectPayoutsFnForTests(async (acct) => {
        calls += 1;
        if (delay) await sleep(delay);
        bizDone += 1;
        if (acct !== f.bizAcct && acct !== f.otherBizAcct) throw new Error("unexpected account");
        return { data: acct === f.bizAcct ? pages : [], hasMore: false };
      });
      __clearConnectPayoutSyncThrottleForTests();

      // Business lifecycle via webhook, including payout.failed.
      const bpo = `po_r11_bizfail_${S}`;
      const bc = nowSec() - 3000;
      await handleConnectPayoutEvent(event("payout.created", f.bizAcct, payout(bpo, "pending", { created: bc }), bc + 1));
      await handleConnectPayoutEvent(event("payout.failed", f.bizAcct, payout(bpo, "failed", { created: bc, failure_code: "account_closed" }), bc + 500));
      check("5.1", (await bizRow(bpo))?.status === "failed" && (await bizRow(bpo))?.failureCode === "account_closed", "business payout.failed → failed");
      check("5.2", (await prisma.employeeStripePayout.count({ where: { stripePayoutId: { in: [bpo, `po_r11_biz_${S}`] } } })) === 0, "business payouts never enter the employee mirror");
      check("5.3", (await prisma.stripeConnectPayout.count({ where: { stripePayoutId: { startsWith: `po_r11_paid_${S}` } } })) === 0, "employee payouts never enter the business mirror");

      delay = 1500;
      const bizDoneBefore = bizDone;
      const t0 = Date.now();
      const list = await listPayoutsForBusiness(f.businessId, {});
      const elapsed = Date.now() - t0;
      check("5.4", bizDone === bizDoneBefore && list.items.some((i) => i.stripePayoutId === bpo), `business list served from the mirror before the live Stripe call finished (${elapsed} ms)`);
      await __waitForBusinessPayoutBackgroundSyncsForTests();
      check("5.5", calls === 1, "background live sync ran once after the response");
      const sum = await summarizePayoutsForBusiness(f.businessId);
      check("5.6", sum.failedCount >= 1 && sum.completedCount >= 1, "summary from the mirror (failed and paid counted separately)");

      // API sync then delayed business webhook.
      const bpo2 = `po_r11_bizapi_${S}`;
      const c2 = nowSec() - 2000;
      pages = [payout(bpo2, "in_transit", { created: c2 })];
      __clearConnectPayoutSyncThrottleForTests();
      await prisma.stripeConnectPayout.deleteMany({ where: { businessId: f.otherBusinessId } });
      const { syncConnectPayoutsFromStripeForBusiness } = await import("../src/services/stripeConnectPayout.service.js");
      delay = 0;
      await syncConnectPayoutsFromStripeForBusiness(f.businessId, { force: true });
      let br = await bizRow(bpo2);
      check("5.7", br?.lastStripeEventCreated === 0 && br.lastApiSyncAt !== null && br.lastStripeEventType === "payout.api_sync", "business API sync row has live-read provenance only");
      const bp = event("payout.paid", f.bizAcct, payout(bpo2, "paid", { created: c2 }), nowSec() - 90);
      await handleConnectPayoutEvent(bp);
      br = await bizRow(bpo2);
      check("5.8", br?.status === "paid" && br.lastStripeEventId === bp.id, "delayed business webhook applies after an API sync");
      pages = [payout(bpo2, "paid", { created: c2 })];
      __clearConnectPayoutSyncThrottleForTests();
      await syncConnectPayoutsFromStripeForBusiness(f.businessId, { force: true });
      br = await bizRow(bpo2);
      check("5.9", br?.lastStripeEventId === bp.id && br.lastStripeEventType === "payout.paid", "business API sync keeps webhook provenance");

      // Isolation between businesses.
      const other = await listPayoutsForBusiness(f.otherBusinessId, {});
      check("5.10", other.total === 0 && other.items.length === 0, "another business sees none of these payouts");

      // Empty mirror: inline sync (unchanged first-view behaviour).
      __clearConnectPayoutSyncThrottleForTests();
      calls = 0;
      await listPayoutsForBusiness(f.otherBusinessId, {});
      check("5.11", calls === 1, "empty business mirror syncs before answering");
      __setListConnectPayoutsFnForTests(null);
    }
  } finally {
    __setEmployeeStripePayoutListFnForTests(null);
    __setListConnectPayoutsFnForTests(null);
    __setListPayoutBalanceTransactionsFnForTests(null);
    __setListPayoutBalanceTransactionPageFnForTests(null);
    __setRetrievePayoutForReconFnForTests(null);
    await __waitForEmployeePayoutBackgroundResyncsForTests();
    await __waitForBusinessPayoutBackgroundSyncsForTests();
    await sleep(300); // let fire-and-forget notifications settle before cleanup
    await destroyFixture(f);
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
