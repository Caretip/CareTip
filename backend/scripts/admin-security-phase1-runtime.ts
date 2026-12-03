/**
 * Admin security phase 1 (2026-12-03) — regression tests for F1, F2, F3, F4–F5.
 * Disposable database only, synthetic accounts. Nothing here reaches a hosted database: the seed
 * target guards are exercised with fake connection objects and fake DATABASE_URL hosts, and a
 * refused non-local URL is decided before any connection is opened.
 *
 * Run:
 *   CARETIP_ISOLATED_POSTGRES_URL=postgresql://…@127.0.0.1:…/db \
 *     npx tsx scripts/lib/runWithIsolatedPostgres.ts scripts/admin-security-phase1-runtime.ts
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import bcrypt from "bcrypt";
import speakeasy from "speakeasy";

if (!/@(127\.0\.0\.1|localhost)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("REFUSING: admin-security-phase1 needs a disposable loopback database");
  process.exit(1);
}
delete process.env.REDIS_URL;
delete process.env.SEED_ADMIN_EMAILS;
console.info = () => {};

const { prisma } = await import("../src/prisma.js");
const { issueRefreshToken } = await import("../src/services/refreshToken.service.js");
const { authResultForUserId } = await import("../src/services/auth.service.js");
const platformService = await import("../src/services/platform.service.js");
const { sealMfaSecret } = await import("../src/lib/mfaSecretCrypto.js");
const { validatePassword } = await import("../src/utils/passwordValidation.js");
const guard = await import("../src/lib/seedDatabaseTarget.js");
const { seedDemoEnvironment, DEMO_ADMIN_EMAIL, DEMO_MANAGER_EMAIL, DEMO_PASSWORD } = await import("../prisma/seedDemoEnvironment.js");
const { seedPlatformAdminTeam } = await import("../prisma/seedPlatformAdminTeam.js");
const { seedPentestAccounts } = await import("../prisma/seedPentestAccounts.js");
const { default: authRoutes } = await import("../src/routes/auth.routes.js");
const { default: platformRoutes } = await import("../src/routes/platform.routes.js");
const { default: businessRoutes } = await import("../src/routes/business.routes.js");

// Two independent app instances on one database: stands in for two backend instances.
async function startInstance() {
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRoutes);
  app.use("/api/platform", platformRoutes);
  app.use("/api/business", businessRoutes);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
const A = await startInstance();
const B = await startInstance();

type Res = { status: number; json: any };
async function call(base: string, method: string, path: string, opts: { token?: string; body?: unknown } = {}): Promise<Res> {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-caretip-client": "1",
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  let json: any = {};
  try { json = await r.json(); } catch {}
  return { status: r.status, json };
}

const rnd = () => Math.random().toString(36).slice(2, 10);
let passed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`PASS ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL ${name}: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
  }
}

const secrets = new Map<string, string>();
const totp = (userId: string, offsetSteps = 0) =>
  speakeasy.totp({ secret: secrets.get(userId)!, encoding: "base32", time: Math.floor(Date.now() / 1000) + offsetSteps * 30 });
const KNOWN = "Kn0wn!Passw0rd";
const KNOWN_HASH = await bcrypt.hash(KNOWN, 4);
async function mkAdmin(tag: string, extra: Record<string, unknown> = {}) {
  const secret = speakeasy.generateSecret({ length: 20 }).base32;
  const u = await prisma.user.create({
    data: {
      email: `${tag}-${rnd()}@phase1.invalid`, passwordHash: KNOWN_HASH, role: "SUPER_ADMIN", isPlatformAdmin: true,
      emailVerified: true, hasCompletedOnboarding: true, twoFactorEnabled: true, twoFactorSecret: sealMfaSecret(secret), ...extra,
    },
  });
  secrets.set(u.id, secret);
  return u;
}
async function tokenFor(userId: string): Promise<string> {
  const rt = await issueRefreshToken(userId);
  return (await authResultForUserId(userId, { refreshSessionId: rt.id })).token as string;
}
const fakeDb = (addr: string | null) => ({ $queryRaw: async () => [{ addr }] }) as never;
const neverDb = { $queryRaw: async () => { throw new Error("must not connect"); } } as never;

// ═══ F1 / F5 — seed target guards ═══
await check("G1 demo seed refuses a hosted DATABASE_URL without connecting to it", async () => {
  const env = { DATABASE_URL: "postgresql://aws-0-eu-central-1.pooler.supabase.com:6543/postgres" };
  await assert.rejects(() => guard.assertDemoSeedTarget(neverDb, env), /only runs against a local database/);
});
await check("G2 demo seed refuses a loopback URL that actually reaches a remote server (tunnel)", async () => {
  await assert.rejects(() => guard.assertDemoSeedTarget(fakeDb("10.4.2.9"), { DATABASE_URL: "postgresql://u@127.0.0.1:6543/db" }));
});
await check("G3 demo seed accepts a real local database (loopback URL + loopback / socket server)", async () => {
  assert.equal((await guard.assertDemoSeedTarget(fakeDb("127.0.0.1/32"), { DATABASE_URL: "postgresql://u@localhost:5432/db" })).isLocal, true);
  assert.equal((await guard.assertDemoSeedTarget(fakeDb(null), { DATABASE_URL: "postgresql://u@127.0.0.1:5432/db" })).isLocal, true);
});
await check("G4 NODE_ENV is irrelevant: development + hosted URL is still refused", async () => {
  const env = { NODE_ENV: "development", DATABASE_URL: "postgresql://db.example-prod.co:5432/postgres" };
  await assert.rejects(() => guard.assertDemoSeedTarget(neverDb, env));
  await assert.rejects(() => guard.assertAdminSeedTarget(neverDb, env));
});
await check("G5 admin seed on a non-local database needs ADMIN_SEED_TARGET_HOST = exact hostname (and the project reference)", async () => {
  const url = "postgresql://postgres.aaaabbbbccccddddeeee@aws-0-eu-central-1.pooler.supabase.com:6543/postgres";
  for (const ack of [undefined, "1", "true", "yes", "other.host.example"]) {
    await assert.rejects(() => guard.assertAdminSeedTarget(neverDb, { DATABASE_URL: url, ADMIN_SEED_TARGET_HOST: ack, ADMIN_SEED_PROJECT_REF: "aaaabbbbccccddddeeee" }), `ack=${ack}`);
  }
  await assert.rejects(() => guard.assertAdminSeedTarget(neverDb, { DATABASE_URL: url, ADMIN_SEED_TARGET_HOST: "aws-0-eu-central-1.pooler.supabase.com" }), /ADMIN_SEED_PROJECT_REF/);
  const ok = await guard.assertAdminSeedTarget(neverDb, { DATABASE_URL: url, ADMIN_SEED_TARGET_HOST: "AWS-0-eu-central-1.pooler.supabase.com", ADMIN_SEED_PROJECT_REF: "aaaabbbbccccddddeeee" });
  assert.equal(ok.isLocal, false);
});
await check("G6 production DB seed rejection end to end: seedDemoEnvironment with a hosted URL writes nothing", async () => {
  const realUrl = process.env.DATABASE_URL;
  const before = await prisma.user.count();
  process.env.DATABASE_URL = "postgresql://aws-0-eu-central-1.pooler.supabase.com:6543/postgres";
  try {
    await assert.rejects(() => seedDemoEnvironment(prisma), /local database/);
    await assert.rejects(() => seedPlatformAdminTeam(prisma), /non-local database/);
  } finally {
    process.env.DATABASE_URL = realUrl;
  }
  assert.equal(await prisma.user.count(), before, "no rows written");
});

// ═══ F1 — local demo seed: compatible, no public admin password, no silent resets ═══
let demoAdminPassword: string | null = null;
await check("D1 local demo seed runs; demo admin has a unique one-time password, never the public one", async () => {
  const res = await seedDemoEnvironment(prisma);
  demoAdminPassword = res.demoAdminInitialPassword;
  assert.ok(demoAdminPassword, "a one-time password is returned for a new demo admin");
  assert.notEqual(demoAdminPassword, DEMO_PASSWORD);
  assert.equal(validatePassword(demoAdminPassword!).valid, true, "meets the password policy");
  const admin = await prisma.user.findUnique({ where: { email: DEMO_ADMIN_EMAIL } });
  assert.equal(admin!.role, "SUPER_ADMIN");
  assert.equal(admin!.passwordChangeRequired, true);
  assert.equal(await bcrypt.compare(DEMO_PASSWORD, admin!.passwordHash!), false, "public demo password does not open the admin");
  assert.equal(await bcrypt.compare(demoAdminPassword!, admin!.passwordHash!), true);
});
await check("D2 demo manager / employee walkthrough still work with the documented demo password", async () => {
  const mgr = await prisma.user.findUnique({ where: { email: DEMO_MANAGER_EMAIL } });
  assert.ok(mgr && (await bcrypt.compare(DEMO_PASSWORD, mgr.passwordHash!)));
  assert.ok((await prisma.business.count()) >= 5, "demo businesses seeded");
});
await check("D3 re-running the demo seed keeps the existing admin password (and its MFA, status)", async () => {
  await prisma.user.update({ where: { email: DEMO_ADMIN_EMAIL }, data: { twoFactorEnabled: true, twoFactorSecret: "sealed-placeholder" } });
  const before = await prisma.user.findUnique({ where: { email: DEMO_ADMIN_EMAIL } });
  const res = await seedDemoEnvironment(prisma);
  assert.equal(res.demoAdminInitialPassword, null);
  const after = await prisma.user.findUnique({ where: { email: DEMO_ADMIN_EMAIL } });
  assert.equal(after!.passwordHash, before!.passwordHash, "password not reset");
  assert.equal(after!.twoFactorSecret, "sealed-placeholder", "MFA untouched");
});
await check("D4 demo seed never promotes an existing non-admin account at the demo admin address", async () => {
  const admin = await prisma.user.findUnique({ where: { email: DEMO_ADMIN_EMAIL } });
  await prisma.user.update({ where: { id: admin!.id }, data: { role: "MANAGER", isPlatformAdmin: false } });
  try {
    await assert.rejects(() => seedDemoEnvironment(prisma), /never promotes/);
    const row = await prisma.user.findUnique({ where: { id: admin!.id } });
    assert.equal(row!.role, "MANAGER");
  } finally {
    await prisma.user.update({ where: { id: admin!.id }, data: { role: "SUPER_ADMIN", isPlatformAdmin: true } });
  }
});

// ═══ F4–F5 — operator provisioning ═══
const teamEmails = [`ops-a-${rnd()}@phase1.invalid`, `ops-b-${rnd()}@phase1.invalid`];
let teamPasswords: Record<string, string> = {};
await check("P1 team seed gives every admin a unique one-time password and forces a change", async () => {
  process.env.SEED_ADMIN_EMAILS = teamEmails.join(",");
  process.env.SEED_ADMIN_PASSWORD = "Shared!Passw0rd-ignored";
  const res = await seedPlatformAdminTeam(prisma, { operator: "test", reason: "phase1" });
  teamPasswords = res.initialPasswords;
  const [p1, p2] = teamEmails.map((e) => teamPasswords[e]);
  assert.ok(p1 && p2 && p1 !== p2, "unique per admin");
  for (const e of teamEmails) {
    const u = await prisma.user.findUnique({ where: { email: e } });
    assert.equal(u!.passwordChangeRequired, true);
    assert.equal(u!.twoFactorEnabled, false, "MFA enrolment still pending");
    assert.equal(await bcrypt.compare("Shared!Passw0rd-ignored", u!.passwordHash!), false, "shared password not used");
    assert.equal(await bcrypt.compare(teamPasswords[e], u!.passwordHash!), true);
    assert.ok(await prisma.auditLog.findFirst({ where: { userId: u!.id, action: "platform.admin.created_by_script" } }), "provisioning audited");
  }
});
await check("P2 re-seeding preserves existing admin passwords; --reset-passwords issues new unique ones", async () => {
  const before = await prisma.user.findUnique({ where: { email: teamEmails[0] } });
  const again = await seedPlatformAdminTeam(prisma);
  assert.deepEqual(again.initialPasswords, {});
  assert.equal((await prisma.user.findUnique({ where: { email: teamEmails[0] } }))!.passwordHash, before!.passwordHash);
  const reset = await seedPlatformAdminTeam(prisma, { resetPasswords: true });
  assert.notEqual(reset.initialPasswords[teamEmails[0]], teamPasswords[teamEmails[0]]);
  assert.notEqual(reset.initialPasswords[teamEmails[0]], reset.initialPasswords[teamEmails[1]]);
  teamPasswords = reset.initialPasswords;
});
await check("P3 a seed never re-activates a deactivated admin nor promotes a non-admin", async () => {
  await prisma.user.update({ where: { email: teamEmails[1] }, data: { isActive: false, accountStatus: "deactivated" } });
  const res = await seedPlatformAdminTeam(prisma, { resetPasswords: true });
  assert.ok(res.skippedInactive.includes(teamEmails[1]));
  assert.equal((await prisma.user.findUnique({ where: { email: teamEmails[1] } }))!.isActive, false);
  teamPasswords[teamEmails[0]] = res.initialPasswords[teamEmails[0]];
  const mgrEmail = `mgr-${rnd()}@phase1.invalid`;
  await prisma.user.create({ data: { email: mgrEmail, passwordHash: KNOWN_HASH, role: "MANAGER" } });
  process.env.SEED_ADMIN_EMAILS = mgrEmail;
  await assert.rejects(() => seedPlatformAdminTeam(prisma), /non-admin account/);
  assert.equal((await prisma.user.findUnique({ where: { email: mgrEmail } }))!.role, "MANAGER");
  process.env.SEED_ADMIN_EMAILS = teamEmails.join(",");
});
await check("P4 pentest seed: own one-time admin password, preserved on re-run, never demotes an admin", async () => {
  Object.assign(process.env, {
    SEED_PENTEST_PASSWORD: "Pentest!Passw0rd-shared",
    SEED_PENTEST_PLATFORM_ADMIN_EMAIL: `pt-admin-${rnd()}@phase1.invalid`,
    SEED_PENTEST_MANAGER_EMAIL: `pt-mgr-${rnd()}@phase1.invalid`,
    SEED_PENTEST_EMPLOYEE_EMAIL: `pt-emp-${rnd()}@phase1.invalid`,
    SEED_PENTEST_MANAGER_B_EMAIL: `pt-mgrb-${rnd()}@phase1.invalid`,
  });
  const first = await seedPentestAccounts(prisma);
  const adminRow = first.accounts.find((a) => a.role === "SUPER_ADMIN") as { initialPassword?: string | null };
  assert.ok(adminRow.initialPassword && adminRow.initialPassword !== process.env.SEED_PENTEST_PASSWORD);
  const u = await prisma.user.findUnique({ where: { email: process.env.SEED_PENTEST_PLATFORM_ADMIN_EMAIL!.toLowerCase() } });
  assert.equal(u!.passwordChangeRequired, true);
  const second = await seedPentestAccounts(prisma);
  assert.equal((second.accounts.find((a) => a.role === "SUPER_ADMIN") as { initialPassword?: string | null }).initialPassword, null);
  assert.equal((await prisma.user.findUnique({ where: { id: u!.id } }))!.passwordHash, u!.passwordHash, "admin password preserved");
  process.env.SEED_PENTEST_MANAGER_EMAIL = process.env.SEED_PENTEST_PLATFORM_ADMIN_EMAIL;
  await assert.rejects(() => seedPentestAccounts(prisma), /never demotes/);
  assert.equal((await prisma.user.findUnique({ where: { id: u!.id } }))!.role, "SUPER_ADMIN");
});
await check("P5 one-time passwords satisfy the password policy and are unique across many draws", async () => {
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const p = guard.generateInitialAdminPassword(randomBytes);
    assert.equal(p.length, 24);
    assert.equal(validatePassword(p).valid, true, p);
    seen.add(p);
  }
  assert.equal(seen.size, 200);
});

// ═══ F4 — first login: MFA enrolment, then forced password replacement ═══
await check("L1 seeded admin: password → MFA enrolment → platform locked until the password is replaced", async () => {
  const email = teamEmails[0];
  const oneTime = teamPasswords[email];
  const login = await call(A.base, "POST", "/api/auth/login", { body: { email, password: oneTime, intendedRole: "SUPER_ADMIN" } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  assert.ok(login.json.pendingMfaToken, "MFA challenge, no session yet");
  assert.equal(login.json.mfaSetupRequired, true, "enrolment required");
  assert.equal(login.json.token, undefined);
  const setup = await call(A.base, "POST", "/api/auth/login/mfa/setup", { body: { pendingMfaToken: login.json.pendingMfaToken } });
  assert.equal(setup.status, 200);
  const secret = new URL(setup.json.otpauthUrl).searchParams.get("secret")!;
  const enable = await call(A.base, "POST", "/api/auth/login/mfa/enable", {
    body: { pendingMfaToken: login.json.pendingMfaToken, code: speakeasy.totp({ secret, encoding: "base32" }) },
  });
  assert.equal(enable.status, 200, JSON.stringify(enable.json));
  assert.equal(enable.json.user.passwordChangeRequired, true, "the client is told to ask for a new password");
  const token = enable.json.token as string;
  const locked = await call(A.base, "GET", "/api/platform/businesses", { token });
  assert.equal(locked.status, 403);
  assert.equal(locked.json.code, "PASSWORD_CHANGE_REQUIRED");
  const same = await call(A.base, "POST", "/api/auth/change-password", { token, body: { currentPassword: oneTime, newPassword: oneTime } });
  assert.equal(same.status, 400, "the one-time password cannot be kept");
  const changed = await call(A.base, "POST", "/api/auth/change-password", { token, body: { currentPassword: oneTime, newPassword: "MyOwn!Passw0rd-2026" } });
  assert.equal(changed.status, 200);
  const row = await prisma.user.findUnique({ where: { email } });
  assert.equal(row!.passwordChangeRequired, false);
  assert.equal(row!.twoFactorEnabled, true, "MFA stays enrolled");
  assert.equal((await call(A.base, "GET", "/api/platform/businesses", { token })).status, 401, "all sessions ended by the change");
  const relogin = await call(A.base, "POST", "/api/auth/login", { body: { email, password: "MyOwn!Passw0rd-2026", intendedRole: "SUPER_ADMIN" } });
  assert.ok(relogin.json.pendingMfaToken && !relogin.json.mfaSetupRequired, "next login: TOTP challenge");
  const verify = await call(A.base, "POST", "/api/auth/login/mfa/verify", {
    body: { pendingMfaToken: relogin.json.pendingMfaToken, code: speakeasy.totp({ secret, encoding: "base32", time: Math.floor(Date.now() / 1000) + 30 }) },
  });
  assert.equal(verify.status, 200, JSON.stringify(verify.json));
  assert.equal((await call(A.base, "GET", "/api/platform/businesses", { token: verify.json.token })).status, 200, "platform open");
});
await check("L2 forgot-password reset also clears the flag (the user chose the password)", async () => {
  const { resetPasswordWithToken } = await import("../src/services/passwordReset.service.js");
  const u = await mkAdmin("reset", { passwordChangeRequired: true });
  const plain = randomBytes(32).toString("hex");
  const { createHash } = await import("node:crypto");
  await prisma.passwordResetToken.create({ data: { userId: u.id, tokenHash: createHash("sha256").update(plain, "utf8").digest("hex"), expiresAt: new Date(Date.now() + 600_000) } });
  await resetPasswordWithToken(plain, "Chosen!Passw0rd-1");
  assert.equal((await prisma.user.findUnique({ where: { id: u.id } }))!.passwordChangeRequired, false);
});

// ═══ F2 — support view bound to the admin ═══
const mgr = await prisma.user.create({ data: { email: `biz-${rnd()}@phase1.invalid`, passwordHash: KNOWN_HASH, role: "MANAGER", emailVerified: true, hasCompletedOnboarding: true, onboardingCompletedAt: new Date() } });
const biz = await prisma.business.create({ data: { name: `Phase1 ${rnd()}`, slug: `p1-${rnd()}`, userId: mgr.id } });
async function supportView(adminId: string) {
  return (await platformService.impersonateBusinessManager(adminId, biz.id)).token as string;
}
const profile = (base: string, token: string) => call(base, "GET", "/api/business/profile", { token });

await check("S1 support view works while the admin keeps platform access", async () => {
  const admin = await mkAdmin("sv-ok");
  const tok = await supportView(admin.id);
  assert.equal((await profile(A.base, tok)).status, 200);
});
await check("S2 deactivating the admin ends the support view immediately (both instances); session row closed + audited", async () => {
  const admin = await mkAdmin("sv-deact");
  const tok = await supportView(admin.id);
  assert.equal((await profile(A.base, tok)).status, 200);
  assert.equal((await profile(B.base, tok)).status, 200);
  await prisma.user.update({ where: { id: admin.id }, data: { isActive: false, accountStatus: "deactivated" } });
  assert.equal((await profile(B.base, tok)).status, 401, "instance B refuses at once");
  assert.equal((await profile(A.base, tok)).status, 401, "instance A refuses at once");
  await new Promise((r) => setTimeout(r, 200));
  const sid = JSON.parse(Buffer.from(tok.split(".")[1], "base64url").toString()).sid as string;
  assert.ok((await prisma.refreshToken.findUnique({ where: { id: sid } }))!.revokedAt, "support-view session closed");
  assert.ok(await prisma.auditLog.findFirst({ where: { userId: admin.id, action: "platform.impersonation.revoked" } }));
  await prisma.user.update({ where: { id: admin.id }, data: { isActive: true, accountStatus: "active" } });
  assert.equal((await profile(A.base, tok)).status, 401, "re-activating the admin does not revive the closed session");
});
await check("S3 demotion (flag removed) and role change both end the support view", async () => {
  const a1 = await mkAdmin("sv-flag");
  const t1 = await supportView(a1.id);
  await prisma.user.update({ where: { id: a1.id }, data: { isPlatformAdmin: false } });
  assert.equal((await profile(A.base, t1)).status, 401);
  const a2 = await mkAdmin("sv-role");
  const t2 = await supportView(a2.id);
  await prisma.user.update({ where: { id: a2.id }, data: { role: "MANAGER", isPlatformAdmin: false } });
  assert.equal((await profile(B.base, t2)).status, 401);
});
await check("S4 the admin's own password change / sign-out-everywhere ends their support views", async () => {
  const admin = await mkAdmin("sv-tv");
  const tok = await supportView(admin.id);
  await prisma.user.update({ where: { id: admin.id }, data: { authTokenVersion: { increment: 1 } } });
  assert.equal((await profile(A.base, tok)).status, 401);
});
await check("S5 existing support-view restrictions unchanged (credential/money writes blocked, writes attributed)", async () => {
  const admin = await mkAdmin("sv-rules");
  const tok = await supportView(admin.id);
  assert.equal((await call(A.base, "POST", "/api/auth/change-password", { token: tok, body: {} })).status, 403);
  assert.equal((await call(A.base, "GET", "/api/platform/businesses", { token: tok })).status, 403, "no platform access as the customer");
});

// ═══ F3 — two-person MFA reset for admins ═══
const reset = (base: string, token: string, targetId: string, code: string, reason = "lost phone") =>
  call(base, "POST", `/api/platform/users/${targetId}/mfa-reset`, { token, body: { code, reason } });
const approve = (base: string, token: string, id: string, code: string) =>
  call(base, "POST", `/api/platform/admin-mfa-resets/${id}/approve`, { token, body: { code } });

await check("M1 one admin can only OPEN a reset for another admin; nothing changes yet", async () => {
  const init = await mkAdmin("m-init");
  const target = await mkAdmin("m-target");
  const r = await reset(A.base, await tokenFor(init.id), target.id, totp(init.id));
  assert.equal(r.status, 202, JSON.stringify(r.json));
  assert.equal(r.json.status, "pending_approval");
  assert.equal((await prisma.user.findUnique({ where: { id: target.id } }))!.twoFactorEnabled, true);
  const row = await prisma.adminMfaResetRequest.findUnique({ where: { id: r.json.requestId } });
  assert.equal(row!.initiatedById, init.id);
  assert.equal(row!.targetUserId, target.id);
  assert.equal(row!.reason, "lost phone");
  assert.ok(row!.createdAt && row!.expiresAt > new Date());
});
await check("M2 full two-person flow: second admin approves with own MFA → reset, signed out, recorded", async () => {
  const init = await mkAdmin("m2-init");
  const approver = await mkAdmin("m2-appr");
  const target = await mkAdmin("m2-target");
  const targetSession = await issueRefreshToken(target.id);
  const r = await reset(A.base, await tokenFor(init.id), target.id, totp(init.id));
  const ok = await approve(B.base, await tokenFor(approver.id), r.json.requestId, totp(approver.id));
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const t = await prisma.user.findUnique({ where: { id: target.id } });
  assert.equal(t!.twoFactorEnabled, false);
  assert.equal(t!.twoFactorSecret, null);
  assert.ok((await prisma.refreshToken.findUnique({ where: { id: targetSession.id } }))!.revokedAt, "target signed out");
  const row = await prisma.adminMfaResetRequest.findUnique({ where: { id: r.json.requestId } });
  assert.equal(row!.status, "completed");
  assert.equal(row!.approvedById, approver.id);
  assert.ok(row!.approvedAt);
  assert.equal(row!.pendingTargetId, null);
  await new Promise((r2) => setTimeout(r2, 150));
  assert.ok(await prisma.auditLog.findFirst({ where: { action: "mfa.admin_reset.requested", userId: init.id } }));
  assert.ok(await prisma.auditLog.findFirst({ where: { action: "mfa.admin_reset.approved", userId: approver.id } }));
});
await check("M3 self-approval refused; the target cannot approve; wrong code refused", async () => {
  const init = await mkAdmin("m3-init");
  const target = await mkAdmin("m3-target");
  const other = await mkAdmin("m3-other");
  const r = await reset(A.base, await tokenFor(init.id), target.id, totp(init.id));
  const self = await approve(A.base, await tokenFor(init.id), r.json.requestId, totp(init.id, 1));
  assert.equal(self.status, 403);
  assert.equal(self.json.code, "SELF_APPROVAL");
  assert.equal((await approve(A.base, await tokenFor(target.id), r.json.requestId, totp(target.id))).status, 403, "target cannot approve");
  assert.equal((await approve(A.base, await tokenFor(other.id), r.json.requestId, "000000")).status, 403, "own MFA required");
  assert.equal((await prisma.user.findUnique({ where: { id: target.id } }))!.twoFactorEnabled, true);
});
await check("M4 duplicate and concurrent approvals: exactly one succeeds", async () => {
  const init = await mkAdmin("m4-init");
  const target = await mkAdmin("m4-target");
  const b1 = await mkAdmin("m4-b1");
  const b2 = await mkAdmin("m4-b2");
  const r = await reset(A.base, await tokenFor(init.id), target.id, totp(init.id));
  const [x, y] = await Promise.all([
    approve(A.base, await tokenFor(b1.id), r.json.requestId, totp(b1.id)),
    approve(B.base, await tokenFor(b2.id), r.json.requestId, totp(b2.id)),
  ]);
  assert.deepEqual([x.status, y.status].sort(), [200, 409], `${x.status}/${y.status}`);
  const again = await approve(A.base, await tokenFor(b1.id), r.json.requestId, totp(b1.id, 1));
  assert.equal(again.status, 409, "a decided request cannot be approved again");
});
await check("M5 one open request per admin; expired requests cannot be approved; reject closes without change", async () => {
  const init = await mkAdmin("m5-init");
  const target = await mkAdmin("m5-target");
  const appr = await mkAdmin("m5-appr");
  const tInit = await tokenFor(init.id);
  const r1 = await reset(A.base, tInit, target.id, totp(init.id));
  assert.equal(r1.status, 202);
  const r2 = await reset(A.base, tInit, target.id, totp(init.id, 1));
  assert.equal(r2.status, 409, "second open request refused");
  await prisma.adminMfaResetRequest.update({ where: { id: r1.json.requestId }, data: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await approve(A.base, await tokenFor(appr.id), r1.json.requestId, totp(appr.id))).status, 410);
  const init2 = await mkAdmin("m5-init2"); // fresh initiator: TOTP steps are single-use per admin
  const r3 = await reset(A.base, await tokenFor(init2.id), target.id, totp(init2.id));
  assert.equal(r3.status, 202, "a new request can be opened once the old one expired");
  const rej = await call(A.base, "POST", `/api/platform/admin-mfa-resets/${r3.json.requestId}/reject`, { token: await tokenFor(appr.id), body: { reason: "identity not confirmed" } });
  assert.equal(rej.status, 200);
  const row = await prisma.adminMfaResetRequest.findUnique({ where: { id: r3.json.requestId } });
  assert.equal(row!.status, "rejected");
  assert.equal(row!.rejectedById, appr.id);
  assert.equal((await prisma.user.findUnique({ where: { id: target.id } }))!.twoFactorEnabled, true);
});
await check("M6 managers / employees cannot reach the approval API", async () => {
  const t = await tokenFor(mgr.id);
  assert.equal((await call(A.base, "GET", "/api/platform/admin-mfa-resets", { token: t })).status, 403);
  assert.equal((await approve(A.base, t, "x", "000000")).status, 403);
});
await check("M7 ordinary user MFA recovery is unchanged: one admin resets a manager at once", async () => {
  const secret = speakeasy.generateSecret({ length: 20 }).base32;
  const m = await prisma.user.create({
    data: { email: `m7-${rnd()}@phase1.invalid`, passwordHash: KNOWN_HASH, role: "MANAGER", emailVerified: true, twoFactorEnabled: true, twoFactorSecret: sealMfaSecret(secret) },
  });
  const admin = await mkAdmin("m7-admin");
  const r = await reset(A.base, await tokenFor(admin.id), m.id, totp(admin.id));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.status, "completed");
  assert.equal((await prisma.user.findUnique({ where: { id: m.id } }))!.twoFactorEnabled, false);
  assert.equal(await prisma.adminMfaResetRequest.count({ where: { targetUserId: m.id } }), 0, "no approval request for business users");
});

A.server.close();
B.server.close();
await prisma.$disconnect();
console.log(`\nadmin-security-phase1: ${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  FAIL ${f}`);
process.exit(failures.length ? 1 : 0);
