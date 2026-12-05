/**
 * Guest tip: up-front availability + idempotent Checkout creation.
 * Run (disposable Postgres only): CARETIP_ISOLATED_POSTGRES_URL=… node scripts/safe-test.mjs test:guest-tip-availability-idempotency
 *
 * A  checkGuestTipAvailability runs the same staff + venue gates as checkout and answers only
 *    yes / no + "staff" | "venue" (never internal Connect state).
 * I  A retried tip attempt (same guest key, same parameters) gets the same Stripe idempotency key, so
 *    Stripe returns the session it already created instead of a second one. Any parameter change, or
 *    no / malformed key, never reuses a session.
 * Stripe is never contacted: Checkout creation is stubbed.
 */
import { randomBytes } from "node:crypto";
import { OnboardingVerificationStatus, Role, StripeConnectStatus } from "@prisma/client";
import type Stripe from "stripe";
import { prisma } from "../src/prisma.js";
import {
  __resetGuestTipAvailabilityCacheForTests,
  __setCheckoutSessionsCreateFnForTests,
  checkGuestTipAvailability,
  getStripeClient,
  createTipCheckoutSession,
  tipCheckoutIdempotencyOptions,
} from "../src/services/stripe.service.js";

type Result = { id: string; pass: boolean; detail: string };
const results: Result[] = [];
const check = (cond: unknown, id: string, detail: string) => results.push({ id, pass: Boolean(cond), detail });

const runTag = `gta${Date.now().toString(36)}`;
const created = { users: [] as string[], businesses: [] as string[], employees: [] as string[] };

async function createVenue(
  tag: string,
  opts: { ready?: boolean; employeeActive?: boolean } = {},
): Promise<{ businessId: string; employeeId: string }> {
  const suffix = `${runTag}${tag}`;
  const manager = await prisma.user.create({
    data: { email: `mgr_${suffix}@example.test`, passwordHash: "x", role: Role.MANAGER, emailVerified: true, hasCompletedOnboarding: true },
  });
  const empUser = await prisma.user.create({
    data: { email: `emp_${suffix}@example.test`, passwordHash: "x", role: Role.EMPLOYEE, emailVerified: true, isActive: true },
  });
  const ready = opts.ready !== false;
  const biz = await prisma.business.create({
    data: {
      name: `Avail ${suffix}`,
      slug: `avail-${suffix}`,
      userId: manager.id,
      onboardingVerificationStatus: OnboardingVerificationStatus.approved,
      operationalStatus: "active",
      stripeAccountId: ready ? `acct_${suffix}` : null,
      stripeConnectStatus: ready ? StripeConnectStatus.ready : StripeConnectStatus.not_connected,
      employeeTipPayoutMode: "business_distribution",
      stripeChargesEnabled: ready,
      stripePayoutsEnabled: ready,
      stripeDetailsSubmitted: ready,
    },
  });
  const emp = await prisma.employee.create({
    data: {
      name: `Staff ${suffix}`,
      jobTitle: "Server",
      businessId: biz.id,
      userId: empUser.id,
      isActive: opts.employeeActive !== false,
      activationStatus: "active",
    },
  });
  created.users.push(manager.id, empUser.id);
  created.businesses.push(biz.id);
  created.employees.push(emp.id);
  return { businessId: biz.id, employeeId: emp.id };
}

async function cleanup(): Promise<void> {
  await prisma.employee.deleteMany({ where: { id: { in: created.employees } } }).catch(() => undefined);
  await prisma.business.deleteMany({ where: { id: { in: created.businesses } } }).catch(() => undefined);
  await prisma.user.deleteMany({ where: { id: { in: created.users } } }).catch(() => undefined);
}

try {
  // ── I: idempotency key derivation (pure) ───────────────────────────────────────────────────────
  const base = { employeeId: "e1", businessId: "b1", totalCents: 1000, locId: "l1", tblId: null, guestEmail: null, guestLocale: "de" };
  // Attempt keys are generated per run (no literal keys in source: gitleaks generic-api-key).
  const attemptKey = () => randomBytes(12).toString("hex");
  const key = attemptKey();
  const k1 = tipCheckoutIdempotencyOptions(key, base)?.idempotencyKey;
  check(typeof k1 === "string" && k1.startsWith("caretip-tip-") && !k1.includes(key), "I1", "a valid guest key becomes a namespaced, hashed Stripe key (never the raw guest key)");
  check(tipCheckoutIdempotencyOptions(key, base)?.idempotencyKey === k1, "I2", "same guest key + same parameters → same Stripe key (a retry reuses the session)");
  for (const [label, change] of [
    ["amount", { totalCents: 1500 }],
    ["staff member", { employeeId: "e2" }],
    ["venue", { businessId: "b2" }],
    ["table", { tblId: "t1" }],
    ["email", { guestEmail: "guest@example.test" }],
    ["language", { guestLocale: "en" }],
  ] as const) {
    const other = tipCheckoutIdempotencyOptions(key, { ...base, ...change })?.idempotencyKey;
    check(other && other !== k1, "I3", `different ${label} → different Stripe key (never another tip's session)`);
  }
  check(tipCheckoutIdempotencyOptions(null, base) === undefined && tipCheckoutIdempotencyOptions("", base) === undefined, "I4", "no guest key → no idempotency (previous behaviour)");
  for (const bad of ["short", "has spaces in it here!", "x".repeat(65), "drop';table--xxxxxxxx"]) {
    check(tipCheckoutIdempotencyOptions(bad, base) === undefined, "I5", `malformed guest key ignored: ${JSON.stringify(bad.slice(0, 20))}`);
  }

  // ── I: end to end through createTipCheckoutSession (Stripe stubbed) ───────────────────────────
  const ready = await createVenue("r");
  const seen: Array<{ key: string | undefined; cents: number | null | undefined }> = [];
  __setCheckoutSessionsCreateFnForTests(async (params: Stripe.Checkout.SessionCreateParams, options?: Stripe.RequestOptions) => {
    seen.push({ key: options?.idempotencyKey, cents: params.line_items?.[0]?.price_data?.unit_amount });
    const id = `cs_test_${runTag}_${seen.length}`;
    return { id, object: "checkout.session", url: `https://checkout.stripe.com/c/pay/${id}`, metadata: params.metadata ?? {} } as Stripe.Checkout.Session;
  });
  const retryKey = attemptKey();
  const attempt = { amount: 10, employeeId: ready.employeeId, businessId: ready.businessId, locale: "de" as const };
  await createTipCheckoutSession({ ...attempt, idempotencyKey: retryKey });
  await createTipCheckoutSession({ ...attempt, idempotencyKey: retryKey });
  await createTipCheckoutSession({ ...attempt, amount: 12.5, idempotencyKey: retryKey });
  await createTipCheckoutSession({ ...attempt });
  check(seen.length === 4 && seen[0].key && seen[0].key === seen[1].key, "I6", "the retry of one attempt sends Stripe the same idempotency key");
  check(seen[2].key && seen[2].key !== seen[0].key && seen[2].cents === 1250, "I7", "a changed amount is a different attempt (different key, €12.50 charged as 1250 cents)");
  check(seen[3].key === undefined, "I8", "no guest key: no idempotency key sent (unchanged behaviour)");
  check(seen[0].cents === 1000, "I9", "amount sent to Stripe unchanged (1000 cents for €10)");
  __setCheckoutSessionsCreateFnForTests(null);

  // ── A: availability uses the checkout gates ───────────────────────────────────────────────────
  __resetGuestTipAvailabilityCacheForTests();
  const notReady = await createVenue("n", { ready: false });
  const inactive = await createVenue("i", { employeeActive: false });
  const a1 = await checkGuestTipAvailability(ready.employeeId, ready.businessId);
  check(a1.acceptingTips === true, "A1", "ready venue + active staff → accepting tips");
  const a2 = await checkGuestTipAvailability(notReady.employeeId, notReady.businessId);
  check(a2.acceptingTips === false && a2.reason === "venue", "A2", `venue without payments → not accepting, reason venue (${JSON.stringify(a2)})`);
  const a3 = await checkGuestTipAvailability(inactive.employeeId, inactive.businessId);
  check(a3.acceptingTips === false && a3.reason === "staff", "A3", `inactive staff member → not accepting, reason staff (${JSON.stringify(a3)})`);
  const a4 = await checkGuestTipAvailability(ready.employeeId, notReady.businessId);
  check(a4.acceptingTips === false && a4.reason === "staff", "A4", "staff member paired with another venue → not accepting (no cross-venue tips)");
  const a5 = await checkGuestTipAvailability("does-not-exist", ready.businessId);
  check(a5.acceptingTips === false && a5.reason === "staff", "A5", "unknown staff member → not accepting");
  check(Object.keys(a2).sort().join(",") === "acceptingTips,reason", "A6", "answer carries no internal Connect fields");
  // The gate and checkout agree: checkout refuses the not-ready venue too.
  let refused = false;
  try {
    await createTipCheckoutSession({ amount: 5, employeeId: notReady.employeeId, businessId: notReady.businessId });
  } catch {
    refused = true;
  }
  check(refused, "A7", "checkout refuses exactly where availability said no (same gates)");

  // ── S: abuse resistance — made-up ids never cause Stripe traffic; venue answers are cached ──────
  // A venue whose account is stored but not ready is the one case where the venue gate calls Stripe.
  const pending = await createVenue("p");
  await prisma.business.update({
    where: { id: pending.businessId },
    data: { stripeConnectStatus: StripeConnectStatus.pending, stripeChargesEnabled: false, stripePayoutsEnabled: false },
  });
  __resetGuestTipAvailabilityCacheForTests();
  let stripeRequests = 0;
  const stripe = getStripeClient();
  const onRequest = () => {
    stripeRequests += 1;
  };
  stripe.on("request", onRequest);
  try {
    for (let i = 0; i < 6; i++) {
      const r = await checkGuestTipAvailability(`junkstaff${i}xxxxxxxxxxxxxx`, pending.businessId);
      check(r.acceptingTips === false && r.reason === "staff", "S1", `made-up staff id #${i + 1} at a real venue → "staff", answered from the database`);
    }
    await checkGuestTipAvailability(ready.employeeId, pending.businessId);
    check(stripeRequests === 0, "S2", `made-up or mismatched staff ids caused no Stripe requests (got ${stripeRequests})`);
    const p1 = await checkGuestTipAvailability(pending.employeeId, pending.businessId);
    const afterFirst = stripeRequests;
    const p2 = await checkGuestTipAvailability(pending.employeeId, pending.businessId);
    check(p1.acceptingTips === false && p1.reason === "venue" && p2.acceptingTips === false, "S3", "venue not ready → venue (fails closed when Stripe cannot be reached)");
    // One refresh may show as several requests: the Stripe SDK retries failed connections itself.
    check(stripeRequests === afterFirst, "S4", `real staff + not-ready venue: one refresh, the repeat is answered from the venue cache (${afterFirst} request(s) incl. SDK retries, then +${stripeRequests - afterFirst})`);
  } finally {
    stripe.off("request", onRequest);
  }
} catch (err) {
  results.push({ id: "CRASH", pass: false, detail: String((err as Error)?.stack ?? err).slice(0, 400) });
} finally {
  __setCheckoutSessionsCreateFnForTests(null);
  await cleanup();
  await prisma.$disconnect();
}

const failed = results.filter((r) => !r.pass);
for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"} [${r.id}] ${r.detail}`);
console.log(`\nguest-tip-availability-idempotency: ${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
