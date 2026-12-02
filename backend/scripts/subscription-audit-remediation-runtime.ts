/**
 * Subscription audit remediation (2026-12-02):
 *   F1 sponsored grants vs the internal Basic row every signup receives (precedence + checkout guard);
 *   F3 Basic managers' stats must not carry Pro-only per-employee data (guest ratings, monthly goals).
 * Disposable database only, synthetic accounts. Stripe is never contacted.
 * Run: node scripts/safe-test.mjs test:subscription-audit-remediation
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import express from "express";
import { SponsoredAccessStatus, SubscriptionPlanKey, SubscriptionStatus, BillingCycle } from "@prisma/client";

if (process.env.CARETIP_TEST_ISOLATION !== "1") throw new Error("disposable database only (run through safe-test)");
delete process.env.REDIS_URL;
console.info = () => {};

const { prisma } = await import("../src/prisma.js");
const { provisionInternalBasicSubscription } = await import("../src/services/subscription.service.js");
const { resolveSubscriptionEntitlements, hasFeature, maskProOnlyEmployeeStats } = await import(
  "../src/services/subscriptionEntitlement.service.js"
);
const { createSponsoredAccessGrant, revokeSponsoredAccessGrant } = await import("../src/services/sponsoredAccess.service.js");
const { assertSelfServeBillingCheckoutAllowed } = await import("../src/services/billingCheckoutGuard.service.js");
const { createLocationForBusinessUser } = await import("../src/services/locations.service.js");
const { issueRefreshToken } = await import("../src/services/refreshToken.service.js");
const { authResultForUserId } = await import("../src/services/auth.service.js");
const { default: businessRoutes } = await import("../src/routes/business.routes.js");

const rnd = () => Math.random().toString(36).slice(2, 10);
let count = 0;
const failures: string[] = [];
async function test(name: string, fn: () => Promise<void>) {
  count++;
  try {
    await fn();
    process.stdout.write(`PASS ${name}\n`);
  } catch (err) {
    failures.push(name);
    process.stdout.write(`FAIL ${name}: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

/** A normal signup: manager + business + the internal Basic row every signup path provisions. */
async function signup(tag: string, opts: { internalBasic?: boolean } = {}) {
  const user = await prisma.user.create({
    data: {
      email: `${tag}-${rnd()}@runtime.invalid`, passwordHash: "x", role: "MANAGER", emailVerified: true,
      hasCompletedOnboarding: true, onboardingCompletedAt: new Date(),
      business: { create: { name: `${tag} ${rnd()}`, slug: `${tag}-${rnd()}`, verificationStatus: "verified", kycVerificationStatus: "verified", onboardingVerificationStatus: "approved" } },
    },
    include: { business: true },
  });
  if (opts.internalBasic !== false) await provisionInternalBasicSubscription(user.business!.id);
  return { userId: user.id, businessId: user.business!.id };
}
const sponsor = (businessId: string, profile?: "starter" | "business" | "enterprise", expiresAt?: Date) =>
  createSponsoredAccessGrant({
    businessId,
    programmeKey: "freelancer_support",
    capabilityProfileKey: profile ?? null,
    activate: true,
    expiresAt: expiresAt ?? new Date(Date.now() + 30 * 86_400_000),
  });
async function setPaid(businessId: string, planKey: SubscriptionPlanKey, status: SubscriptionStatus = SubscriptionStatus.active, ended = false) {
  await prisma.subscription.update({
    where: { businessId },
    data: {
      planKey, status, billingCycle: BillingCycle.monthly,
      stripeSubscriptionId: `sub_${rnd()}`, stripeCustomerId: `cus_${rnd()}`,
      currentPeriodEnd: new Date(Date.now() + (ended ? -86_400_000 : 30 * 86_400_000)),
      ...(ended ? { canceledAt: new Date(Date.now() - 2 * 86_400_000), cancellationEffective: new Date(Date.now() - 86_400_000) } : {}),
    },
  });
}
async function checkoutBlockedReason(businessId: string): Promise<string | null> {
  try {
    await assertSelfServeBillingCheckoutAllowed(businessId);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

// ── F1: sponsored precedence ──
await test("F1.1 normal business (internal Basic row) + active sponsored grant → sponsored Pro", async () => {
  const b = await signup("spons");
  assert.equal((await resolveSubscriptionEntitlements(b.businessId)).subscriptionTier, "basic");
  await sponsor(b.businessId);
  const e = await resolveSubscriptionEntitlements(b.businessId);
  assert.equal(e.accessSource, "sponsored");
  assert.equal(e.subscriptionTier, "premium");
  assert.ok(e.capabilities.includes("locationQr") && e.capabilities.includes("tableQr"), "Pro capabilities");
  assert.equal(e.limits.maxActiveEmployees, null, "unlimited team");
  assert.equal(await hasFeature(b.businessId, "advancedAnalytics"), true);
  // Already Pro through the sponsor: a paid checkout stays blocked (nothing to buy).
  assert.match((await checkoutBlockedReason(b.businessId)) ?? "", /sponsored access/i);
  const loc = await createLocationForBusinessUser(b.userId, "Sponsored venue");
  assert.ok(loc.id, "sponsored Pro can create a location");
});

await test("F1.2 starter-profile sponsorship (Basic level) is not blocked from buying Pro", async () => {
  const b = await signup("starter");
  await sponsor(b.businessId, "starter");
  const e = await resolveSubscriptionEntitlements(b.businessId);
  assert.equal(e.accessSource, "sponsored");
  assert.equal(e.subscriptionTier, "basic");
  assert.equal(e.capabilities.includes("locationQr"), false, "starter sponsorship stays Basic-level");
  const reason = await checkoutBlockedReason(b.businessId);
  assert.ok(!reason || !/sponsored access/i.test(reason), `starter sponsorship must not block checkout: ${reason}`);
});

await test("F1.3 expired sponsored grant gives no access and is marked expired; business falls back to Basic", async () => {
  const b = await signup("expired");
  const g = await sponsor(b.businessId, undefined, new Date(Date.now() + 60_000));
  await prisma.sponsoredAccessGrant.update({ where: { id: g.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
  const e = await resolveSubscriptionEntitlements(b.businessId);
  assert.equal(e.accessSource, "subscription");
  assert.equal(e.subscriptionTier, "basic");
  assert.equal(e.capabilities.includes("locationQr"), false);
  assert.equal((await prisma.sponsoredAccessGrant.findUnique({ where: { id: g.id } }))?.status, SponsoredAccessStatus.expired);
  assert.equal(await checkoutBlockedReason(b.businessId), null, "expired grant no longer blocks checkout");
});

await test("F1.4 revoked sponsored grant gives no access", async () => {
  const b = await signup("revoked");
  const g = await sponsor(b.businessId);
  await revokeSponsoredAccessGrant(g.id);
  const e = await resolveSubscriptionEntitlements(b.businessId);
  assert.equal(e.accessSource, "subscription");
  assert.equal(e.subscriptionTier, "basic");
});

await test("F1.5 paid Stripe Pro keeps precedence over a sponsored grant (never downgraded by it)", async () => {
  const b = await signup("paid");
  await setPaid(b.businessId, SubscriptionPlanKey.premium);
  await sponsor(b.businessId, "starter");
  const e = await resolveSubscriptionEntitlements(b.businessId);
  assert.equal(e.accessSource, "subscription");
  assert.equal(e.subscriptionTier, "premium");
  assert.equal(e.status, "active");
});

await test("F1.6 Enterprise (paid / assigned) keeps precedence over a Pro sponsorship", async () => {
  const b = await signup("ent");
  await setPaid(b.businessId, SubscriptionPlanKey.enterprise);
  await sponsor(b.businessId, "business");
  const e = await resolveSubscriptionEntitlements(b.businessId);
  assert.equal(e.accessSource, "subscription");
  assert.equal(e.subscriptionTier, "enterprise");
});

await test("F1.7 ended paid subscription + active sponsorship → sponsorship applies; ended without one → Basic is not restored", async () => {
  const b = await signup("ended");
  await setPaid(b.businessId, SubscriptionPlanKey.premium, SubscriptionStatus.canceled, true);
  assert.equal((await resolveSubscriptionEntitlements(b.businessId)).hasActiveEntitlements, false, "ended paid plan grants nothing");
  await sponsor(b.businessId);
  const e = await resolveSubscriptionEntitlements(b.businessId);
  assert.equal(e.accessSource, "sponsored");
  assert.equal(e.subscriptionTier, "premium");
});

await test("F1.8 a sponsored grant only ever applies to its own business", async () => {
  const a = await signup("owner");
  const other = await signup("other");
  await sponsor(a.businessId);
  assert.equal((await resolveSubscriptionEntitlements(a.businessId)).accessSource, "sponsored");
  const e = await resolveSubscriptionEntitlements(other.businessId);
  assert.equal(e.accessSource, "subscription");
  assert.equal(e.subscriptionTier, "basic");
  assert.equal(await checkoutBlockedReason(other.businessId), null, "other business is not blocked by A's grant");
});

await test("F1.9 business without any subscription row + sponsorship still resolves (unchanged path)", async () => {
  const b = await signup("norow", { internalBasic: false });
  await sponsor(b.businessId);
  const e = await resolveSubscriptionEntitlements(b.businessId);
  assert.equal(e.accessSource, "sponsored");
  assert.equal(e.subscriptionTier, "premium");
});

await test("F1.10 plain Basic (no grant) and no-plan businesses are unchanged", async () => {
  const b = await signup("plain");
  const e = await resolveSubscriptionEntitlements(b.businessId);
  assert.deepEqual([e.accessSource, e.subscriptionTier, e.limits.maxLocations, e.limits.maxActiveEmployees], ["subscription", "basic", 0, 10]);
  const none = await signup("none", { internalBasic: false });
  const n = await resolveSubscriptionEntitlements(none.businessId);
  assert.deepEqual([n.accessSource, n.hasActiveEntitlements], ["none", false]);
});

// ── F3: Basic stats masking ──
const app = express();
app.use(express.json());
app.use("/api/business", businessRoutes);
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
async function token(userId: string) {
  const rt = await issueRefreshToken(userId);
  return (await authResultForUserId(userId, { refreshSessionId: rt.id })).token as string;
}
async function stats(userId: string, scope: string) {
  const r = await fetch(`${base}/api/business/stats?scope=${scope}`, {
    headers: { authorization: `Bearer ${await token(userId)}`, "x-caretip-client": "1" },
  });
  return { status: r.status, json: (await r.json()) as Record<string, unknown> };
}
async function ratedVenue(tag: string) {
  const b = await signup(tag);
  const e = await prisma.employee.create({
    data: { name: "Rated Staff", jobTitle: "Waiter", businessId: b.businessId, slug: `r-${rnd()}`, monthlyGoal: 250 },
  });
  const tx = await prisma.transaction.create({ data: { amount: 7, businessId: b.businessId, employeeId: e.id, status: "success" } });
  await prisma.tipFeedback.create({ data: { transactionId: tx.id, businessId: b.businessId, employeeId: e.id, rating: 4, comment: "synthetic" } as never });
  return { ...b, employeeId: e.id };
}
const rowOf = (json: Record<string, unknown>, id: string) =>
  ((json.employees as Array<Record<string, unknown>> | undefined) ?? []).find((x) => x.id === id);

await test("F3.1 Basic roster: guest rating and monthly goal are not exposed; tip totals still are", async () => {
  const v = await ratedVenue("basicstats");
  const r = await stats(v.userId, "roster");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const row = rowOf(r.json, v.employeeId);
  assert.ok(row, "employee present");
  assert.equal(row!.rating, null, "rating masked");
  assert.equal(row!.monthlyGoal, null, "monthly goal masked");
  assert.equal(Number(row!.tipsTotal), 7, "tip total kept (Basic tip management)");
  assert.equal(Number(row!.tipCount), 1);
  const again = await stats(v.userId, "roster");
  assert.equal(rowOf(again.json, v.employeeId)!.rating, null, "cached response is masked too");
});

await test("F3.2 Basic is still refused Pro analytics scopes", async () => {
  const v = await signup("basicscope");
  for (const scope of ["analytics", "full"]) {
    const r = await stats(v.userId, scope);
    assert.equal(r.status, 403, `${scope}: ${JSON.stringify(r.json)}`);
  }
});

await test("F3.3 Pro and Enterprise keep rating and monthly goal", async () => {
  for (const plan of [SubscriptionPlanKey.premium, SubscriptionPlanKey.enterprise]) {
    const v = await ratedVenue(`pro-${plan}`);
    await setPaid(v.businessId, plan);
    const r = await stats(v.userId, "roster");
    const row = rowOf(r.json, v.employeeId);
    assert.equal(row?.rating, 4, `${plan} rating`);
    assert.equal(Number(row?.monthlyGoal), 250, `${plan} monthly goal`);
  }
});

await test("F3.4 sponsored Pro (normal business) sees Pro stats after the F1 fix", async () => {
  const v = await ratedVenue("sponsstats");
  await sponsor(v.businessId);
  const row = rowOf((await stats(v.userId, "roster")).json, v.employeeId);
  assert.equal(row?.rating, 4);
});

await test("F3.5 mask helper never mutates the shared (cached) stats object", async () => {
  const src = { employees: [{ id: "e1", rating: 5, monthlyGoal: 100, tipsTotal: 9 }], employeeGoals: [{ id: "g" }], operationalPulse: { goalsTracked: 3, goalsOnTrackOrBetter: 2, tipsToday: 1 } };
  const masked = maskProOnlyEmployeeStats(src, ["tipManagement"]);
  assert.deepEqual(masked, { employees: [{ id: "e1", rating: null, monthlyGoal: null, tipsTotal: 9 }], employeeGoals: [], operationalPulse: { goalsTracked: 0, goalsOnTrackOrBetter: 0, tipsToday: 1 } });
  assert.equal(src.employees[0].rating, 5, "source untouched");
  assert.equal(maskProOnlyEmployeeStats(src, ["customerFeedback", "employeeGoals"]), src, "nothing to mask → same object");
});

server.close();
await prisma.$disconnect();
console.log(failures.length ? `\n${failures.length} of ${count} failed` : `\nsubscription-audit-remediation: ok (${count} checks)`);
process.exit(failures.length ? 1 : 0);
