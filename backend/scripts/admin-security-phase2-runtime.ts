/**
 * Admin security phase 2 (2026-12-03) — regression tests for F6 lifecycle, F7 audit integrity,
 * F8 admin-owned impersonation, F9 admin sessions, F10 canonical role.
 * Disposable database only, synthetic accounts; invitation emails are captured in process.
 *
 * Run:
 *   CARETIP_ISOLATED_POSTGRES_URL=postgresql://…@127.0.0.1:…/db \
 *     npx tsx scripts/lib/runWithIsolatedPostgres.ts scripts/admin-security-phase2-runtime.ts
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import bcrypt from "bcrypt";
import speakeasy from "speakeasy";
import jwt from "jsonwebtoken";

if (!/@(127\.0\.0\.1|localhost)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("REFUSING: admin-security-phase2 needs a disposable loopback database");
  process.exit(1);
}
delete process.env.REDIS_URL;
// A test process (the outage simulation hook only works in test processes). Loopback DB enforced above.
process.env.CARETIP_TEST_ISOLATION = "1";
console.info = () => {};

const { prisma } = await import("../src/prisma.js");
const { issueRefreshToken, rotateRefreshTokenWithOutcome } = await import("../src/services/refreshToken.service.js");
const { authResultForUserId, signImpersonationToken } = await import("../src/services/auth.service.js");
const platformService = await import("../src/services/platform.service.js");
const { sealMfaSecret } = await import("../src/lib/mfaSecretCrypto.js");
const { __simulateStrictAuditOutageForTests } = await import("../src/services/audit.service.js");
const { __setSendResendEmailOutcomeFnForTests } = await import("../src/services/resendClient.js");
const { signJwt } = await import("../src/lib/jwtConfig.js");
const { default: authRoutes } = await import("../src/routes/auth.routes.js");
const { default: platformRoutes } = await import("../src/routes/platform.routes.js");
const { default: businessRoutes } = await import("../src/routes/business.routes.js");

type Mail = { to: string; subject: string; text: string; html: string };
const mail: Mail[] = [];
__setSendResendEmailOutcomeFnForTests(async (_tag: string, p: { to: string[]; subject: string; text?: string; html: string }) => {
  mail.push({ to: p.to[0], subject: p.subject, text: p.text ?? "", html: p.html });
  return { kind: "sent" } as never;
});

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

async function call(base: string, method: string, path: string, opts: { token?: string; body?: unknown; ua?: string } = {}) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-caretip-client": "1",
      ...(opts.ua ? { "user-agent": opts.ua } : {}),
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

// TOTP: each admin may use the previous, current and next step once (single-use per step).
const secrets = new Map<string, string>();
const used = new Map<string, number>();
function code(userId: string): string {
  const n = used.get(userId) ?? 0;
  used.set(userId, n + 1);
  const offset = [0, 1, -1][n];
  if (offset === undefined) throw new Error("test admin out of fresh TOTP steps — use another admin");
  return speakeasy.totp({ secret: secrets.get(userId)!, encoding: "base32", time: Math.floor(Date.now() / 1000) + offset * 30 });
}
const KNOWN = "Kn0wn!Passw0rd";
const KNOWN_HASH = await bcrypt.hash(KNOWN, 4);
async function mkAdmin(tag: string, extra: Record<string, unknown> = {}) {
  const secret = speakeasy.generateSecret({ length: 20 }).base32;
  const u = await prisma.user.create({
    data: {
      email: `${tag}-${rnd()}@phase2.invalid`, passwordHash: KNOWN_HASH, role: "SUPER_ADMIN", isPlatformAdmin: true,
      emailVerified: true, hasCompletedOnboarding: true, twoFactorEnabled: true, twoFactorSecret: sealMfaSecret(secret), ...extra,
    },
  });
  secrets.set(u.id, secret);
  return u;
}
async function session(userId: string) {
  const rt = await issueRefreshToken(userId);
  const token = (await authResultForUserId(userId, { refreshSessionId: rt.id })).token as string;
  return { token, sid: rt.id, refresh: rt.token };
}
const list = (base: string, token: string) => call(base, "GET", "/api/platform/businesses", { token });

// ═══ F6 — last-admin protection first (fresh database: exactly two usable admins) ═══
await check("L1 two admins deactivating each other at once: at least one usable admin always remains", async () => {
  await prisma.user.updateMany({ where: { role: "SUPER_ADMIN" }, data: { isActive: false, accountStatus: "deactivated" } });
  const x = await mkAdmin("last-x");
  const y = await mkAdmin("last-y");
  const [tx, ty] = [(await session(x.id)).token, (await session(y.id)).token];
  const [r1, r2] = await Promise.all([
    call(A.base, "POST", `/api/platform/admins/${y.id}/deactivate`, { token: tx, body: { code: code(x.id), reason: "test" } }),
    call(B.base, "POST", `/api/platform/admins/${x.id}/deactivate`, { token: ty, body: { code: code(y.id), reason: "test" } }),
  ]);
  const usable = await prisma.user.count({ where: { role: "SUPER_ADMIN", isPlatformAdmin: true, isActive: true, accountStatus: "active", twoFactorEnabled: true } });
  assert.equal(usable, 1, `statuses ${r1.status}/${r2.status}`);
  assert.equal([r1.status, r2.status].filter((x) => x === 200).length, 1, "exactly one deactivation succeeds; the other actor had lost access");
});
await check("L2 an admin can never deactivate themselves", async () => {
  const z = await mkAdmin("self");
  const r = await call(A.base, "POST", `/api/platform/admins/${z.id}/deactivate`, { token: (await session(z.id)).token, body: { code: code(z.id), reason: "oops" } });
  assert.equal(r.status, 403);
  assert.equal((await prisma.user.findUnique({ where: { id: z.id } }))!.isActive, true);
});

// ═══ F6 — invitation lifecycle ═══
const a1 = await mkAdmin("inv-a1");
const a2 = await mkAdmin("inv-a2");
const a3 = await mkAdmin("inv-a3");
let inviteToken = "";
const invitedEmail = `new-admin-${rnd()}@phase2.invalid`;
let inviteRequestId = "";

await check("I1 invitation request needs step-up: missing / wrong code refused, nothing created", async () => {
  const t = (await session(a1.id)).token;
  assert.equal((await call(A.base, "POST", "/api/platform/admins/invitations", { token: t, body: { email: invitedEmail, reason: "ops" } })).status, 403);
  assert.equal((await call(A.base, "POST", "/api/platform/admins/invitations", { token: t, body: { email: invitedEmail, reason: "ops", code: "000000" } })).status, 403);
  assert.equal(await prisma.adminLifecycleRequest.count({ where: { email: invitedEmail } }), 0);
});
await check("I2 one admin opens an invitation; nothing is sent until a different admin approves", async () => {
  const r = await call(A.base, "POST", "/api/platform/admins/invitations", { token: (await session(a1.id)).token, body: { email: invitedEmail, reason: "new ops hire", code: code(a1.id) } });
  assert.equal(r.status, 202, JSON.stringify(r.json));
  inviteRequestId = r.json.requestId;
  assert.equal(mail.filter((m) => m.to === invitedEmail).length, 0, "no email before approval");
  const dup = await call(A.base, "POST", "/api/platform/admins/invitations", { token: (await session(a2.id)).token, body: { email: invitedEmail, reason: "dup", code: code(a2.id) } });
  assert.equal(dup.status, 409, "one open invitation per address");
});
await check("I3 self-approval refused; second admin approves with own code; link emailed, only its hash stored", async () => {
  const self = await call(A.base, "POST", `/api/platform/admin-lifecycle-requests/${inviteRequestId}/approve`, { token: (await session(a1.id)).token, body: { code: code(a1.id) } });
  assert.equal(self.status, 403);
  assert.equal(self.json.code, "SELF_APPROVAL");
  const ok = await call(B.base, "POST", `/api/platform/admin-lifecycle-requests/${inviteRequestId}/approve`, { token: (await session(a3.id)).token, body: { code: code(a3.id) } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.emailSent, true);
  const m = mail.find((x) => x.to === invitedEmail)!;
  assert.ok(m, "invitation emailed to the invited address only");
  inviteToken = decodeURIComponent(/#token=([^\s"<]+)/.exec(m.text)![1]);
  const row = await prisma.adminLifecycleRequest.findUnique({ where: { id: inviteRequestId } });
  assert.equal(row!.status, "invited");
  assert.equal(row!.approvedById, a3.id);
  assert.notEqual(row!.inviteTokenHash, inviteToken, "plain token never stored");
  assert.equal(row!.inviteTokenHash, crypto.createHash("sha256").update(inviteToken, "utf8").digest("hex"));
  assert.ok(!JSON.stringify(ok.json).includes(inviteToken), "approver never sees the link");
});
await check("I4 accept: creates the admin for the invited email only; weak password refused; single use", async () => {
  const insp = await call(A.base, "POST", "/api/auth/admin-invitations/inspect", { body: { token: inviteToken } });
  assert.equal(insp.status, 200);
  assert.equal(insp.json.email, invitedEmail);
  assert.equal((await call(A.base, "POST", "/api/auth/admin-invitations/accept", { body: { token: inviteToken, password: "weak" } })).status, 400);
  const ok = await call(A.base, "POST", "/api/auth/admin-invitations/accept", { body: { token: inviteToken, password: "Own!Admin-Passw0rd" } });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  const u = await prisma.user.findUnique({ where: { email: invitedEmail } });
  assert.equal(u!.role, "SUPER_ADMIN");
  assert.equal(u!.isPlatformAdmin, true);
  assert.equal(u!.twoFactorEnabled, false, "MFA enrolment still to come");
  assert.equal(u!.passwordChangeRequired, false, "the invitee chose the password");
  const again = await call(B.base, "POST", "/api/auth/admin-invitations/accept", { body: { token: inviteToken, password: "Other!Passw0rd-2" } });
  assert.equal(again.status, 410, "a used invitation cannot be reused");
  assert.equal(await prisma.user.count({ where: { email: invitedEmail } }), 1);
});
await check("I5 the new admin must enrol MFA before any session exists", async () => {
  const login = await call(A.base, "POST", "/api/auth/login", { body: { email: invitedEmail, password: "Own!Admin-Passw0rd", intendedRole: "SUPER_ADMIN" } });
  assert.equal(login.status, 200);
  assert.ok(login.json.pendingMfaToken && login.json.mfaSetupRequired && !login.json.token);
});
await check("I6 expired and revoked invitations cannot be used", async () => {
  const b1 = await mkAdmin("inv-b1");
  const b2 = await mkAdmin("inv-b2");
  const email1 = `exp-${rnd()}@phase2.invalid`;
  const r = await call(A.base, "POST", "/api/platform/admins/invitations", { token: (await session(b1.id)).token, body: { email: email1, reason: "x", code: code(b1.id) } });
  await call(A.base, "POST", `/api/platform/admin-lifecycle-requests/${r.json.requestId}/approve`, { token: (await session(b2.id)).token, body: { code: code(b2.id) } });
  const tok1 = decodeURIComponent(/#token=([^\s"<]+)/.exec(mail.find((m) => m.to === email1)!.text)![1]);
  await prisma.adminLifecycleRequest.update({ where: { id: r.json.requestId }, data: { inviteExpiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await call(A.base, "POST", "/api/auth/admin-invitations/accept", { body: { token: tok1, password: "Own!Admin-Passw0rd" } })).status, 410, "expired");
  const email2 = `rev-${rnd()}@phase2.invalid`;
  const r2 = await call(A.base, "POST", "/api/platform/admins/invitations", { token: (await session(b1.id)).token, body: { email: email2, reason: "x", code: code(b1.id) } });
  await call(A.base, "POST", `/api/platform/admin-lifecycle-requests/${r2.json.requestId}/approve`, { token: (await session(b2.id)).token, body: { code: code(b2.id) } });
  const tok2 = decodeURIComponent(/#token=([^\s"<]+)/.exec(mail.find((m) => m.to === email2)!.text)![1]);
  assert.equal((await call(A.base, "POST", `/api/platform/admin-lifecycle-requests/${r2.json.requestId}/reject`, { token: (await session(b1.id)).token, body: { reason: "wrong person" } })).status, 200);
  assert.equal((await call(A.base, "POST", "/api/auth/admin-invitations/accept", { body: { token: tok2, password: "Own!Admin-Passw0rd" } })).status, 410, "revoked");
  assert.equal(await prisma.user.count({ where: { email: { in: [email1, email2] } } }), 0);
});
await check("I7 an existing customer address cannot be invited (never promoted); public signup still cannot create admins", async () => {
  const mgr = await prisma.user.create({ data: { email: `cust-${rnd()}@phase2.invalid`, passwordHash: KNOWN_HASH, role: "MANAGER" } });
  const c = await mkAdmin("inv-c");
  const r = await call(A.base, "POST", "/api/platform/admins/invitations", { token: (await session(c.id)).token, body: { email: mgr.email, reason: "x", code: code(c.id) } });
  assert.equal(r.status, 400);
  assert.equal((await prisma.user.findUnique({ where: { id: mgr.id } }))!.role, "MANAGER");
  const pub = await call(A.base, "POST", "/api/auth/register", { body: { email: `pub-${rnd()}@phase2.invalid`, password: "Str0ng!Passw0rd", role: "SUPER_ADMIN" } });
  assert.equal(pub.status, 403);
  assert.equal((await call(A.base, "POST", "/api/auth/admin-invitations/accept", { body: { token: "x".repeat(43), password: "Own!Admin-Passw0rd" } })).status, 410, "no valid token, no admin");
});
await check("I8 a request from an admin who has since been removed cannot be approved", async () => {
  const d1 = await mkAdmin("inv-d1");
  const d2 = await mkAdmin("inv-d2");
  const d3 = await mkAdmin("inv-d3");
  const r = await call(A.base, "POST", "/api/platform/admins/invitations", { token: (await session(d1.id)).token, body: { email: `rm-${rnd()}@phase2.invalid`, reason: "x", code: code(d1.id) } });
  assert.equal((await call(A.base, "POST", `/api/platform/admins/${d1.id}/deactivate`, { token: (await session(d2.id)).token, body: { code: code(d2.id), reason: "left" } })).status, 200);
  const ap = await call(A.base, "POST", `/api/platform/admin-lifecycle-requests/${r.json.requestId}/approve`, { token: (await session(d3.id)).token, body: { code: code(d3.id) } });
  assert.equal(ap.status, 403);
});

// ═══ F6 / F9 — deactivation and reactivation end sessions everywhere ═══
await check("D1 deactivation ends the admin's sessions and support views at once on every instance; audited in the same transaction", async () => {
  const actor = await mkAdmin("deact-actor");
  const target = await mkAdmin("deact-target");
  const s = await session(target.id);
  const mgr = await prisma.user.create({ data: { email: `biz-${rnd()}@phase2.invalid`, passwordHash: KNOWN_HASH, role: "MANAGER", emailVerified: true, hasCompletedOnboarding: true, onboardingCompletedAt: new Date() } });
  const biz = await prisma.business.create({ data: { name: `P2 ${rnd()}`, slug: `p2-${rnd()}`, userId: mgr.id } });
  const sv = (await platformService.impersonateBusinessManager(target.id, biz.id)).token as string;
  assert.equal((await list(A.base, s.token)).status, 200);
  assert.equal((await call(B.base, "GET", "/api/business/profile", { token: sv })).status, 200);
  const r = await call(A.base, "POST", `/api/platform/admins/${target.id}/deactivate`, { token: (await session(actor.id)).token, body: { code: code(actor.id), reason: "offboarding" } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal((await list(B.base, s.token)).status, 401, "access token dead on instance B");
  assert.equal((await list(A.base, s.token)).status, 401, "and on instance A");
  assert.equal((await call(A.base, "GET", "/api/business/profile", { token: sv })).status, 401, "support view ended");
  assert.equal((await rotateRefreshTokenWithOutcome(s.refresh)).kind, "rejected", "refresh refused");
  const logRow = await prisma.auditLog.findFirst({ where: { action: "platform.admin.deactivated", userId: actor.id } });
  assert.ok(logRow && logRow.metadata!.includes(target.id) && logRow.metadata!.includes("offboarding"));
});
await check("D2 reactivation is two-person; old sessions stay dead afterwards", async () => {
  const r1 = await mkAdmin("react-1");
  const r2 = await mkAdmin("react-2");
  const target = await mkAdmin("react-target");
  const old = await session(target.id);
  await call(A.base, "POST", `/api/platform/admins/${target.id}/deactivate`, { token: (await session(r1.id)).token, body: { code: code(r1.id), reason: "pause" } });
  const req = await call(A.base, "POST", `/api/platform/admins/${target.id}/reactivation-requests`, { token: (await session(r1.id)).token, body: { code: code(r1.id), reason: "back" } });
  assert.equal(req.status, 202);
  assert.equal((await prisma.user.findUnique({ where: { id: target.id } }))!.isActive, false, "not yet");
  const ap = await call(B.base, "POST", `/api/platform/admin-lifecycle-requests/${req.json.requestId}/approve`, { token: (await session(r2.id)).token, body: { code: code(r2.id) } });
  assert.equal(ap.status, 200);
  assert.equal((await prisma.user.findUnique({ where: { id: target.id } }))!.isActive, true);
  assert.equal((await list(A.base, old.token)).status, 401, "pre-deactivation session not revived");
});

// ═══ F9 — admin sessions ═══
await check("S1 admin sessions: 1 h idle and a 12 h hard limit; customer sessions unchanged (7 days)", async () => {
  const adm = await mkAdmin("sess-kind");
  const rt = await issueRefreshToken(adm.id);
  const row = await prisma.refreshToken.findUnique({ where: { id: rt.id } });
  assert.equal(row!.sessionKind, "admin");
  assert.ok(rt.expiresAt.getTime() - Date.now() <= 60 * 60 * 1000 + 5000, "≤ 1 h idle window");
  const mgr = await prisma.user.create({ data: { email: `cust-s-${rnd()}@phase2.invalid`, passwordHash: KNOWN_HASH, role: "MANAGER" } });
  const crt = await issueRefreshToken(mgr.id);
  assert.equal((await prisma.refreshToken.findUnique({ where: { id: crt.id } }))!.sessionKind, "standard");
  assert.ok(crt.expiresAt.getTime() - Date.now() > 6 * 24 * 60 * 60 * 1000, "customer keeps the 7-day window");
  const rotated = await rotateRefreshTokenWithOutcome(rt.token);
  assert.equal(rotated.kind, "rotated");
  if (rotated.kind === "rotated") assert.ok(rotated.newExpiresAt.getTime() - Date.now() <= 60 * 60 * 1000 + 5000, "rotation keeps the 1 h idle window");
});
await check("S2 an admin login older than 12 h cannot be refreshed; idle-expired admin session refused", async () => {
  const adm = await mkAdmin("sess-abs");
  const started = Date.now() - 13 * 60 * 60 * 1000;
  const plain = `${started.toString(36)}.${crypto.randomBytes(48).toString("base64url")}`;
  await prisma.refreshToken.create({
    data: { tokenHash: crypto.createHash("sha256").update(plain).digest("hex"), userId: adm.id, expiresAt: new Date(Date.now() + 30 * 60_000), sessionKind: "admin" },
  });
  const out = await rotateRefreshTokenWithOutcome(plain);
  assert.equal(out.kind, "rejected");
  const rt = await issueRefreshToken(adm.id);
  await prisma.refreshToken.update({ where: { id: rt.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await rotateRefreshTokenWithOutcome(rt.token)).kind, "rejected", "idle-expired");
});
await check("S3 admin sessions created before phase 2 (no kind) get the admin limits at their next refresh", async () => {
  const adm = await mkAdmin("sess-legacy");
  const started = Date.now() - 2 * 24 * 60 * 60 * 1000; // 2 days old: fine for customers, too old for admins
  const plain = `${started.toString(36)}.${crypto.randomBytes(48).toString("base64url")}`;
  await prisma.refreshToken.create({
    data: { tokenHash: crypto.createHash("sha256").update(plain).digest("hex"), userId: adm.id, expiresAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000) },
  });
  assert.equal((await rotateRefreshTokenWithOutcome(plain)).kind, "rejected");
  const fresh = Date.now() - 60_000;
  const plain2 = `${fresh.toString(36)}.${crypto.randomBytes(48).toString("base64url")}`;
  await prisma.refreshToken.create({
    data: { tokenHash: crypto.createHash("sha256").update(plain2).digest("hex"), userId: adm.id, expiresAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000) },
  });
  const out = await rotateRefreshTokenWithOutcome(plain2);
  assert.equal(out.kind, "rotated");
  if (out.kind === "rotated") assert.ok(out.newExpiresAt.getTime() - Date.now() <= 60 * 60 * 1000 + 5000);
});
await check("S4 session list shows device + network prefix from the real login; revoking another session works across instances", async () => {
  const adm = await mkAdmin("sess-list");
  async function login(ua: string) {
    const l = await call(A.base, "POST", "/api/auth/login", { ua, body: { email: adm.email, password: KNOWN, intendedRole: "SUPER_ADMIN" } });
    const v = await call(A.base, "POST", "/api/auth/login/mfa/verify", { ua, body: { pendingMfaToken: l.json.pendingMfaToken, code: code(adm.id) } });
    assert.equal(v.status, 200, JSON.stringify(v.json));
    return v.json.token as string;
  }
  const laptop = await login("Mozilla/5.0 (Laptop) Phase2Test");
  const phone = await login("Mozilla/5.0 (Phone) Phase2Test");
  const mine = await call(A.base, "GET", "/api/platform/sessions/me", { token: laptop });
  assert.equal(mine.status, 200);
  const sessions = mine.json.sessions as Array<{ id: string; current: boolean; userAgent: string; ipPrefix: string | null }>;
  assert.equal(sessions.length, 2);
  assert.ok(sessions.some((s) => s.current && s.userAgent.includes("Laptop")));
  assert.ok(sessions.some((s) => !s.current && s.userAgent.includes("Phone")));
  assert.ok(!JSON.stringify(mine.json).match(/token|hash/i), "no tokens exposed");
  const phoneSession = sessions.find((s) => !s.current)!;
  assert.equal((await call(B.base, "POST", `/api/platform/sessions/me/${phoneSession.id}/revoke`, { token: laptop })).status, 200);
  assert.equal((await list(A.base, phone)).status, 401, "revoked session dead on the other instance");
  assert.equal((await list(B.base, laptop)).status, 200, "current session untouched");
  const other = await session(adm.id);
  assert.equal((await call(A.base, "POST", "/api/platform/sessions/me/revoke-others", { token: laptop })).json.sessionsRevoked, 1);
  assert.equal((await list(A.base, other.token)).status, 401);
});
await check("S5 revoking another admin's sessions needs step-up; then all their sessions die immediately", async () => {
  const actor = await mkAdmin("rev-actor");
  const target = await mkAdmin("rev-target");
  const t1 = await session(target.id);
  const tActor = (await session(actor.id)).token;
  assert.equal((await call(A.base, "POST", `/api/platform/admins/${target.id}/sessions/revoke`, { token: tActor, body: { reason: "lost laptop" } })).status, 403);
  assert.equal((await list(A.base, t1.token)).status, 200);
  const ok = await call(A.base, "POST", `/api/platform/admins/${target.id}/sessions/revoke`, { token: tActor, body: { reason: "lost laptop", code: code(actor.id) } });
  assert.equal(ok.status, 200);
  assert.equal((await list(B.base, t1.token)).status, 401);
});
await check("S6 a TOTP code cannot be replayed for a second sensitive action", async () => {
  const actor = await mkAdmin("replay");
  const tActor = (await session(actor.id)).token;
  const c = code(actor.id);
  const first = await call(A.base, "POST", "/api/platform/admins/invitations", { token: tActor, body: { email: `rp1-${rnd()}@phase2.invalid`, reason: "x", code: c } });
  assert.equal(first.status, 202);
  const second = await call(A.base, "POST", "/api/platform/admins/invitations", { token: tActor, body: { email: `rp2-${rnd()}@phase2.invalid`, reason: "x", code: c } });
  assert.equal(second.status, 403);
});

// ═══ F7 — audit integrity ═══
await check("A1 audit_logs refuses UPDATE / DELETE / TRUNCATE from the application", async () => {
  const row = await prisma.auditLog.create({ data: { action: "test.p2.audit", userId: null, metadata: "{}" } });
  await assert.rejects(() => prisma.auditLog.update({ where: { id: row.id }, data: { action: "rewritten" } }), /append-only/);
  await assert.rejects(() => prisma.auditLog.update({ where: { id: row.id }, data: { metadata: "{\"forged\":1}" } }), /append-only/);
  await assert.rejects(() => prisma.auditLog.delete({ where: { id: row.id } }), /append-only/);
  await assert.rejects(() => prisma.auditLog.deleteMany({ where: { action: "test.p2.audit" } }), /append-only/);
  await assert.rejects(() => prisma.$executeRawUnsafe('TRUNCATE "audit_logs"'), /append-only/);
  assert.equal((await prisma.auditLog.findUnique({ where: { id: row.id } }))!.action, "test.p2.audit");
});
await check("A2 the GDPR paths still work: author detach, user deletion (FK SET NULL) and the declared retention scrub", async () => {
  const u = await prisma.user.create({ data: { email: `gdpr-${rnd()}@phase2.invalid`, passwordHash: KNOWN_HASH, role: "MANAGER" } });
  const r1 = await prisma.auditLog.create({ data: { action: "test.p2.detach", userId: u.id, metadata: "{\"a\":1}" } });
  await prisma.auditLog.updateMany({ where: { userId: u.id }, data: { userId: null } });
  assert.equal((await prisma.auditLog.findUnique({ where: { id: r1.id } }))!.userId, null);
  const u2 = await prisma.user.create({ data: { email: `gdpr2-${rnd()}@phase2.invalid`, passwordHash: KNOWN_HASH, role: "MANAGER" } });
  const r2 = await prisma.auditLog.create({ data: { action: "test.p2.fk", userId: u2.id } });
  await prisma.user.delete({ where: { id: u2.id } });
  assert.equal((await prisma.auditLog.findUnique({ where: { id: r2.id } }))!.userId, null, "row kept, author detached");
  await prisma.$transaction([
    prisma.$executeRaw`SELECT set_config('caretip.audit_maintenance', 'scrub', true)`,
    prisma.auditLog.update({ where: { id: r1.id }, data: { metadata: "{\"scrubbed\":true}" } }),
  ]);
  assert.equal((await prisma.auditLog.findUnique({ where: { id: r1.id } }))!.metadata, "{\"scrubbed\":true}");
  await assert.rejects(
    () => prisma.$transaction([
      prisma.$executeRaw`SELECT set_config('caretip.audit_maintenance', 'scrub', true)`,
      prisma.auditLog.update({ where: { id: r1.id }, data: { action: "changed" } }),
    ]),
    /append-only/,
    "the scrub cannot change the action",
  );
  await assert.rejects(
    () => prisma.$transaction([
      prisma.$executeRaw`SELECT set_config('caretip.audit_maintenance', 'scrub', true)`,
      prisma.auditLog.delete({ where: { id: r1.id } }),
    ]),
    /append-only/,
    "the scrub cannot delete",
  );
});
await check("A3 audit store down: platform writes are refused (503) and nothing changes; reads keep working", async () => {
  const actor = await mkAdmin("outage");
  const tok = (await session(actor.id)).token;
  const email = `outage-${rnd()}@phase2.invalid`;
  __simulateStrictAuditOutageForTests(true);
  try {
    const w = await call(A.base, "POST", "/api/platform/admins/invitations", { token: tok, body: { email, reason: "x", code: code(actor.id) } });
    assert.equal(w.status, 503);
    assert.equal(w.json.code, "AUDIT_UNAVAILABLE");
    assert.equal((await list(A.base, tok)).status, 200, "reads continue");
  } finally {
    __simulateStrictAuditOutageForTests(false);
  }
  assert.equal(await prisma.adminLifecycleRequest.count({ where: { email } }), 0, "no request was created");
});
await check("A4 audit store down: support-view writes are refused before they run", async () => {
  const adm = await mkAdmin("outage-sv");
  const mgr = await prisma.user.create({ data: { email: `svo-${rnd()}@phase2.invalid`, passwordHash: KNOWN_HASH, role: "MANAGER", emailVerified: true, hasCompletedOnboarding: true, onboardingCompletedAt: new Date() } });
  const biz = await prisma.business.create({ data: { name: `Before ${rnd()}`, slug: `svo-${rnd()}`, userId: mgr.id } });
  const sv = (await platformService.impersonateBusinessManager(adm.id, biz.id)).token as string;
  __simulateStrictAuditOutageForTests(true);
  try {
    const w = await call(A.base, "PATCH", "/api/business/profile", { token: sv, body: { name: "Changed during outage" } });
    assert.equal(w.status, 503);
  } finally {
    __simulateStrictAuditOutageForTests(false);
  }
  assert.equal((await prisma.business.findUnique({ where: { id: biz.id } }))!.name, biz.name, "nothing changed");
  const w2 = await call(A.base, "PATCH", "/api/business/profile", { token: sv, body: { name: "Changed normally" } });
  assert.notEqual(w2.status, 503);
  const intent = await prisma.auditLog.findFirst({ where: { action: "platform.impersonation.write_intent", userId: adm.id }, orderBy: { createdAt: "desc" } });
  assert.ok(intent && intent.metadata!.includes(mgr.id), "write attributed to the admin before it ran");
});
await check("A5 intent records carry actor, path, target, reason and context — never codes, passwords or tokens", async () => {
  const actor = await mkAdmin("intent");
  const tok = (await session(actor.id)).token;
  const c = code(actor.id);
  await call(A.base, "POST", "/api/platform/admins/invitations", { token: tok, ua: "Phase2-Agent", body: { email: `intent-${rnd()}@phase2.invalid`, reason: "documented reason", code: c, password: "Should!Never-Log1" } });
  const row = await prisma.auditLog.findFirst({ where: { action: "platform.api.intent", userId: actor.id }, orderBy: { createdAt: "desc" } });
  const meta = JSON.parse(row!.metadata!);
  assert.equal(meta.method, "POST");
  assert.ok(meta.path.includes("/admins/invitations"));
  assert.equal(meta.reason, "documented reason");
  assert.equal(meta.userAgent, "Phase2-Agent");
  assert.ok(!row!.metadata!.includes(c) && !row!.metadata!.includes("Should!Never") && !row!.metadata!.includes(tok));
});
await check("A6 MFA-reset initiator / approver records and impersonation attribution are preserved", async () => {
  const i = await mkAdmin("mfa-i");
  const ap = await mkAdmin("mfa-a");
  const target = await mkAdmin("mfa-t");
  const r = await call(A.base, "POST", `/api/platform/users/${target.id}/mfa-reset`, { token: (await session(i.id)).token, body: { code: code(i.id), reason: "lost" } });
  assert.equal(r.status, 202);
  assert.equal((await call(A.base, "POST", `/api/platform/admin-mfa-resets/${r.json.requestId}/approve`, { token: (await session(ap.id)).token, body: { code: code(ap.id) } })).status, 200);
  const row = await prisma.adminMfaResetRequest.findUnique({ where: { id: r.json.requestId } });
  assert.equal(row!.initiatedById, i.id);
  assert.equal(row!.approvedById, ap.id);
});

// ═══ F8 — admin-owned businesses ═══
await check("F8.1 support view of an admin-owned business is refused server-side and recorded", async () => {
  const actor = await mkAdmin("f8-actor");
  const owner = await mkAdmin("f8-owner");
  const biz = await prisma.business.create({ data: { name: `AdminOwned ${rnd()}`, slug: `ao-${rnd()}`, userId: owner.id } });
  const r = await call(A.base, "POST", "/api/platform/impersonate", { token: (await session(actor.id)).token, body: { businessId: biz.id } });
  assert.equal(r.status, 403);
  assert.ok(!r.json.token);
  assert.ok(await prisma.auditLog.findFirst({ where: { action: "platform.impersonation.refused", userId: actor.id } }));
});
await check("F8.2 a support-view token whose subject is an admin is refused on every route (defence in depth)", async () => {
  const actor = await mkAdmin("f8b-actor");
  const owner = await mkAdmin("f8b-owner");
  const rt = await issueRefreshToken(owner.id);
  const forged = signImpersonationToken(owner.id, owner.email, actor.id, { authTokenVersion: 0, refreshSessionId: rt.id, impersonatorTokenVersion: 0 });
  assert.equal((await call(A.base, "GET", "/api/business/profile", { token: forged })).status, 401);
  assert.equal((await list(A.base, forged)).status, 401);
});
await check("F8.3 ordinary support view still works (tenant business owned by a manager)", async () => {
  const actor = await mkAdmin("f8c-actor");
  const mgr = await prisma.user.create({ data: { email: `f8c-${rnd()}@phase2.invalid`, passwordHash: KNOWN_HASH, role: "MANAGER", emailVerified: true, hasCompletedOnboarding: true, onboardingCompletedAt: new Date() } });
  const biz = await prisma.business.create({ data: { name: `Tenant ${rnd()}`, slug: `t-${rnd()}`, userId: mgr.id } });
  const r = await call(A.base, "POST", "/api/platform/impersonate", { token: (await session(actor.id)).token, body: { businessId: biz.id } });
  assert.equal(r.status, 200);
  assert.equal((await call(A.base, "GET", "/api/business/profile", { token: r.json.token })).status, 200);
});

// ═══ F10 — canonical role only ═══
await check("F10 legacy / unsupported role claims never grant platform access", async () => {
  const adm = await mkAdmin("f10");
  const real = await session(adm.id);
  const claims = jwt.decode(real.token) as Record<string, unknown>;
  const { iat: _i, exp: _e, iss: _s, aud: _a, ...base } = claims;
  for (const role of ["admin", "ADMIN", "PLATFORM_ADMIN", "superadmin", "MANAGER"]) {
    const forgedRole = signJwt({ ...base, role } as never, "15m" as never);
    assert.equal((await list(A.base, forgedRole)).status, 403, `role ${role}`);
  }
  assert.equal((await list(A.base, real.token)).status, 200, "canonical SUPER_ADMIN still works");
  const noFlag = await mkAdmin("f10-noflag", { isPlatformAdmin: false });
  const t = await session(noFlag.id).catch(() => null);
  if (t) assert.equal((await list(A.base, t.token)).status, 403, "SUPER_ADMIN claim without the DB flag is refused");
});

A.server.close();
B.server.close();
__setSendResendEmailOutcomeFnForTests(null);
await prisma.$disconnect();
console.log(`\nadmin-security-phase2: ${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  FAIL ${f}`);
process.exit(failures.length ? 1 : 0);
