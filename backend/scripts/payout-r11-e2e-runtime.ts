/**
 * R11 end to end over HTTP: signed Stripe payout webhooks → Connect endpoint → mirror → payout
 * history endpoints, for employees and businesses, against an in-process fake Stripe ledger.
 *
 * Covers: lifecycle (created / updated / paid / failed / canceled / returned), mirror vs "Stripe"
 * equality, API-sync fallback, duplicate / out-of-order / delayed events, failed processing and
 * Stripe's retry, concurrent delivery, idempotency, provenance after API syncs, authorization and
 * tenant isolation, and that responses and logs carry no sensitive Stripe data.
 *
 * Loopback HTTP only; signing and JWT secrets are generated here; Stripe is never contacted.
 *   CARETIP_ISOLATED_POSTGRES_URL=… node scripts/safe-test.mjs test:payout-r11-e2e
 */
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import Stripe from "stripe";
import bcrypt from "bcrypt";

if (!/@(127\.0\.0\.1|localhost)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("REFUSING: payout-r11-e2e needs a disposable loopback database");
  process.exit(1);
}
const CONNECT_SECRET = `whsec_test_r11_${randomBytes(12).toString("hex")}`;
process.env.STRIPE_CONNECT_WEBHOOK_SECRET = CONNECT_SECRET;
process.env.STRIPE_WEBHOOK_SECRET = `whsec_test_r11p_${randomBytes(12).toString("hex")}`;
process.env.JWT_SECRET = randomBytes(32).toString("hex");
delete process.env.REDIS_URL;

// Capture every log line so the test can check that nothing sensitive is written.
const logLines: string[] = [];
for (const level of ["log", "info", "warn", "error", "debug"] as const) {
  const orig = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    const line = args
      .map((a) => (typeof a === "string" ? a : a instanceof Error ? `${a.message}\n${a.stack ?? ""}` : JSON.stringify(a)))
      .join(" ");
    logLines.push(line);
    if (level === "log" && /^\s*[✓✗]|^\[\d\]|^R11|passed,/.test(line)) orig(...args);
  };
}
const out = (s: string) => process.stdout.write(`${s}\n`);

const { prisma } = await import("../src/prisma.js");
const { default: webhookRouter } = await import("../src/webhooks/stripe.webhook.js");
const { default: connectRoutes } = await import("../src/routes/connect.routes.js");
const { default: employeeConnectRoutes } = await import("../src/routes/employeeConnect.routes.js");
const { issueRefreshToken } = await import("../src/services/refreshToken.service.js");
const { authResultForUserId } = await import("../src/services/auth.service.js");
const payoutSvc = await import("../src/services/stripeConnectPayout.service.js");
const empHistory = await import("../src/services/employeeStripeBankPayouts.service.js");

const app = express();
app.use("/api/webhooks", express.raw({ type: "application/json" }), webhookRouter);
app.use(express.json());
app.use("/api/me", connectRoutes);
app.use("/api/me", employeeConnectRoutes);
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const signer = new Stripe("sk_test_signing_only_never_used");

let passed = 0;
let failed = 0;
function check(id: string, ok: boolean, detail: string) {
  if (ok) passed += 1;
  else failed += 1;
  out(`  ${ok ? "✓" : "✗"} ${id}: ${detail}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nowSec = () => Math.floor(Date.now() / 1000);
const S = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
let seq = 0;

// ------------------------------------------------------------------ fake Stripe ledger
const ledger = new Map<string, Map<string, Stripe.Payout>>();
function put(acct: string, p: Stripe.Payout) {
  if (!ledger.has(acct)) ledger.set(acct, new Map());
  ledger.get(acct)!.set(p.id, p);
}
const listFor = (acct: string) => [...(ledger.get(acct)?.values() ?? [])].sort((a, b) => b.created - a.created);
let stripeListCalls = 0;
empHistory.__setEmployeeStripePayoutListFnForTests(async (acct, limit) => {
  stripeListCalls += 1;
  return { object: "list", data: listFor(acct).slice(0, limit), has_more: false, url: "/v1/payouts" } as unknown as Stripe.ApiList<Stripe.Payout>;
});
payoutSvc.__setListConnectPayoutsFnForTests(async (acct, opts) => {
  stripeListCalls += 1;
  return { data: listFor(acct).slice(0, opts.limit), hasMore: false };
});
payoutSvc.__setListPayoutBalanceTransactionsFnForTests(async () => []);
payoutSvc.__setListPayoutBalanceTransactionPageFnForTests(async () => ({ data: [], hasMore: false, lastId: null }));
payoutSvc.__setRetrievePayoutForReconFnForTests(async () => null);

function mkPayout(acct: string, tag: string, created: number, extra: Partial<Stripe.Payout> = {}): Stripe.Payout {
  const p = {
    id: `po_r11e_${tag}_${S}`,
    object: "payout",
    amount: 1000 + (++seq % 900),
    currency: "eur",
    status: "pending",
    created,
    arrival_date: created + 86_400,
    method: "standard",
    type: "bank_account",
    automatic: true,
    destination: `ba_r11e_dest_${S}`,
    failure_code: null,
    failure_message: null,
    failure_balance_transaction: null,
    ...extra,
  } as unknown as Stripe.Payout;
  put(acct, p);
  return p;
}
function setStatus(acct: string, id: string, status: string, extra: Partial<Stripe.Payout> = {}): Stripe.Payout {
  const p = { ...ledger.get(acct)!.get(id)!, status, ...extra } as Stripe.Payout;
  put(acct, p);
  return p;
}

// ------------------------------------------------------------------ HTTP helpers
async function deliver(type: string, acct: string | null, obj: Stripe.Payout, created: number, id?: string, badSig = false) {
  const event = {
    id: id ?? `evt_r11e_${S}_${++seq}`,
    object: "event",
    type,
    created,
    livemode: false,
    api_version: "2025-02-24.acacia",
    ...(acct ? { account: acct } : {}),
    data: { object: obj },
  };
  const payload = JSON.stringify(event);
  const sig = badSig
    ? signer.webhooks.generateTestHeaderString({ payload, secret: "whsec_wrong_secret_for_test" })
    : signer.webhooks.generateTestHeaderString({ payload, secret: CONNECT_SECRET });
  const res = await fetch(`${base}/api/webhooks/stripe-connect`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": sig },
    body: payload,
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = { text };
  }
  return { status: res.status, body, id: event.id };
}
async function get(path: string, token?: string) {
  const res = await fetch(base + path, {
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  const text = await res.text();
  let body: any = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = { text };
  }
  return { status: res.status, body, text };
}
const tokenFor = async (id: string) => (await authResultForUserId(id, { refreshSessionId: (await issueRefreshToken(id)).id })).token;
const claim = (id: string) => prisma.stripeWebhookEvent.findUnique({ where: { id } });

// ------------------------------------------------------------------ fixtures
const HASH = await bcrypt.hash(`E2e-${randomBytes(6).toString("hex")}-Pw9!`, 4);
type Tenant = { managerId: string; businessId: string; acct: string; emps: { userId: string; employeeId: string; acct: string }[] };
const created: { users: string[]; businesses: string[]; employees: string[] } = { users: [], businesses: [], employees: [] };
async function tenant(tag: string, employees: number): Promise<Tenant> {
  const acct = `acct_r11e_${tag}_${S}`;
  const m = await prisma.user.create({
    data: {
      email: `mgr-${tag}-${S}@runtime.invalid`, passwordHash: HASH, role: "MANAGER", emailVerified: true,
      hasCompletedOnboarding: true, onboardingCompletedAt: new Date(),
      business: { create: { name: `R11E ${tag} ${S}`, slug: `r11e-${tag}-${S}`, stripeAccountId: acct, verificationStatus: "verified", kycVerificationStatus: "verified", onboardingVerificationStatus: "approved", subscriptionTier: "premium" } },
    },
    include: { business: true },
  });
  created.users.push(m.id);
  created.businesses.push(m.business!.id);
  const emps: Tenant["emps"] = [];
  for (let i = 0; i < employees; i++) {
    const eu = await prisma.user.create({
      data: { email: `emp-${tag}${i}-${S}@runtime.invalid`, passwordHash: HASH, role: "EMPLOYEE", emailVerified: true, isActive: true, hasCompletedOnboarding: true, onboardingCompletedAt: new Date() },
    });
    const e = await prisma.employee.create({
      data: { name: `E ${tag}${i}`, jobTitle: "w", businessId: m.business!.id, userId: eu.id, isActive: true, activationStatus: "active" },
    });
    const eacct = `acct_r11e_${tag}e${i}_${S}`;
    await prisma.employeeStripeAccount.create({
      data: { employeeId: e.id, stripeAccountId: eacct, stripeConnectStatus: "ready", stripePayoutsEnabled: true, stripeDetailsSubmitted: true },
    });
    created.users.push(eu.id);
    created.employees.push(e.id);
    emps.push({ userId: eu.id, employeeId: e.id, acct: eacct });
  }
  return { managerId: m.id, businessId: m.business!.id, acct, emps };
}

async function cleanup() {
  await prisma.$executeRawUnsafe(`DELETE FROM "stripe_payout_returns" WHERE "business_id" = ANY($1::text[])`, created.businesses).catch(() => undefined);
  await prisma.notification.deleteMany({ where: { userId: { in: created.users } } }).catch(() => undefined);
  await prisma.employeeStripePayout.deleteMany({ where: { employeeId: { in: created.employees } } });
  await prisma.$executeRawUnsafe(
    `DELETE FROM "stripe_connect_payout_balance_lines" WHERE "payout_id" IN (SELECT id FROM "stripe_connect_payouts" WHERE "business_id" = ANY($1::text[]))`,
    created.businesses,
  ).catch(() => undefined);
  await prisma.stripeConnectPayout.deleteMany({ where: { businessId: { in: created.businesses } } });
  await prisma.employeeStripeAccount.deleteMany({ where: { employeeId: { in: created.employees } } });
  await prisma.employee.deleteMany({ where: { id: { in: created.employees } } });
  await prisma.subscription.deleteMany({ where: { businessId: { in: created.businesses } } }).catch(() => undefined);
  await prisma.refreshToken.deleteMany({ where: { userId: { in: created.users } } }).catch(() => undefined);
  await prisma.business.deleteMany({ where: { id: { in: created.businesses } } }).catch(() => undefined);
  await prisma.user.deleteMany({ where: { id: { in: created.users } } }).catch(() => undefined);
  await prisma.stripeWebhookEvent.deleteMany({ where: { id: { startsWith: `evt_r11e_${S}` } } });
}

/** Compare the mirror with the fake Stripe ledger for one account (returns are shown as failed). */
async function mirrorMatchesStripe(acct: string, kind: "employee" | "business"): Promise<{ ok: boolean; detail: string }> {
  const stripe = listFor(acct);
  const rows: any[] =
    kind === "employee"
      ? await prisma.employeeStripePayout.findMany({ where: { stripeAccountId: acct } })
      : await prisma.stripeConnectPayout.findMany({ where: { stripeAccountId: acct } });
  const { payoutReturnsByRowId } = await import("../src/services/payoutReturns.service.js");
  const returns = await payoutReturnsByRowId(kind, rows.map((r) => r.id));
  const diffs: string[] = [];
  if (rows.length !== stripe.length) diffs.push(`count ${rows.length} vs ${stripe.length}`);
  for (const p of stripe) {
    const r = rows.find((x) => x.stripePayoutId === p.id);
    if (!r) {
      diffs.push(`${p.id.slice(-12)} missing`);
      continue;
    }
    const shown = returns.has(r.id) ? "failed" : r.status;
    if (shown !== p.status) diffs.push(`${p.id.slice(-12)} status ${shown} vs ${p.status}`);
    if (r.amountCents !== p.amount) diffs.push(`${p.id.slice(-12)} amount`);
    if (r.currency !== p.currency) diffs.push(`${p.id.slice(-12)} currency`);
    if ((r.arrivalDate?.getTime() ?? 0) !== p.arrival_date * 1000) diffs.push(`${p.id.slice(-12)} arrival`);
    if (p.status === "failed" && !returns.has(r.id) && r.failureCode !== p.failure_code) diffs.push(`${p.id.slice(-12)} failure code`);
  }
  return { ok: diffs.length === 0, detail: diffs.length ? diffs.join("; ") : `${stripe.length} payouts identical` };
}

async function main() {
  out("R11 end-to-end payout verification (HTTP, signed webhooks, fake Stripe ledger)");
  const A = await tenant("a", 2);
  const B = await tenant("b", 1);
  const [a1, a2] = A.emps as [Tenant["emps"][0], Tenant["emps"][0]];
  const b1 = B.emps[0]!;
  const tok = {
    mgrA: await tokenFor(A.managerId),
    mgrB: await tokenFor(B.managerId),
    a1: await tokenFor(a1.userId),
    a2: await tokenFor(a2.userId),
    b1: await tokenFor(b1.userId),
  };
  try {
    // ============================================================ [1] lifecycle via signed webhooks
    out("\n[1] payout lifecycle through the signed Connect webhook endpoint");
    const t0 = nowSec() - 6 * 3600;
    for (const [who, acct, kind] of [
      ["employee", a1.acct, "employee"],
      ["business", A.acct, "business"],
    ] as const) {
      const okP = mkPayout(acct, `${kind}ok`, t0);
      let r = await deliver("payout.created", acct, okP, t0 + 1);
      check(`1.${kind}.created`, r.status === 200 && r.body.received === true, `${who}: payout.created accepted (${r.status})`);
      r = await deliver("payout.updated", acct, setStatus(acct, okP.id, "in_transit"), t0 + 120);
      check(`1.${kind}.updated`, r.status === 200, `${who}: payout.updated accepted`);
      r = await deliver("payout.paid", acct, setStatus(acct, okP.id, "paid"), t0 + 3600);
      check(`1.${kind}.paid`, r.status === 200, `${who}: payout.paid accepted`);

      const failP = mkPayout(acct, `${kind}fail`, t0 + 10);
      await deliver("payout.created", acct, failP, t0 + 11);
      r = await deliver(
        "payout.failed",
        acct,
        setStatus(acct, failP.id, "failed", { failure_code: "account_closed", failure_message: "The bank account has been closed." }),
        t0 + 4000,
      );
      check(`1.${kind}.failed`, r.status === 200, `${who}: payout.failed accepted`);

      const cancelP = mkPayout(acct, `${kind}cancel`, t0 + 20);
      await deliver("payout.created", acct, cancelP, t0 + 21);
      r = await deliver("payout.canceled", acct, setStatus(acct, cancelP.id, "canceled"), t0 + 300);
      check(`1.${kind}.canceled`, r.status === 200, `${who}: payout.canceled accepted`);

      const inflight = mkPayout(acct, `${kind}inflight`, t0 + 30);
      await deliver("payout.created", acct, inflight, t0 + 31);
      await deliver("payout.updated", acct, setStatus(acct, inflight.id, "in_transit"), t0 + 200);

      const m = await mirrorMatchesStripe(acct, kind);
      check(`1.${kind}.mirror`, m.ok, `${who}: mirror equals Stripe (${m.detail})`);
    }

    // Bank return: paid, then Stripe reports failed.
    const retP = mkPayout(a1.acct, "returned", t0 + 40);
    await deliver("payout.paid", a1.acct, setStatus(a1.acct, retP.id, "paid"), t0 + 1000);
    await deliver("payout.failed", a1.acct, setStatus(a1.acct, retP.id, "failed", { failure_code: "could_not_process" }), t0 + 9000);
    const retRow = await prisma.employeeStripePayout.findUnique({ where: { stripePayoutId: retP.id } });
    check("1.return", retRow?.status === "paid" && (await mirrorMatchesStripe(a1.acct, "employee")).ok, "returned payout: stored paid history + return record; shown as failed like Stripe");

    // ============================================================ [2] history endpoints
    out("\n[2] payout history endpoints (mirror first)");
    empHistory.__clearEmployeePayoutMirrorResyncThrottleForTests();
    payoutSvc.__clearConnectPayoutSyncThrottleForTests();
    const callsBefore = stripeListCalls;
    const hA1 = await get("/api/me/employee-connect/stripe-payouts?take=50", tok.a1);
    const ids = (hA1.body.items ?? []).map((i: any) => i.stripePayoutId);
    check("2.1", hA1.status === 200 && hA1.body.source === "mirror", `employee history served from the mirror (${hA1.status}, ${hA1.body.source})`);
    const statusOf = (id: string) => hA1.body.items.find((i: any) => i.stripePayoutId === id)?.status;
    check(
      "2.2",
      statusOf(`po_r11e_employeeok_${S}`) === "paid" &&
        statusOf(`po_r11e_employeefail_${S}`) === "failed" &&
        statusOf(`po_r11e_employeecancel_${S}`) === "canceled" &&
        statusOf(`po_r11e_employeeinflight_${S}`) === "in_transit" &&
        statusOf(`po_r11e_returned_${S}`) === "failed",
      "paid / failed / canceled / in transit / returned shown with Stripe's status",
    );
    check("2.3", ids.length === listFor(a1.acct).length, `exactly this employee's ${listFor(a1.acct).length} payouts`);
    const hBiz = await get("/api/me/connect/payouts", tok.mgrA);
    const bizIds = (hBiz.body.items ?? []).map((i: any) => i.stripePayoutId);
    check("2.4", hBiz.status === 200 && bizIds.length === listFor(A.acct).length && bizIds.every((x: string) => x.includes("_business")), `business history: its ${listFor(A.acct).length} payouts only (${hBiz.status})`);
    const sum = await get("/api/me/connect/payouts/summary", tok.mgrA);
    check("2.5", sum.status === 200 && sum.body.completedCount === 1 && sum.body.failedCount === 1 && sum.body.canceledCount === 1 && sum.body.inTransitCount === 1, "business summary from the mirror (1 paid, 1 failed, 1 canceled, 1 in transit)");
    await empHistory.__waitForEmployeePayoutBackgroundResyncsForTests();
    await payoutSvc.__waitForBusinessPayoutBackgroundSyncsForTests();
    check("2.6", stripeListCalls - callsBefore <= 2, `Stripe lists only as background safety net (${stripeListCalls - callsBefore} calls, none awaited)`);
    check("2.7", (await mirrorMatchesStripe(a1.acct, "employee")).ok && (await mirrorMatchesStripe(A.acct, "business")).ok, "background re-sync left the mirror equal to Stripe");

    // ============================================================ [3] API-sync fallback
    out("\n[3] API synchronization fallback");
    // Payouts that exist in Stripe but whose webhooks never arrived (employee a2 has no rows yet).
    mkPayout(a2.acct, "nohook1", t0 + 50, { status: "paid" });
    mkPayout(a2.acct, "nohook2", t0 + 60, { status: "in_transit" });
    const hA2 = await get("/api/me/employee-connect/stripe-payouts?take=50", tok.a2);
    check("3.1", hA2.status === 200 && hA2.body.source === "stripe" && hA2.body.fallbackReason === "mirror_empty" && hA2.body.items.length === 2, "no mirror rows → live Stripe list");
    await empHistory.__waitForEmployeePayoutBackgroundResyncsForTests();
    const m2 = await mirrorMatchesStripe(a2.acct, "employee");
    check("3.2", m2.ok, `live read filled the mirror (${m2.detail})`);
    const synced = await prisma.employeeStripePayout.findUnique({ where: { stripePayoutId: `po_r11e_nohook2_${S}` } });
    check("3.3", synced?.lastStripeEventType === "payout.api_sync" && synced.lastStripeEventCreated === 0 && synced.lastApiSyncAt !== null, "API-synced row carries live-read provenance only");
    // Then the delayed webhook arrives, created before the sync.
    const late = await deliver("payout.paid", a2.acct, setStatus(a2.acct, `po_r11e_nohook2_${S}`, "paid"), nowSec() - 600);
    const afterLate = await prisma.employeeStripePayout.findUnique({ where: { stripePayoutId: `po_r11e_nohook2_${S}` } });
    check("3.4", late.status === 200 && afterLate?.status === "paid" && afterLate.lastStripeEventId === late.id && afterLate.lastStripeEventType === "payout.paid", "delayed webhook (older than the sync) applied with its provenance");
    // A later API sync must not overwrite that provenance.
    empHistory.__clearEmployeePayoutMirrorResyncThrottleForTests();
    await prisma.employeeStripePayout.update({ where: { stripePayoutId: `po_r11e_nohook1_${S}` }, data: { arrivalDate: new Date(Date.now() - 5 * 86_400_000), status: "in_transit" } });
    put(a2.acct, { ...ledger.get(a2.acct)!.get(`po_r11e_nohook1_${S}`)!, arrival_date: Math.floor((Date.now() - 5 * 86_400_000) / 1000) } as Stripe.Payout);
    const hOver = await get("/api/me/employee-connect/stripe-payouts?take=50", tok.a2);
    await empHistory.__waitForEmployeePayoutBackgroundResyncsForTests();
    const prov = await prisma.employeeStripePayout.findUnique({ where: { stripePayoutId: `po_r11e_nohook2_${S}` } });
    check("3.5", hOver.body.source === "stripe" && hOver.body.fallbackReason === "overdue_in_flight", "overdue in-flight mirror row → live list");
    check("3.6", prov?.lastStripeEventId === late.id && prov.lastStripeEventType === "payout.paid" && prov.lastApiSyncAt !== null, "later API sync kept the genuine webhook event (provenance preserved)");
    check("3.7", (await mirrorMatchesStripe(a2.acct, "employee")).ok, "live read repaired the overdue row (mirror equals Stripe)");
    // Business: empty mirror for business B syncs inline before answering.
    mkPayout(B.acct, "bnohook", t0 + 70, { status: "paid" });
    payoutSvc.__clearConnectPayoutSyncThrottleForTests();
    const hB = await get("/api/me/connect/payouts", tok.mgrB);
    check("3.8", hB.status === 200 && hB.body.items.length === 1 && (await mirrorMatchesStripe(B.acct, "business")).ok, "business with an empty mirror: inline Stripe sync, mirror equals Stripe");

    // ============================================================ [4] webhook reliability
    out("\n[4] webhook reliability");
    const dupP = mkPayout(a1.acct, "dup", t0 + 80);
    const d1 = await deliver("payout.created", a1.acct, dupP, t0 + 81, `evt_r11e_${S}_dup`);
    const d2 = await deliver("payout.created", a1.acct, dupP, t0 + 81, `evt_r11e_${S}_dup`);
    check("4.1", d1.status === 200 && d2.status === 200 && d2.body.duplicate === true, "duplicate delivery acknowledged as duplicate");
    check("4.2", (await prisma.employeeStripePayout.count({ where: { stripePayoutId: dupP.id } })) === 1, "one mirror row after the duplicate");

    const oooP = mkPayout(a1.acct, "ooo", t0 + 90);
    const paidObj = setStatus(a1.acct, oooP.id, "paid");
    await deliver("payout.paid", a1.acct, paidObj, t0 + 5000);
    await deliver("payout.updated", a1.acct, { ...paidObj, status: "in_transit" } as Stripe.Payout, t0 + 300);
    await deliver("payout.created", a1.acct, { ...paidObj, status: "pending" } as Stripe.Payout, t0 + 91);
    check("4.3", (await prisma.employeeStripePayout.findUnique({ where: { stripePayoutId: oooP.id } }))?.status === "paid", "out-of-order created/updated after paid: stays paid");

    // Failed processing → 500 → Stripe retries the same event → processed.
    const retryP = mkPayout(A.acct, "retry", t0 + 100);
    let failOnce = true;
    payoutSvc.__setPayoutHandlerAfterUpsertHookForTests(async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error("injected processing failure (test)");
      }
    });
    const f1 = await deliver("payout.created", A.acct, retryP, t0 + 101, `evt_r11e_${S}_retry`);
    const c1 = await claim(`evt_r11e_${S}_retry`);
    check("4.4", f1.status === 500 && c1?.processingResult === "failed", `processing failure → 500 and claim marked failed (${f1.status}, ${c1?.processingResult})`);
    const f2 = await deliver("payout.created", A.acct, retryP, t0 + 101, `evt_r11e_${S}_retry`);
    const c2 = await claim(`evt_r11e_${S}_retry`);
    payoutSvc.__setPayoutHandlerAfterUpsertHookForTests(null);
    check("4.5", f2.status === 200 && c2?.processingResult === "processed", "Stripe's retry of the same event is processed");
    check("4.6", (await prisma.stripeConnectPayout.count({ where: { stripePayoutId: retryP.id } })) === 1 && (await mirrorMatchesStripe(A.acct, "business")).ok, "after the retry: one row, mirror equals Stripe");

    // Concurrent delivery while another instance holds the claim → 503 (retry later), then OK.
    const concP = mkPayout(a1.acct, "conc", t0 + 110);
    const concId = `evt_r11e_${S}_conc`;
    await prisma.stripeWebhookEvent.create({
      data: { id: concId, eventType: "payout.created", processingResult: "processing", processingClaimToken: "other-instance", processingClaimExpiresAt: new Date(Date.now() + 60_000) },
    });
    const k1 = await deliver("payout.created", a1.acct, concP, t0 + 111, concId);
    check("4.7", k1.status === 503 && (await prisma.employeeStripePayout.count({ where: { stripePayoutId: concP.id } })) === 0, "delivery during another instance's claim → 503, nothing written");
    await prisma.stripeWebhookEvent.update({ where: { id: concId }, data: { processingClaimExpiresAt: new Date(Date.now() - 1000) } });
    const k2 = await deliver("payout.created", a1.acct, concP, t0 + 111, concId);
    check("4.8", k2.status === 200 && (await claim(concId))?.processingResult === "processed" && (await prisma.employeeStripePayout.count({ where: { stripePayoutId: concP.id } })) === 1, "after the claim expires, the retry is processed once");

    // Bad signature and platform-shaped events never write.
    const sigP = mkPayout(a1.acct, "badsig", t0 + 120);
    const bs = await deliver("payout.created", a1.acct, sigP, t0 + 121, undefined, true);
    check("4.9", bs.status === 400 && (await prisma.employeeStripePayout.count({ where: { stripePayoutId: sigP.id } })) === 0 && !(await claim(bs.id)), "invalid signature → 400, no row, no event record");
    const noAcct = await deliver("payout.created", null, sigP, t0 + 122);
    check("4.10", noAcct.status === 200 && noAcct.body.ignored === "not_connected_account_event" && !(await claim(noAcct.id)), "event without a connected account ignored on the Connect endpoint");
    ledger.get(a1.acct)!.delete(sigP.id);
    check("4.11", (await mirrorMatchesStripe(a1.acct, "employee")).ok, "employee mirror equals Stripe after all reliability scenarios");

    // ============================================================ [5] authorization and isolation
    out("\n[5] authorization and tenant isolation");
    const a2List = await get("/api/me/employee-connect/stripe-payouts?take=50", tok.a2);
    check("5.1", a2List.status === 200 && a2List.body.items.every((i: any) => i.stripePayoutId.includes("nohook")), "employee A2 sees only A2's payouts (none of A1's)");
    const steer = await get(`/api/me/employee-connect/stripe-payouts?employeeId=${a1.employeeId}`, tok.a2);
    check("5.2", steer.status >= 400 && !steer.text.includes("po_r11e_employee"), `A2 cannot request A1's history by id (${steer.status})`);
    const steer2 = await get(`/api/me/employee-connect/stripe-payouts?stripeAccountId=${a1.acct}`, tok.a2);
    check("5.3", steer2.status >= 400 && !steer2.text.includes("po_r11e_employee"), `A2 cannot request A1's history by account (${steer2.status})`);
    const b1List = await get("/api/me/employee-connect/stripe-payouts", tok.b1);
    check("5.4", b1List.status === 200 && !b1List.text.includes(`_${S}`), "employee of business B sees nothing of business A");
    const bizB = await get("/api/me/connect/payouts", tok.mgrB);
    check("5.5", bizB.status === 200 && bizB.body.items.every((i: any) => i.stripePayoutId.includes("bnohook")), "business B sees only its own payouts");
    const aRowId = hBiz.body.items[0]?.id as string;
    const crossDetail = await get(`/api/me/connect/payouts/${encodeURIComponent(aRowId)}`, tok.mgrB);
    check("5.6", crossDetail.status === 404, `business B cannot open business A's payout detail (${crossDetail.status})`);
    const empAsBiz = await get("/api/me/connect/payouts", tok.a1);
    check("5.7", empAsBiz.status === 403, `employee token on the business payout list → ${empAsBiz.status}`);
    const bizAsEmp = await get("/api/me/employee-connect/stripe-payouts", tok.mgrA);
    check("5.8", bizAsEmp.status === 403, `manager token on the employee payout list → ${bizAsEmp.status}`);
    const anon1 = await get("/api/me/employee-connect/stripe-payouts");
    const anon2 = await get("/api/me/connect/payouts");
    const anon3 = await get("/api/me/connect/payouts/summary");
    check("5.9", anon1.status === 401 && anon2.status === 401 && anon3.status === 401, "no token → 401 on all payout endpoints");
    const forged = await get("/api/me/connect/payouts", `${tok.mgrA.slice(0, -4)}AAAA`);
    check("5.10", forged.status === 401, `tampered token → ${forged.status}`);
    const empRowsInBiz = await prisma.stripeConnectPayout.count({ where: { stripeAccountId: { in: [a1.acct, a2.acct, b1.acct] } } });
    const bizRowsInEmp = await prisma.employeeStripePayout.count({ where: { stripeAccountId: { in: [A.acct, B.acct] } } });
    check("5.11", empRowsInBiz === 0 && bizRowsInEmp === 0, "employee and business payout records stay in separate tables");

    // ============================================================ [6] sensitive data
    out("\n[6] no sensitive Stripe data in responses or logs");
    const bodies = [hA1.text, hA2.text, hBiz.text, sum.text, a2List.text, bizB.text].join("\n");
    const leaks = ["acct_", "ba_r11e_dest", "txn_", "evt_r11e", "whsec_", "@runtime.invalid", "failure_balance_transaction", CONNECT_SECRET].filter((s) => bodies.includes(s));
    check("6.1", leaks.length === 0, `responses carry no account ids, bank ids, event ids, secrets or emails (${leaks.join(", ") || "none found"})`);
    const allLogs = logLines.join("\n");
    const fullAccts = [A.acct, B.acct, a1.acct, a2.acct, b1.acct].filter((a) => allLogs.includes(a));
    const tokens = Object.values(tok).filter((t) => allLogs.includes(t));
    const secrets = [CONNECT_SECRET, process.env.STRIPE_WEBHOOK_SECRET!, process.env.JWT_SECRET!].filter((s) => allLogs.includes(s));
    check("6.2", fullAccts.length === 0, `logs never print a full connected-account id (${fullAccts.length} found in ${logLines.length} lines)`);
    check("6.3", tokens.length === 0 && secrets.length === 0 && !allLogs.includes("@runtime.invalid"), "logs carry no tokens, signing/JWT secrets or emails");
  } finally {
    payoutSvc.__setPayoutHandlerAfterUpsertHookForTests(null);
    empHistory.__setEmployeeStripePayoutListFnForTests(null);
    payoutSvc.__setListConnectPayoutsFnForTests(null);
    payoutSvc.__setListPayoutBalanceTransactionsFnForTests(null);
    payoutSvc.__setListPayoutBalanceTransactionPageFnForTests(null);
    payoutSvc.__setRetrievePayoutForReconFnForTests(null);
    await empHistory.__waitForEmployeePayoutBackgroundResyncsForTests();
    await payoutSvc.__waitForBusinessPayoutBackgroundSyncsForTests();
    await sleep(400);
    await cleanup();
    server.close();
  }
  out(`\n${passed} passed, ${failed} failed`);
  await prisma.$disconnect();
  if (failed > 0) process.exit(1);
}

main().catch(async (err) => {
  out(`FATAL ${err instanceof Error ? err.stack : String(err)}`);
  await prisma.$disconnect().catch(() => undefined);
  process.exit(1);
});
