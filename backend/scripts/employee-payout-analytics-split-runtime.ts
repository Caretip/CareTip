/**
 * Phase 2 (performance audit R1, R2, R4): balances without waiting for release dates; database-first
 * analytics with Stripe sections apart; lightweight transfer-status reads. Uses a disposable venue with two
 * employees (separate Stripe accounts and balances) and recorded, delayable Stripe fakes.
 *
 * Run only against a disposable database:
 *   CARETIP_ISOLATED_POSTGRES_URL=… node scripts/safe-test.mjs test:employee-payout-analytics-split
 */
import "dotenv/config";
import "../src/loadEnv.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Request, Response } from "express";
import type Stripe from "stripe";
import { Role, StripeConnectStatus } from "@prisma/client";
import bcrypt from "bcrypt";
import { prisma } from "../src/prisma.js";
import * as employeeConnectController from "../src/controllers/employeeConnect.controller.js";
import {
  createEmployeeInstantPayoutForUser,
  getEmployeeInstantPayoutEligibilityForUser,
  getEmployeePendingReleasesForUser,
} from "../src/services/employeeInstantPayout.service.js";
import {
  __resetInstantPayoutStripeFnsForTests,
  __setInstantPayoutStripeFnsForTests,
} from "../src/services/stripeConnectInstantPayout.service.js";
import { __setEmployeeStripeTransferListFnForTests } from "../src/services/employeePayoutReconciliation.service.js";
import { __setEmployeeStripePayoutListFnForTests } from "../src/services/employeeStripeBankPayouts.service.js";
import {
  __setEmployeeAnalyticsTransferListFnForTests,
  loadEmployeeAnalyticsCoreForUser,
  loadEmployeeAnalyticsForUser,
  loadEmployeeAnalyticsStripeForUser,
  loadEmployeeTransferStatusForUser,
} from "../src/services/employeeAnalytics.service.js";
import { INSTANT_PAYOUT_TERMS_CONTEXT_EMPLOYEE, getInstantPayoutTermsRequirement } from "../src/lib/instantPayoutTerms.js";
import { StripeConnectError } from "../src/services/stripeConnect.service.js";

let passed = 0;
let failed = 0;
function pass(id: string, detail: string) {
  passed += 1;
  console.log(`  ✓ ${id}: ${detail}`);
}
function fail(id: string, detail: string) {
  failed += 1;
  console.log(`  ✗ ${id}: ${detail}`);
}
function check(id: string, ok: boolean, detail: string) {
  if (ok) pass(id, detail);
  else fail(id, detail);
}
/** Paths where two JSON values differ (for readable failure output). */
function diffPaths(a: unknown, b: unknown, path = "$", out: string[] = []): string[] {
  if (out.length > 8) return out;
  if (JSON.stringify(a) === JSON.stringify(b)) return out;
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
    for (const k of keys) diffPaths((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`, out);
    return out;
  }
  out.push(`${path}: ${JSON.stringify(a)?.slice(0, 60)} vs ${JSON.stringify(b)?.slice(0, 60)}`);
  return out;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DAY = 86_400;

type Venue = {
  managerId: string;
  employeeUserId: string;
  otherUserId: string;
  businessId: string;
  employeeId: string;
  otherEmployeeId: string;
  acct: string;
  otherAcct: string;
};

async function createVenue(): Promise<Venue> {
  const s = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const passwordHash = await bcrypt.hash("SplitTest!23", 4);
  const manager = await prisma.user.create({
    data: { email: `mgr_split_${s}@example.com`, passwordHash, role: Role.MANAGER, emailVerified: true },
  });
  const empUser = await prisma.user.create({
    data: { email: `emp_split_${s}@example.com`, passwordHash, role: Role.EMPLOYEE, emailVerified: true, isActive: true },
  });
  const otherUser = await prisma.user.create({
    data: { email: `emp2_split_${s}@example.com`, passwordHash, role: Role.EMPLOYEE, emailVerified: true, isActive: true },
  });
  const biz = await prisma.business.create({ data: { name: `Split ${s}`, slug: `split-${s}`, userId: manager.id } });
  const emp = await prisma.employee.create({
    data: { name: `Staff ${s}`, jobTitle: "Server", businessId: biz.id, userId: empUser.id, isActive: true, activationStatus: "active" },
  });
  const other = await prisma.employee.create({
    data: { name: `Other ${s}`, jobTitle: "Server", businessId: biz.id, userId: otherUser.id, isActive: true, activationStatus: "active" },
  });
  const acct = `acct_split_a_${s}`;
  const otherAcct = `acct_split_b_${s}`;
  for (const [employeeId, stripeAccountId] of [
    [emp.id, acct],
    [other.id, otherAcct],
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
  // Tips: 6 for the employee (€5 each, this week), 2 for the colleague (€50 each).
  for (let i = 0; i < 6; i++) {
    await prisma.transaction.create({
      data: { amount: 5, status: "success", employeeId: emp.id, businessId: biz.id, stripePaymentIntentId: `pi_split_a_${s}_${i}` },
    });
  }
  for (let i = 0; i < 2; i++) {
    await prisma.transaction.create({
      data: { amount: 50, status: "success", employeeId: other.id, businessId: biz.id, stripePaymentIntentId: `pi_split_b_${s}_${i}` },
    });
  }
  return {
    managerId: manager.id,
    employeeUserId: empUser.id,
    otherUserId: otherUser.id,
    businessId: biz.id,
    employeeId: emp.id,
    otherEmployeeId: other.id,
    acct,
    otherAcct,
  };
}

async function destroyVenue(v: Venue): Promise<void> {
  const ids = [v.employeeId, v.otherEmployeeId];
  await prisma.employeeStripePayout.deleteMany({ where: { employeeId: { in: ids } } });
  await prisma.employeeInstantPayoutRequest.deleteMany({ where: { employeeId: { in: ids } } });
  await prisma.employeeTipPayable.deleteMany({ where: { employeeId: { in: ids } } });
  await prisma.transaction.deleteMany({ where: { businessId: v.businessId } });
  await prisma.employeeStripeAccount.deleteMany({ where: { employeeId: { in: ids } } });
  await prisma.employee.deleteMany({ where: { businessId: v.businessId } });
  await prisma.business.deleteMany({ where: { id: v.businessId } });
  await prisma.user.deleteMany({ where: { id: { in: [v.managerId, v.employeeUserId, v.otherUserId] } } });
}

/* ———————— Recorded, delayable Stripe fakes ———————— */
type Call = { fn: string; acct: string };
const calls: Call[] = [];
const delays = { account: 0, balance: 0, externals: 0, scan: 0, reconcileTransfers: 0, analyticsTransfers: 0, payouts: 0 };
/** Per account: available, pending, Instant gross/net (cents). */
const balances = new Map<string, { available: number; pending: number; instantGross: number; instantNet: number }>();
/** Per account: pending balance transactions → release dates. */
const pendingTxns = new Map<string, Array<{ net: number; availableOn: number }>>();

function installFakes() {
  __setInstantPayoutStripeFnsForTests({
    retrieveAccount: async (acct: string) => {
      calls.push({ fn: "accounts.retrieve", acct });
      await sleep(delays.account);
      return { country: "DE", payouts_enabled: true, charges_enabled: true };
    },
    retrieveBalance: async (acct: string) => {
      calls.push({ fn: "balance.retrieve", acct });
      await sleep(delays.balance);
      const b = balances.get(acct)!;
      return {
        object: "balance",
        available: [{ amount: b.available, currency: "eur" }],
        pending: [{ amount: b.pending, currency: "eur" }],
        instant_available: [
          { amount: b.instantGross, currency: "eur", net_available: [{ amount: b.instantNet, destination: `ba_${acct}`, source_types: { card: b.instantNet } }] },
        ],
      } as unknown as Stripe.Balance;
    },
    listExternalAccounts: async (acct: string) => {
      calls.push({ fn: "externalAccounts.list", acct });
      await sleep(delays.externals);
      return {
        object: "list",
        data: [{ id: `ba_${acct}`, object: "bank_account", last4: acct.endsWith("a") ? "1111" : "2222", available_payout_methods: ["standard", "instant"] }],
        has_more: false,
      } as unknown as Stripe.ApiList<Stripe.BankAccount | Stripe.Card>;
    },
    scanBalanceTransactions: async (acct: string) => {
      calls.push({ fn: "balanceTransactions.scan", acct });
      await sleep(delays.scan);
      const txns = (pendingTxns.get(acct) ?? []).map((t) => ({ status: "pending" as const, currency: "eur", net: t.net, available_on: t.availableOn }));
      return { txns, truncated: false };
    },
  } as Parameters<typeof __setInstantPayoutStripeFnsForTests>[0]);
  __setEmployeeStripeTransferListFnForTests(async (params) => {
    calls.push({ fn: "transfers.list(reconciliation)", acct: String(params.destination) });
    await sleep(delays.reconcileTransfers);
    return { object: "list", data: [], has_more: false, url: "/v1/transfers" } as unknown as Stripe.ApiList<Stripe.Transfer>;
  });
  __setEmployeeAnalyticsTransferListFnForTests(async (params) => {
    calls.push({ fn: "transfers.list(analytics)", acct: params.destination });
    await sleep(delays.analyticsTransfers);
    return { data: [] };
  });
  __setEmployeeStripePayoutListFnForTests(async (acct) => {
    calls.push({ fn: "payouts.list", acct });
    await sleep(delays.payouts);
    return { object: "list", data: [], has_more: false, url: "/v1/payouts" } as unknown as Stripe.ApiList<Stripe.Payout>;
  });
}
function resetFakes() {
  __resetInstantPayoutStripeFnsForTests();
  __setEmployeeStripeTransferListFnForTests(null);
  __setEmployeeAnalyticsTransferListFnForTests(null);
  __setEmployeeStripePayoutListFnForTests(null);
}
function setDelays(ms: Partial<typeof delays>) {
  for (const k of Object.keys(delays) as Array<keyof typeof delays>) delays[k] = 0;
  Object.assign(delays, ms);
}
async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number; calls: Call[] }> {
  const from = calls.length;
  const t0 = performance.now();
  const value = await fn();
  return { value, ms: performance.now() - t0, calls: calls.slice(from) };
}
const withoutReleaseFields = <T extends Record<string, unknown>>(o: T) => {
  const { pendingReleases: _a, pendingReleasesComplete: _b, pendingReleasesDeferred: _c, ...rest } = o as Record<string, unknown>;
  return rest;
};

function mockReq(userId: string, query: Record<string, unknown> = {}): Request {
  return { user: { userId, id: userId }, query, body: {}, headers: {}, get: () => undefined } as unknown as Request;
}
function mockRes(): Response & { statusCode: number; body: unknown } {
  const res = {
    statusCode: 200,
    body: null as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res as unknown as Response & { statusCode: number; body: unknown };
}
async function call(handler: (req: Request, res: Response) => Promise<unknown>, userId: string, query: Record<string, unknown> = {}) {
  const res = mockRes();
  await handler(mockReq(userId, query), res);
  return res;
}

async function main() {
  console.log("employee payouts + analytics split (Phase 2: R1, R2, R4)");
  const v = await createVenue();
  const now = Math.floor(Date.now() / 1000);
  balances.set(v.acct, { available: 12_345, pending: 6_789, instantGross: 5_128, instantNet: 5_000 });
  balances.set(v.otherAcct, { available: 111, pending: 222, instantGross: 0, instantNet: 0 });
  pendingTxns.set(v.acct, [
    { net: 4_000, availableOn: now + 2 * DAY },
    { net: 2_789, availableOn: now + 5 * DAY },
  ]);
  pendingTxns.set(v.otherAcct, [{ net: 222, availableOn: now + 3 * DAY }]);
  installFakes();
  try {
    /* ———————— R1: balances without waiting for release dates ———————— */
    setDelays({ scan: 2_500, balance: 40, account: 30, externals: 30 });
    const deferred = await timed(() => getEmployeeInstantPayoutEligibilityForUser(v.employeeUserId, { deferPendingReleases: true }));
    check("r1-fast-while-scan-delayed", deferred.ms < 800, `balances in ${deferred.ms.toFixed(0)} ms with the release scan delayed 2.5 s`);
    check("r1-no-scan-when-deferred", !deferred.calls.some((c) => c.fn === "balanceTransactions.scan"), deferred.calls.map((c) => c.fn).join(", "));
    check(
      "r1-live-balances",
      deferred.value.balancesRetrieved === true && deferred.value.availableCents === 12_345 && deferred.value.pendingCents === 6_789,
      `available ${deferred.value.availableCents}, pending ${deferred.value.pendingCents} (fake Stripe: 12345 / 6789)`,
    );
    check(
      "r1-deferred-flag",
      deferred.value.pendingReleasesDeferred === true && deferred.value.pendingReleases === null && deferred.value.pendingReleasesComplete === false,
      JSON.stringify({ d: deferred.value.pendingReleasesDeferred, r: deferred.value.pendingReleases, c: deferred.value.pendingReleasesComplete }),
    );

    const full = await timed(() => getEmployeeInstantPayoutEligibilityForUser(v.employeeUserId));
    check("r1-default-unchanged-waits-for-scan", full.ms >= 2_400, `default response still includes the scan (${full.ms.toFixed(0)} ms)`);
    check(
      "r1-default-unchanged-shape",
      !("pendingReleasesDeferred" in full.value) && full.value.pendingReleasesComplete === true && (full.value.pendingReleases ?? []).length === 2,
      JSON.stringify(full.value.pendingReleases),
    );
    check(
      "r1-same-financial-figures",
      JSON.stringify(withoutReleaseFields(full.value)) === JSON.stringify(withoutReleaseFields(deferred.value)),
      "every balance, Instant and fee field identical between deferred and default responses",
    );

    setDelays({ scan: 300 });
    const releases = await timed(() => getEmployeePendingReleasesForUser(v.employeeUserId));
    const releaseSum = (releases.value.pendingReleases ?? []).reduce((a, r) => a + r.amountCents, 0);
    check(
      "r1-release-dates-separately",
      releases.value.balancesRetrieved && releases.value.pendingCents === 6_789 && releaseSum === 6_789 && releases.value.pendingReleasesComplete,
      `${(releases.value.pendingReleases ?? []).length} release days summing to ${releaseSum} of pending ${releases.value.pendingCents}`,
    );
    check(
      "r1-release-dates-match-default",
      JSON.stringify(releases.value.pendingReleases) === JSON.stringify(full.value.pendingReleases),
      "same release days and amounts as the default response",
    );

    setDelays({});
    balances.set(v.acct, { ...balances.get(v.acct)!, pending: 0 });
    const nothingPending = await getEmployeeInstantPayoutEligibilityForUser(v.employeeUserId, { deferPendingReleases: true });
    check(
      "r1-nothing-pending-complete",
      !nothingPending.pendingReleasesDeferred && nothingPending.pendingReleasesComplete === true && (nothingPending.pendingReleases ?? []).length === 0,
      "with no pending funds the (empty) release list is complete; no follow-up read needed",
    );
    balances.set(v.acct, { ...balances.get(v.acct)!, pending: 6_789 });

    // Controller: ?releases=defer is honoured; default stays unchanged.
    setDelays({ scan: 1_500 });
    const ctlDeferred = await timed(() => call(employeeConnectController.getMyEmployeeInstantPayout, v.employeeUserId, { releases: "defer" }));
    const ctlBody = ctlDeferred.value.body as Record<string, unknown>;
    check("r1-controller-defer", ctlDeferred.value.statusCode === 200 && ctlBody.pendingReleasesDeferred === true && ctlDeferred.ms < 800, `${ctlDeferred.value.statusCode} in ${ctlDeferred.ms.toFixed(0)} ms`);
    const ctlReleases = await call(employeeConnectController.getMyEmployeePendingReleases, v.employeeUserId);
    check("r1-controller-pending-releases", ctlReleases.statusCode === 200 && (ctlReleases.body as { pendingCents: number }).pendingCents === 6_789, String(ctlReleases.statusCode));
    setDelays({});

    /* ———————— Instant Payout: always verified live on submission ———————— */
    const termsVersion = (await getInstantPayoutTermsRequirement(INSTANT_PAYOUT_TERMS_CONTEXT_EMPLOYEE, "en")).version;
    const shown = await getEmployeeInstantPayoutEligibilityForUser(v.employeeUserId, { deferPendingReleases: true });
    check("payout-shown-eligible", shown.eligible === true && shown.instantAvailableNetCents === 5_000, `${shown.reason}, net ${shown.instantAvailableNetCents}`);
    // The balance drops after the page loaded: the submission must re-read Stripe and refuse.
    balances.set(v.acct, { ...balances.get(v.acct)!, instantGross: 0, instantNet: 0 });
    let createAttempts = 0;
    __setInstantPayoutStripeFnsForTests({
      createInstantPayout: async () => {
        createAttempts += 1;
        throw new Error("must not be called");
      },
    } as Parameters<typeof __setInstantPayoutStripeFnsForTests>[0]);
    const before = calls.length;
    try {
      await createEmployeeInstantPayoutForUser({ userId: v.employeeUserId, idempotencyKey: "idem_split_stale_aaaaaa1", termsVersion });
      fail("payout-live-reverify", "submission succeeded against a balance that is no longer there");
    } catch (err) {
      const reread = calls.slice(before).filter((c) => c.fn === "balance.retrieve" && c.acct === v.acct).length;
      check(
        "payout-live-reverify",
        err instanceof StripeConnectError && createAttempts === 0 && reread >= 1,
        `rejected (${err instanceof StripeConnectError ? err.code : String(err)}); live balance re-read ${reread}×; payouts.create not called`,
      );
    }
    // Restore and submit: succeeds with the live amount.
    balances.set(v.acct, { ...balances.get(v.acct)!, instantGross: 5_128, instantNet: 5_000 });
    let createdAmount = 0;
    __setInstantPayoutStripeFnsForTests({
      createInstantPayout: async (args: { amountCents: number }) => {
        createdAmount = args.amountCents;
        return { id: "po_split_ok", amount: args.amountCents, currency: "eur", status: "paid", method: "instant" } as Stripe.Payout;
      },
    } as Parameters<typeof __setInstantPayoutStripeFnsForTests>[0]);
    const created = await createEmployeeInstantPayoutForUser({ userId: v.employeeUserId, idempotencyKey: "idem_split_ok_bbbbbbbb", termsVersion });
    check("payout-live-amount", created.payout.amountCents === 5_000 && createdAmount === 5_000, `paid ${created.payout.amountCents} (live net 5000)`);
    await prisma.employeeInstantPayoutRequest.deleteMany({ where: { employeeId: v.employeeId } });

    /* ———————— R2: database-first analytics ———————— */
    setDelays({ account: 2_000, balance: 2_000, externals: 2_000, scan: 2_000, reconcileTransfers: 2_000, analyticsTransfers: 2_000, payouts: 2_000 });
    const core = await timed(() => loadEmployeeAnalyticsCoreForUser(v.employeeUserId, { period: "week" }));
    check("r2-core-fast-while-stripe-delayed", core.ms < 800, `database figures in ${core.ms.toFixed(0)} ms with every Stripe call delayed 2 s`);
    check("r2-core-no-stripe", core.calls.length === 0, `${core.calls.length} Stripe calls`);
    check(
      "r2-core-shape",
      core.value.reconciliation === null && core.value.stripe === null && core.value.stripeSections === "separate" && core.value.metrics.tipCount === 6,
      `tipCount ${core.value.metrics.tipCount}, gross €${core.value.metrics.grossTipsEur}`,
    );

    setDelays({});
    const fullBundle = await loadEmployeeAnalyticsForUser(v.employeeUserId, { period: "week" });
    const coreAgain = await loadEmployeeAnalyticsCoreForUser(v.employeeUserId, { period: "week" });
    const sectionsFull = await loadEmployeeAnalyticsStripeForUser(v.employeeUserId, { deferPendingReleases: false });
    const { stripeSections: _sep, reconciliation: _r, stripe: _s, ...coreFields } = coreAgain;
    const recomposed = { ...coreFields, ...sectionsFull };
    // Only the moments the reads ran may differ between separate calls (periodEnd = now, checkedAt = when reconciled).
    const strip = (o: unknown) => JSON.parse(JSON.stringify(o, (k, val) => (k === "periodEnd" || k === "checkedAt" ? undefined : val)));
    check(
      "r2-default-equals-parts",
      JSON.stringify(strip(fullBundle)) === JSON.stringify(strip(recomposed)),
      "default bundle = database part + Stripe sections (same fields, same values) " + diffPaths(strip(fullBundle), strip(recomposed)).join(" | "),
    );
    check(
      "r2-default-keys-unchanged",
      Object.keys(fullBundle).sort().join(",") ===
        ["businessTimezone", "chartSeries", "lifetimeMetrics", "metrics", "period", "periodBasis", "periodEnd", "periodStart", "reconciliation", "stripe", "tipRecords"].join(","),
      Object.keys(fullBundle).sort().join(","),
    );
    check(
      "r2-default-no-new-stripe-field",
      !("pendingReleasesDeferred" in fullBundle.stripe) && fullBundle.stripe.pendingReleasesComplete === true,
      "default Stripe section still carries full release dates",
    );
    check(
      "r2-stripe-sections-balances",
      sectionsFull.stripe.readable && sectionsFull.stripe.availableCents === 12_345 && sectionsFull.stripe.pendingCents === 6_789,
      `available ${sectionsFull.stripe.availableCents}, pending ${sectionsFull.stripe.pendingCents}`,
    );

    setDelays({ scan: 2_000 });
    const sectionsDeferred = await timed(() => loadEmployeeAnalyticsStripeForUser(v.employeeUserId, { deferPendingReleases: true }));
    check(
      "r2-stripe-sections-defer-releases",
      sectionsDeferred.ms < 800 && sectionsDeferred.value.stripe.pendingReleasesDeferred === true && sectionsDeferred.value.stripe.pendingCents === 6_789,
      `Stripe sections in ${sectionsDeferred.ms.toFixed(0)} ms without the scan; pending ${sectionsDeferred.value.stripe.pendingCents}`,
    );
    setDelays({});

    // Period switches touch only the database.
    const periodCalls = await timed(async () => {
      for (const period of ["today", "week", "month", "year", "all"] as const) {
        await loadEmployeeAnalyticsCoreForUser(v.employeeUserId, { period });
      }
    });
    check("r2-period-switch-no-stripe", periodCalls.calls.length === 0, `${periodCalls.calls.length} Stripe calls across 5 periods`);

    /* ———————— R4: transfer status reads only what the poll needs ———————— */
    const status = await timed(() => loadEmployeeTransferStatusForUser(v.employeeUserId));
    check("r4-transfer-status-shape", Object.keys(status.value).join(",") === "reconciliation", Object.keys(status.value).join(","));
    check(
      "r4-transfer-status-calls",
      status.calls.length >= 1 && status.calls.every((c) => c.fn === "transfers.list(reconciliation)"),
      status.calls.map((c) => c.fn).join(", ") || "none",
    );
    check(
      "r4-transfer-status-matches-full",
      JSON.stringify(strip(status.value.reconciliation)) === JSON.stringify(strip(fullBundle.reconciliation)),
      "same reconciliation as the full bundle (apart from checkedAt) " + diffPaths(strip(status.value.reconciliation), strip(fullBundle.reconciliation)).join(" | "),
    );

    /* ———————— Isolation: every affected endpoint ———————— */
    const endpoints: Array<[string, (req: Request, res: Response) => Promise<unknown>, Record<string, unknown>]> = [
      ["GET instant-payout?releases=defer", employeeConnectController.getMyEmployeeInstantPayout, { releases: "defer" }],
      ["GET instant-payout", employeeConnectController.getMyEmployeeInstantPayout, {}],
      ["GET pending-releases", employeeConnectController.getMyEmployeePendingReleases, {}],
      ["GET analytics?sections=db", employeeConnectController.getMyEmployeeAnalytics, { period: "month", sections: "db" }],
      ["GET analytics", employeeConnectController.getMyEmployeeAnalytics, { period: "month" }],
      ["GET analytics/stripe", employeeConnectController.getMyEmployeeAnalyticsStripe, { releases: "defer" }],
      ["GET analytics/transfer-status", employeeConnectController.getMyEmployeeTransferStatus, {}],
    ];
    for (const [name, handler, query] of endpoints) {
      const r = await timed(() => call(handler, v.otherUserId, query));
      const body = JSON.stringify(r.value.body);
      const touchedOwnOnly = r.calls.every((c) => c.acct === v.otherAcct);
      const leaks = body.includes(v.acct) || body.includes("12345") || body.includes("6789") || body.includes("1111");
      check(`iso-${name}`, r.value.statusCode === 200 && touchedOwnOnly && !leaks, `${r.value.statusCode}; Stripe calls only for the colleague's own account: ${touchedOwnOnly}; no figures of the other employee: ${!leaks}`);
    }
    const otherCore = await loadEmployeeAnalyticsCoreForUser(v.otherUserId, { period: "week" });
    check("iso-core-figures", otherCore.metrics.tipCount === 2 && otherCore.metrics.grossTipsEur === 100, `colleague sees ${otherCore.metrics.tipCount} tips, €${otherCore.metrics.grossTipsEur}`);

    // Steering: a client cannot point any of these endpoints at another account or employee.
    for (const [name, handler] of endpoints.map(([n, h]) => [n, h] as const)) {
      const r = await timed(() => call(handler, v.otherUserId, { stripeAccountId: v.acct, employeeId: v.employeeId }));
      check(`steer-${name}`, r.value.statusCode >= 400 && r.calls.length === 0, `${r.value.statusCode}, ${r.calls.length} Stripe calls`);
    }
    // A manager account is not an employee: refused, no Stripe calls.
    for (const [name, handler, query] of endpoints) {
      const r = await timed(() => call(handler, v.managerId, query));
      check(`manager-${name}`, r.value.statusCode >= 400 && r.calls.length === 0, `${r.value.statusCode}, ${r.calls.length} Stripe calls`);
    }
    // Every new route carries the employee-only middleware chain.
    const routes = readFileSync(join(process.cwd(), "src/routes/employeeConnect.routes.ts"), "utf8");
    for (const path of ["/employee-connect/pending-releases", "/employee-connect/analytics/stripe", "/employee-connect/analytics/transfer-status"]) {
      const re = new RegExp(`"${path.replace(/\//g, "\\/")}",\\s*\\.\\.\\.employeeConnect,`);
      check(`route-guard ${path}`, re.test(routes) && /requireRole\(Role\.EMPLOYEE\)/.test(routes), "authMiddleware + requireVerifiedEmail + requireRole(EMPLOYEE)");
    }
  } finally {
    resetFakes();
    await destroyVenue(v);
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  resetFakes();
  await prisma.$disconnect();
  process.exit(1);
});
