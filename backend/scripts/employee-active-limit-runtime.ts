/**
 * Basic plan: at most 10 occupied employee slots (Fanny, 2026-12-02). A slot = Employee with
 * isDeleted = false AND isActive = true (pending invitations count). Deactivate / remove frees it;
 * reactivation takes it again. Pro / Enterprise are unlimited. teamManagement is enforced server-side.
 * Disposable database only, synthetic fixtures. Run: node scripts/safe-test.mjs test:employee-active-limit
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import bcrypt from "bcrypt";
import express from "express";
import { BillingCycle, SponsoredAccessStatus, SubscriptionPlanKey, SubscriptionStatus } from "@prisma/client";

if (process.env.CARETIP_TEST_ISOLATION !== "1") throw new Error("disposable database only (run through safe-test)");
delete process.env.REDIS_URL;
console.info = () => {};

const { prisma } = await import("../src/prisma.js");
const { default: employeeRoutes } = await import("../src/routes/employee.routes.js");
const { default: businessRoutes } = await import("../src/routes/business.routes.js");
const { default: authRoutes } = await import("../src/routes/auth.routes.js");
const { issueRefreshToken } = await import("../src/services/refreshToken.service.js");
const { authResultForUserId, signImpersonationToken } = await import("../src/services/auth.service.js");
const { provisionInternalBasicSubscription } = await import("../src/services/subscription.service.js");
const { getPlanLimitsForTier } = await import("../src/config/subscriptionCapabilities.js");
const { countOccupiedEmployeeSlots, getEmployeeSlotUsage } = await import("../src/services/subscriptionEntitlement.service.js");
const { registerEmployeeWithInvite, createEmployeeInviteForManager, InviteTeamUnavailableError } = await import(
  "../src/services/employeeInvite.service.js"
);
const { resolveFacebookOAuthAuthCompleteError } = await import("../src/lib/facebookOAuthRedirectCompleteErrors.js");

const app = express();
app.use(express.json());
app.use("/api/employees", employeeRoutes);
app.use("/api/business", businessRoutes);
app.use("/api/auth", authRoutes);
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const rnd = () => Math.random().toString(36).slice(2, 10);
const PW = "Limit-Synthetic-Pw-1!";
const HASH = await bcrypt.hash(PW, 4);
async function token(userId: string) {
  const rt = await issueRefreshToken(userId);
  return (await authResultForUserId(userId, { refreshSessionId: rt.id })).token as string;
}
async function call(method: string, path: string, tok: string | null, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json", "x-caretip-client": "1", origin: "http://localhost:5173" };
  if (tok) headers.authorization = `Bearer ${tok}`;
  const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(await r.text()); } catch { /* empty */ }
  return { status: r.status, json };
}

type Plan = "basic" | "premium" | "enterprise" | "none";
async function venue(plan: Plan) {
  const manager = await prisma.user.create({
    data: {
      email: `lim-mgr-${rnd()}@runtime.invalid`, passwordHash: HASH, role: "MANAGER", emailVerified: true,
      hasCompletedOnboarding: true, onboardingCompletedAt: new Date(),
      business: { create: { name: `Limit ${plan} ${rnd()}`, slug: `lim-${rnd()}`, verificationStatus: "verified", kycVerificationStatus: "verified", onboardingVerificationStatus: "approved" } },
    },
    include: { business: true },
  });
  const businessId = manager.business!.id;
  if (plan === "basic") await provisionInternalBasicSubscription(businessId);
  else if (plan !== "none") await prisma.subscription.create({ data: { businessId, planKey: SubscriptionPlanKey[plan], status: SubscriptionStatus.active, billingCycle: BillingCycle.monthly } });
  return { businessId, manager, tok: await token(manager.id) };
}
/** Seed staff directly (fast): `active` activated, `pending` invited, `off` deactivated, `removed` soft-deleted. */
async function seed(businessId: string, counts: { active?: number; pending?: number; off?: number; removed?: number }) {
  const rows: Array<{ id: string; userId: string | null }> = [];
  const make = async (kind: "active" | "pending" | "off" | "removed") => {
    const u = await prisma.user.create({ data: { email: `lim-emp-${rnd()}${rnd()}@runtime.invalid`, passwordHash: HASH, role: "EMPLOYEE", emailVerified: kind !== "pending", isActive: kind === "active" || kind === "pending" } });
    const e = await prisma.employee.create({
      data: {
        name: `Staff ${kind}`, jobTitle: "Server", businessId, userId: u.id,
        activationStatus: kind === "pending" ? "pending_activation" : "active",
        isActive: kind === "active" || kind === "pending",
        isDeleted: kind === "removed", deletedAt: kind === "removed" ? new Date() : null,
      },
    });
    rows.push({ id: e.id, userId: u.id });
  };
  for (const [kind, n] of Object.entries(counts) as Array<["active" | "pending" | "off" | "removed", number]>) {
    for (let i = 0; i < n; i++) await make(kind);
  }
  return rows;
}
const add = (v: { tok: string }, tok = v.tok) =>
  call("POST", "/api/employees", tok, { name: "New Hire", email: `lim-new-${rnd()}${rnd()}@runtime.invalid`, role: "Server" });
const occupied = (businessId: string) => countOccupiedEmployeeSlots(businessId);
function assertLimit(r: { status: number; json: Record<string, unknown> }, occ: number, label: string) {
  assert.equal(r.status, 403, `${label}: ${JSON.stringify(r.json)}`);
  assert.equal(r.json.code, "PLAN_LIMIT_EXCEEDED", label);
  assert.equal(r.json.resource, "employees", label);
  assert.equal(r.json.limit, 10, label);
  assert.equal(r.json.occupied, occ, label);
  assert.equal(r.json.requiredTier, "premium", label);
}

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

await test("1. plan limits: Basic 10 active employees, Pro / Enterprise unlimited", async () => {
  assert.equal(getPlanLimitsForTier("basic").maxActiveEmployees, 10);
  assert.equal(getPlanLimitsForTier("premium").maxActiveEmployees, null);
  assert.equal(getPlanLimitsForTier("enterprise").maxActiveEmployees, null);
  assert.equal(getPlanLimitsForTier(null).maxActiveEmployees, 0);
});

await test("2. Basic with 0 → add works; slot counting ignores deactivated and removed staff", async () => {
  const v = await venue("basic");
  await seed(v.businessId, { off: 3, removed: 4 });
  assert.equal(await occupied(v.businessId), 0);
  assert.equal((await add(v)).status, 201);
  assert.equal(await occupied(v.businessId), 1);
});

await test("3. Basic with 9 (pending invites count) → 10th allowed, 11th refused with PLAN_LIMIT_EXCEEDED", async () => {
  const v = await venue("basic");
  await seed(v.businessId, { active: 7, pending: 2, off: 2, removed: 2 });
  assert.equal(await occupied(v.businessId), 9);
  assert.equal((await add(v)).status, 201, "10th");
  assertLimit(await add(v), 10, "11th");
  assert.equal(await occupied(v.businessId), 10);
  const usage = await getEmployeeSlotUsage(v.businessId);
  assert.deepEqual(usage, { occupied: 10, limit: 10, remaining: 0 });
});

await test("4. deactivate → replacement allowed; remove → replacement allowed; cancel pending invite → slot freed", async () => {
  const v = await venue("basic");
  const rows = await seed(v.businessId, { active: 9, pending: 1 });
  assertLimit(await add(v), 10, "full");
  assert.equal((await call("PATCH", `/api/employees/${rows[0]!.id}/status`, v.tok, { isActive: false })).status, 200, "deactivate");
  assert.equal((await add(v)).status, 201, "replacement after deactivation");
  assert.equal((await call("DELETE", `/api/employees/${rows[1]!.id}`, v.tok)).status, 200, "remove");
  assert.equal((await add(v)).status, 201, "replacement after removal");
  const pending = rows[9]!;
  assert.equal((await call("DELETE", `/api/employees/${pending.id}`, v.tok)).status, 200, "cancel pending invite");
  assert.equal(await occupied(v.businessId), 9, "pending cancellation freed its slot");
  assert.equal((await add(v)).status, 201);
  assert.equal(await occupied(v.businessId), 10);
});

await test("5. reactivation at 10 refused (status switch AND general edit); below the limit it works", async () => {
  const v = await venue("basic");
  const rows = await seed(v.businessId, { active: 10, off: 2 });
  const off = rows[10]!;
  assertLimit(await call("PATCH", `/api/employees/${off.id}/status`, v.tok, { isActive: true }), 10, "status switch");
  assertLimit(await call("PATCH", `/api/employees/${off.id}`, v.tok, { isActive: true }), 10, "general edit");
  const row = await prisma.employee.findUniqueOrThrow({ where: { id: off.id }, include: { user: true } });
  assert.equal(row.isActive, false, "still off");
  assert.equal(row.user?.isActive, false, "login still revoked");
  // Edits that do not reactivate are unaffected at the limit.
  assert.equal((await call("PATCH", `/api/employees/${off.id}`, v.tok, { name: "Renamed" })).status, 200);
  assert.equal((await call("PATCH", `/api/employees/${rows[0]!.id}/status`, v.tok, { isActive: false })).status, 200);
  assert.equal((await call("PATCH", `/api/employees/${off.id}/status`, v.tok, { isActive: true })).status, 200, "reactivation within capacity");
  assert.equal(await occupied(v.businessId), 10);
});

await test("6. bug fix: a removed employee cannot be switched back on (no access restored)", async () => {
  const v = await venue("basic");
  const [gone] = await seed(v.businessId, { removed: 1 });
  const r = await call("PATCH", `/api/employees/${gone!.id}/status`, v.tok, { isActive: true });
  assert.equal(r.status, 404, JSON.stringify(r.json));
  const row = await prisma.employee.findUniqueOrThrow({ where: { id: gone!.id }, include: { user: true } });
  assert.equal(row.isActive, false);
  assert.equal(row.isDeleted, true);
  assert.equal(row.user?.isActive, false, "login not restored");
});

await test("7. invite code: generation refused at the limit; validate reports acceptingMembers=false", async () => {
  const v = await venue("basic");
  await seed(v.businessId, { active: 9 });
  const gen = await call("POST", "/api/business/generate-invite", v.tok);
  assert.equal(gen.status, 200, JSON.stringify(gen.json));
  const code = gen.json.inviteCode as string;
  const ok = await call("GET", `/api/business/invite/validate?code=${code}`, null);
  assert.equal(ok.json.acceptingMembers, true);
  await seed(v.businessId, { pending: 1 });
  assertLimit(await call("POST", "/api/business/generate-invite", v.tok), 10, "generate at limit");
  const full = await call("GET", `/api/business/invite/validate?code=${code}`, null);
  assert.equal(full.status, 200);
  assert.equal(full.json.acceptingMembers, false);
});

await test("8. password invite registration: allowed below the limit, refused at it with nothing left behind", async () => {
  const v = await venue("basic");
  await seed(v.businessId, { active: 9 });
  const { inviteCode } = await createEmployeeInviteForManager(v.manager.id);
  const email1 = `lim-reg-${rnd()}@runtime.invalid`;
  const r1 = await call("POST", "/api/auth/register", null, { email: email1, password: PW, name: "Joiner One", role: "employee", inviteCode });
  assert.equal(r1.status, 201, JSON.stringify(r1.json));
  assert.equal(await occupied(v.businessId), 10, "the pending sign-up holds a slot");
  const email2 = `lim-reg-${rnd()}@runtime.invalid`;
  const r2 = await call("POST", "/api/auth/register", null, { email: email2, password: PW, name: "Joiner Two", role: "employee", inviteCode });
  assert.equal(r2.status, 409, JSON.stringify(r2.json));
  assert.equal(r2.json.code, "INVITE_TEAM_UNAVAILABLE");
  assert.ok(!/basic|pro|plan|upgrade/i.test(String(r2.json.message)), "no plan details for the invitee");
  assert.equal(await prisma.user.count({ where: { email: email2 } }), 0, "no user");
  assert.equal(await prisma.employeeInviteRedemption.count({ where: { inviteeEmail: email2 } }), 0, "no redemption");
  assert.equal(await occupied(v.businessId), 10);
});

for (const provider of ["google", "facebook"] as const) {
  await test(`9. ${provider} invite registration: refused at the limit, atomic (no user / employee / redemption)`, async () => {
    const v = await venue("basic");
    await seed(v.businessId, { active: 9 });
    // Code handed out while a place was free; the team fills up before the invitee signs up.
    const code = (await createEmployeeInviteForManager(v.manager.id)).inviteCode;
    await seed(v.businessId, { active: 1 });
    const email = `lim-oauth-${provider}-${rnd()}@runtime.invalid`;
    await assert.rejects(
      registerEmployeeWithInvite({
        inviteCode: code, email, name: "OAuth Joiner", passwordHash: null, emailVerified: true, preferredLocale: null,
        oauthProvider: provider, oauthSubject: `sub-${rnd()}`, oauthDisplayName: "OAuth Joiner",
        activationStatus: "active", registrationChannel: "oauth",
      }),
      (err: unknown) => err instanceof InviteTeamUnavailableError,
    );
    assert.equal(await prisma.user.count({ where: { email } }), 0);
    assert.equal(await prisma.employeeInviteRedemption.count({ where: { inviteeEmail: email } }), 0);
    assert.equal(await occupied(v.businessId), 10);
    if (provider === "facebook") {
      assert.equal(resolveFacebookOAuthAuthCompleteError(new InviteTeamUnavailableError()), "team_unavailable");
    }
  });
}

await test("10. concurrency: at 9, two simultaneous adds → exactly one succeeds; 8 at once from 5 → ends at 10", async () => {
  const v = await venue("basic");
  await seed(v.businessId, { active: 9 });
  const pair = await Promise.all([add(v), add(v)]);
  assert.deepEqual(pair.map((r) => r.status).sort(), [201, 403], JSON.stringify(pair.map((r) => r.json)));
  assert.equal(await occupied(v.businessId), 10);
  const w = await venue("basic");
  await seed(w.businessId, { active: 5 });
  const burst = await Promise.all(Array.from({ length: 8 }, () => add(w)));
  assert.equal(burst.filter((r) => r.status === 201).length, 5, JSON.stringify(burst.map((r) => r.status)));
  assert.equal(await occupied(w.businessId), 10);
});

await test("11. concurrency: two simultaneous invite registrations at 9 → exactly one joins", async () => {
  const v = await venue("basic");
  await seed(v.businessId, { active: 9 });
  const { inviteCode } = await createEmployeeInviteForManager(v.manager.id);
  const reg = (i: number) =>
    registerEmployeeWithInvite({
      inviteCode, email: `lim-race-${i}-${rnd()}@runtime.invalid`, name: `Race ${i}`, passwordHash: HASH, emailVerified: false,
      preferredLocale: null, activationStatus: "pending_verification", registrationChannel: "password",
    });
  const out = await Promise.allSettled([reg(1), reg(2), reg(3)]);
  assert.equal(out.filter((o) => o.status === "fulfilled").length, 1, JSON.stringify(out.map((o) => o.status)));
  assert.ok(out.filter((o) => o.status === "rejected").every((o) => (o as PromiseRejectedResult).reason instanceof InviteTeamUnavailableError));
  assert.equal(await occupied(v.businessId), 10);
});

for (const plan of ["premium", "enterprise"] as const) {
  await test(`12. ${plan}: 25+ active employees, adding and reactivating still work`, async () => {
    const v = await venue(plan);
    const rows = await seed(v.businessId, { active: 25, off: 1 });
    assert.equal((await add(v)).status, 201);
    assert.equal((await call("PATCH", `/api/employees/${rows[25]!.id}/status`, v.tok, { isActive: true })).status, 200);
    assert.equal(await occupied(v.businessId), 27);
    assert.equal((await getEmployeeSlotUsage(v.businessId)).limit, null);
  });
}

await test("13. sponsored: business profile unlimited; starter profile limited to 10", async () => {
  const biz = await venue("none");
  await prisma.sponsoredAccessGrant.create({ data: { businessId: biz.businessId, programmeKey: "freelancer_support", status: SponsoredAccessStatus.active, approvedAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000) } });
  await seed(biz.businessId, { active: 12 });
  assert.equal((await add(biz)).status, 201, "business profile: unlimited");
  const starter = await venue("none");
  await prisma.sponsoredAccessGrant.create({ data: { businessId: starter.businessId, programmeKey: "freelancer_support", capabilityProfileKey: "starter", status: SponsoredAccessStatus.active, approvedAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000) } });
  await seed(starter.businessId, { active: 10 });
  assertLimit(await add(starter), 10, "starter profile");
});

await test("14. Pro → Basic downgrade with 15: nobody switched off; grows only once below 10", async () => {
  const v = await venue("premium");
  const rows = await seed(v.businessId, { active: 15 });
  await prisma.subscription.update({ where: { businessId: v.businessId }, data: { planKey: "basic" } });
  assert.equal(await occupied(v.businessId), 15, "all 15 kept");
  assertLimit(await add(v), 15, "add while over");
  for (let i = 0; i < 5; i++) {
    assert.equal((await call("PATCH", `/api/employees/${rows[i]!.id}/status`, v.tok, { isActive: false })).status, 200, "deactivate allowed");
  }
  assertLimit(await call("PATCH", `/api/employees/${rows[0]!.id}/status`, v.tok, { isActive: true }), 10, "reactivate at 10");
  assert.equal((await call("DELETE", `/api/employees/${rows[5]!.id}`, v.tok)).status, 200, "remove allowed");
  assert.equal((await add(v)).status, 201, "below the limit again");
  assert.equal(await occupied(v.businessId), 10);
});

await test("15. teamManagement enforced server-side: no subscription → add / invite / reactivate refused", async () => {
  const v = await venue("none");
  const [off] = await seed(v.businessId, { off: 1 });
  const r = await add(v);
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.equal(r.json.code, "SUBSCRIPTION_REQUIRED");
  assert.equal((await call("POST", "/api/business/generate-invite", v.tok)).json.code, "SUBSCRIPTION_REQUIRED");
  assert.equal((await call("PATCH", `/api/employees/${off!.id}/status`, v.tok, { isActive: true })).json.code, "SUBSCRIPTION_REQUIRED");
  // Shrinking the team stays possible without a subscription.
  assert.equal((await call("DELETE", `/api/employees/${off!.id}`, v.tok)).status, 200);
});

await test("16. cross-business isolation: a full team does not limit another; no cross-tenant reactivation", async () => {
  const a = await venue("basic");
  const b = await venue("basic");
  await seed(a.businessId, { active: 10 });
  const [bOff] = await seed(b.businessId, { active: 3, off: 1 }).then((rows) => [rows[3]]);
  assert.equal((await add(b)).status, 201, "B unaffected by A");
  const cross = await call("PATCH", `/api/employees/${bOff!.id}/status`, a.tok, { isActive: true });
  assert.equal(cross.status, 404);
  assert.equal(await occupied(a.businessId), 10);
  assert.equal(await occupied(b.businessId), 4);
});

await test("17. impersonation: support acting as a full Basic business is held to the limit", async () => {
  const v = await venue("basic");
  await seed(v.businessId, { active: 10 });
  const admin = await prisma.user.create({ data: { email: `lim-admin-${rnd()}@runtime.invalid`, passwordHash: HASH, role: "SUPER_ADMIN", isPlatformAdmin: true, emailVerified: true } });
  const rt = await issueRefreshToken(v.manager.id);
  const mgr = await prisma.user.findUniqueOrThrow({ where: { id: v.manager.id }, select: { authTokenVersion: true, email: true } });
  const impTok = signImpersonationToken(v.manager.id, mgr.email, admin.id, { authTokenVersion: mgr.authTokenVersion, refreshSessionId: rt.id });
  const r = await add(v, impTok);
  assertLimit(r, 10, "impersonated add");
  assert.equal(await occupied(v.businessId), 10);
});

await test("18. history preserved: removing an employee keeps the row and their tips", async () => {
  const v = await venue("basic");
  const [emp] = await seed(v.businessId, { active: 1 });
  const tip = await prisma.transaction.create({ data: { amount: 7.5, businessId: v.businessId, employeeId: emp!.id } });
  assert.equal((await call("DELETE", `/api/employees/${emp!.id}`, v.tok)).status, 200);
  const row = await prisma.employee.findUniqueOrThrow({ where: { id: emp!.id } });
  assert.equal(row.isDeleted, true);
  assert.equal((await prisma.transaction.findUniqueOrThrow({ where: { id: tip.id } })).employeeId, emp!.id);
  assert.equal(await occupied(v.businessId), 0);
});

server.close();
await prisma.$disconnect();
console.log(failures.length ? `\n${failures.length} of ${count} failed` : `\nemployee-active-limit: ok (${count} checks)`);
process.exit(failures.length ? 1 : 0);
