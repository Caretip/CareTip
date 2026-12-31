/**
 * Local before/after comparison for Phase 2 (R1, R2, R4) using the R0 request timing (Server-Timing).
 * Real controllers and services behind the timing middleware; Stripe replaced by fakes with fixed,
 * realistic latencies (LOCAL measurement, not production). Disposable database only:
 *
 *   CARETIP_ISOLATED_POSTGRES_URL=… node scripts/safe-test.mjs perf:employee-payout-analytics
 */
import "dotenv/config";
import "../src/loadEnv.js";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import type Stripe from "stripe";
import { Role, StripeConnectStatus } from "@prisma/client";
import bcrypt from "bcrypt";
import { prisma } from "../src/prisma.js";
import * as c from "../src/controllers/employeeConnect.controller.js";
import { requestTiming, timingMark } from "../src/lib/requestTiming.js";
import {
  __resetInstantPayoutStripeFnsForTests,
  __setInstantPayoutStripeFnsForTests,
} from "../src/services/stripeConnectInstantPayout.service.js";
import { __setEmployeeStripeTransferListFnForTests } from "../src/services/employeePayoutReconciliation.service.js";
import { __setEmployeeStripePayoutListFnForTests } from "../src/services/employeeStripeBankPayouts.service.js";
import { __setEmployeeAnalyticsTransferListFnForTests } from "../src/services/employeeAnalytics.service.js";

/** Fixed fake latencies (ms). One Stripe read ≈ 250 ms; the release scan reads 4 pages, reconciliation 2. */
const LAT = { call: 250, scanPages: 4, reconcilePages: 2, payouts: 300 };
const RUNS = 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let stripeCalls = 0;

async function main() {
  process.env.PERF_TIMING_LOG = "0"; // header only; keep the output readable
  const s = `${Date.now()}`;
  const passwordHash = await bcrypt.hash("PerfSplit!23", 4);
  const manager = await prisma.user.create({ data: { email: `mgr_perf_${s}@example.com`, passwordHash, role: Role.MANAGER, emailVerified: true } });
  const user = await prisma.user.create({ data: { email: `emp_perf_${s}@example.com`, passwordHash, role: Role.EMPLOYEE, emailVerified: true, isActive: true } });
  const biz = await prisma.business.create({ data: { name: `Perf ${s}`, slug: `perf-${s}`, userId: manager.id } });
  const emp = await prisma.employee.create({ data: { name: "Perf", jobTitle: "Server", businessId: biz.id, userId: user.id, isActive: true, activationStatus: "active" } });
  const acct = `acct_perf_${s}`;
  await prisma.employeeStripeAccount.create({
    data: { employeeId: emp.id, stripeAccountId: acct, stripeConnectStatus: StripeConnectStatus.ready, stripePayoutsEnabled: true, stripeDetailsSubmitted: true },
  });
  for (let i = 0; i < 300; i++) {
    await prisma.transaction.create({
      data: { amount: 2 + (i % 9), status: "success", employeeId: emp.id, businessId: biz.id, stripePaymentIntentId: `pi_perf_${s}_${i}`, createdAt: new Date(Date.now() - i * 3_600_000) },
    });
  }

  const now = Math.floor(Date.now() / 1000);
  __setInstantPayoutStripeFnsForTests({
    retrieveAccount: async () => { stripeCalls++; await sleep(LAT.call); return { country: "DE", payouts_enabled: true, charges_enabled: true }; },
    retrieveBalance: async () => {
      stripeCalls++;
      await sleep(LAT.call);
      return {
        object: "balance",
        available: [{ amount: 12_345, currency: "eur" }],
        pending: [{ amount: 6_789, currency: "eur" }],
        instant_available: [{ amount: 5_128, currency: "eur", net_available: [{ amount: 5_000, destination: "ba_perf", source_types: { card: 5_000 } }] }],
      } as unknown as Stripe.Balance;
    },
    listExternalAccounts: async () => {
      stripeCalls++;
      await sleep(LAT.call);
      return { object: "list", data: [{ id: "ba_perf", object: "bank_account", last4: "1111", available_payout_methods: ["standard", "instant"] }], has_more: false } as unknown as Stripe.ApiList<Stripe.BankAccount | Stripe.Card>;
    },
    scanBalanceTransactions: async () => {
      for (let p = 0; p < LAT.scanPages; p++) { stripeCalls++; await sleep(LAT.call); }
      return { txns: [{ status: "pending" as const, currency: "eur", net: 6_789, available_on: now + 3 * 86_400 }], truncated: false };
    },
  } as Parameters<typeof __setInstantPayoutStripeFnsForTests>[0]);
  __setEmployeeStripeTransferListFnForTests(async () => {
    for (let p = 0; p < LAT.reconcilePages - 1; p++) { stripeCalls++; await sleep(LAT.call); }
    stripeCalls++;
    await sleep(LAT.call);
    return { object: "list", data: [], has_more: false, url: "/v1/transfers" } as unknown as Stripe.ApiList<Stripe.Transfer>;
  });
  __setEmployeeAnalyticsTransferListFnForTests(async () => { stripeCalls++; await sleep(LAT.call); return { data: [] }; });
  __setEmployeeStripePayoutListFnForTests(async () => { stripeCalls++; await sleep(LAT.payouts); return { object: "list", data: [], has_more: false, url: "/v1/payouts" } as unknown as Stripe.ApiList<Stripe.Payout>; });

  const app = express();
  const timed = [requestTiming(), (req: express.Request, _res: express.Response, next: express.NextFunction) => { (req as unknown as { user: unknown }).user = { userId: user.id, id: user.id }; next(); }, timingMark("auth")];
  app.get("/instant-payout", ...timed, c.getMyEmployeeInstantPayout);
  app.get("/pending-releases", ...timed, c.getMyEmployeePendingReleases);
  app.get("/analytics", ...timed, c.getMyEmployeeAnalytics);
  app.get("/analytics/stripe", ...timed, c.getMyEmployeeAnalyticsStripe);
  app.get("/analytics/transfer-status", ...timed, c.getMyEmployeeTransferStatus);
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function measure(path: string) {
    const totals: number[] = [];
    let header = "";
    let calls = 0;
    for (let i = 0; i < RUNS; i++) {
      const before = stripeCalls;
      const res = await fetch(`${base}${path}`);
      await res.arrayBuffer();
      if (res.status !== 200) throw new Error(`${path} → ${res.status}`);
      header = res.headers.get("server-timing") ?? "";
      totals.push(Number(/total;dur=([\d.]+)/.exec(header)?.[1]));
      calls = stripeCalls - before;
    }
    totals.sort((a, b) => a - b);
    return { ms: Math.round(totals[Math.floor(RUNS / 2)]!), calls, header };
  }

  const r = {
    eligibilityDefault: await measure("/instant-payout"),
    eligibilityDeferred: await measure("/instant-payout?releases=defer"),
    pendingReleases: await measure("/pending-releases"),
    analyticsFull: await measure("/analytics?period=month"),
    analyticsCore: await measure("/analytics?period=month&sections=db"),
    analyticsStripeDeferred: await measure("/analytics/stripe?releases=defer"),
    transferStatus: await measure("/analytics/transfer-status"),
  };

  const row = (label: string, m: { ms: number; calls: number }) => console.log(`  ${label.padEnd(52)} ${String(m.ms).padStart(6)} ms   ${String(m.calls).padStart(2)} Stripe calls`);
  console.log(`\nLOCAL measurement (fake Stripe: ${LAT.call} ms per call, scan ${LAT.scanPages} pages, reconciliation ${LAT.reconcilePages} pages, payouts ${LAT.payouts} ms; 300 tips; median of ${RUNS})\n`);
  console.log("Payments page");
  row("before: balances (GET /instant-payout, default)", r.eligibilityDefault);
  row("after:  balances (GET /instant-payout?releases=defer)", r.eligibilityDeferred);
  row("after:  release dates (GET /pending-releases, separate)", r.pendingReleases);
  console.log("\nAnalytics page");
  row("before: everything (GET /analytics, default bundle)", r.analyticsFull);
  row("after:  figures, chart, tips (?sections=db)", r.analyticsCore);
  row("after:  Stripe sections (/analytics/stripe?releases=defer)", r.analyticsStripeDeferred);
  console.log("\nPeriod switch");
  row("before: whole bundle again", r.analyticsFull);
  row("after:  database figures only", r.analyticsCore);
  console.log("\nPending-transfer poll (every 45 s)");
  row("before: whole bundle", r.analyticsFull);
  row("after:  GET /analytics/transfer-status", r.transferStatus);
  console.log("\nStage breakdown (Server-Timing):");
  for (const [k, m] of Object.entries(r)) console.log(`  ${k}: ${m.header}`);

  server.close();
  __resetInstantPayoutStripeFnsForTests();
  __setEmployeeStripeTransferListFnForTests(null);
  __setEmployeeAnalyticsTransferListFnForTests(null);
  __setEmployeeStripePayoutListFnForTests(null);
  await prisma.transaction.deleteMany({ where: { businessId: biz.id } });
  await prisma.employeeStripeAccount.deleteMany({ where: { employeeId: emp.id } });
  await prisma.employee.deleteMany({ where: { businessId: biz.id } });
  await prisma.business.deleteMany({ where: { id: biz.id } });
  await prisma.user.deleteMany({ where: { id: { in: [manager.id, user.id] } } });
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exit(1);
});
