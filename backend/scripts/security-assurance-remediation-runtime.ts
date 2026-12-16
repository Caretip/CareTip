/**
 * Regression suite for the 2026-12-16 security assurance findings, over real routes.
 *
 * F-01  support-view (impersonation) tokens never become owner sessions or change sign-in methods
 * F-02  PATCH /api/auth/me never starts a session; logout still ends everything derived from it
 * F-03  OAuth link/unlink need a step-up, are audited, notify the owner, and roll back on failure
 * F-04  /uploads serves only public media folders, whatever the encoding or path shape
 *
 * Needs a disposable loopback database (run through scripts/safe-test.mjs). The OAuth provider and
 * the email sender are replaced in-process; nothing leaves the machine.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import bcrypt from "bcrypt";
import speakeasy from "speakeasy";

if (!/@(127\.0\.0\.1|localhost)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("REFUSING: security-assurance-remediation needs a disposable loopback database");
  process.exit(1);
}
if (process.env.NODE_ENV === "production") {
  console.error("REFUSING: test seams are disabled in production");
  process.exit(1);
}
delete process.env.REDIS_URL;

const { prisma } = await import("../src/prisma.js");
const { default: authRoutes } = await import("../src/routes/auth.routes.js");
const { issueRefreshToken } = await import("../src/services/refreshToken.service.js");
const { authResultForUserId, issueImpersonationAccessToken } = await import("../src/services/auth.service.js");
const { storableMfaSecret } = await import("../src/services/mfaLogin.service.js");
const { __setOAuthIdentityVerifierForTests } = await import("../src/services/oauth/verifyIdentity.js");
const { __setSendResendEmailOutcomeFnForTests } = await import("../src/services/resendClient.js");
const { blockSensitiveStaticUploadPaths, resolvePublicUploadPath } = await import(
  "../src/middleware/blockSensitiveStaticUploads.middleware.js"
);

// ---- app: same mounting as src/index.ts for the parts under test ----
const uploadsRoot = mkdtempSync(join(tmpdir(), "caretip-f04-"));
const app = express();
app.use(express.json());
app.use("/api/auth", authRoutes);
app.use("/uploads", blockSensitiveStaticUploadPaths);
app.use("/uploads", express.static(join(uploadsRoot, "uploads")));
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// ---- seams: provider + email ----
type Identity = { provider: "google" | "apple" | "facebook"; subject: string; email: string | null; emailVerified: boolean; displayName: string | null };
const identities = new Map<string, Identity>();
__setOAuthIdentityVerifierForTests(async (provider, idToken) => {
  const id = identities.get(`${provider}:${idToken}`);
  if (!id) {
    const { OAuthTokenVerificationError } = await import("../src/services/oauthAuth.service.js");
    throw new OAuthTokenVerificationError("mock: unknown token");
  }
  return id as never;
});
const sent: { tag: string; to: string[] }[] = [];
let emailMode: "sent" | "fail" = "sent";
__setSendResendEmailOutcomeFnForTests(async (tag, payload) => {
  sent.push({ tag, to: payload.to as string[] });
  return emailMode === "sent" ? { kind: "sent" } : { kind: "retryable", httpStatus: 503 };
});

// ---- helpers ----
const rnd = () => Math.random().toString(36).slice(2, 10);
const PW = `Synthetic-${rnd()}-Pw9!`;
const HASH = await bcrypt.hash(PW, 4);
let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`  FAIL ${name}`);
    throw e;
  }
}
async function call(method: string, path: string, opts: { token?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body), redirect: "manual" });
  const text = await r.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: r.status, text, json, setCookie: r.headers.getSetCookie?.() ?? [] };
}
const activeSessions = (userId: string) => prisma.refreshToken.count({ where: { userId, revokedAt: null } });
async function session(userId: string) {
  const rt = await issueRefreshToken(userId);
  const auth = await authResultForUserId(userId, { refreshSessionId: rt.id });
  return { token: auth.token, refresh: rt.token, sid: rt.id };
}
async function manager(opts: { password?: boolean; totpSecret?: string } = {}) {
  return prisma.user.create({
    data: {
      email: `mgr-${rnd()}@remediation.invalid`,
      passwordHash: opts.password === false ? null : HASH,
      role: "MANAGER",
      emailVerified: true,
      hasCompletedOnboarding: true,
      onboardingCompletedAt: new Date(),
      twoFactorEnabled: Boolean(opts.totpSecret),
      twoFactorSecret: opts.totpSecret ? storableMfaSecret(opts.totpSecret) : null,
      business: {
        create: {
          name: `Remediation Cafe ${rnd()}`,
          slug: `rem-${rnd()}`,
          businessType: "cafe",
          registeredAddress: "Synthstr. 1, 10115 Berlin",
          contactPhone: "+49 30 0000000",
          logoPath: "/uploads/businesses/synthetic/logo.png",
        },
      },
    },
  });
}
const auditCount = (userId: string, action: string) => prisma.auditLog.count({ where: { userId, action } });

// ---- fixtures ----
const owner = await manager();
const admin = await prisma.user.create({
  data: {
    email: `admin-${rnd()}@remediation.invalid`,
    passwordHash: HASH,
    role: "SUPER_ADMIN",
    isPlatformAdmin: true,
    emailVerified: true,
    hasCompletedOnboarding: true,
    twoFactorEnabled: true,
    twoFactorSecret: storableMfaSecret(speakeasy.generateSecret({ length: 20 }).base32),
  },
});
const supportView = await issueImpersonationAccessToken(owner.id, owner.email, admin.id);

console.log("F-01 support view cannot become an owner session");
await check("support view PATCH /api/auth/me is refused, no cookie, no new session", async () => {
  const before = await activeSessions(owner.id);
  const r = await call("PATCH", "/api/auth/me", { token: supportView, body: { hasCompletedOnboarding: true } });
  assert.equal(r.status, 403);
  assert.equal(r.setCookie.some((c) => c.startsWith("caretip_refresh=")), false);
  assert.equal(r.json?.token, undefined);
  assert.equal(await activeSessions(owner.id), before);
});
await check("request fields cannot strip the support-view context", async () => {
  for (const body of [
    { hasCompletedOnboarding: false },
    { hasCompletedOnboarding: true, impersonatedBy: null, sid: "x", type: "access" },
  ]) {
    const r = await call("PATCH", "/api/auth/me", { token: supportView, body });
    assert.equal(r.status, 403, JSON.stringify(body));
  }
  const upper = await call("PATCH", "/API/AUTH/ME", { token: supportView, body: { hasCompletedOnboarding: true } });
  assert.equal(upper.status, 403);
});
await check("support view is refused on every account-security write", async () => {
  const writes: [string, string, unknown][] = [
    ["POST", "/api/auth/2fa/setup", {}],
    ["POST", "/api/auth/change-password", { currentPassword: PW, newPassword: `New-${rnd()}-Pw9!` }],
    ["POST", "/api/auth/oauth/link", { provider: "google", idToken: "x", currentPassword: PW }],
    ["POST", "/api/auth/oauth/unlink", { provider: "google", currentPassword: PW }],
    ["DELETE", "/api/auth/oauth/accounts/google", undefined],
    ["POST", "/api/auth/facebook/start/link", { currentPassword: PW }],
    ["POST", "/api/auth/session/migrate", {}],
    ["POST", "/api/auth/email-change/request", { email: "x@remediation.invalid" }],
  ];
  for (const [method, path, body] of writes) {
    const r = await call(method, path, { token: supportView, body, headers: { "x-caretip-client": "1" } });
    assert.equal(r.status, 403, `${method} ${path} -> ${r.status} ${r.text.slice(0, 80)}`);
    assert.equal(r.setCookie.some((c) => c.startsWith("caretip_refresh=")), false, path);
  }
  assert.equal(await prisma.oAuthAccount.count({ where: { userId: owner.id } }), 0);
});
await check("deactivating the admin ends the support view at once", async () => {
  const live = await call("GET", "/api/auth/oauth/accounts", { token: supportView });
  assert.equal(live.status, 200);
  await prisma.user.update({ where: { id: admin.id }, data: { isActive: false } });
  const dead = await call("GET", "/api/auth/oauth/accounts", { token: supportView });
  assert.equal(dead.status, 401);
  await prisma.user.update({ where: { id: admin.id }, data: { isActive: true } });
});

console.log("F-02 PATCH /api/auth/me never starts a session");
await check("owner PATCH /api/auth/me works, returns the caller's own token, mints nothing", async () => {
  const s = await session(owner.id);
  const before = await activeSessions(owner.id);
  const r = await call("PATCH", "/api/auth/me", { token: s.token, body: { hasCompletedOnboarding: true } });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.json?.token, s.token);
  assert.equal((r.json?.user as { hasCompletedOnboarding?: boolean })?.hasCompletedOnboarding, true);
  assert.equal(r.setCookie.some((c) => c.startsWith("caretip_refresh=")), false);
  assert.equal(await activeSessions(owner.id), before);
  // Logout of the originating session ends the token the update handed back.
  const out = await call("POST", "/api/auth/logout", { token: s.token, cookie: `caretip_refresh=${s.refresh}`, headers: { "x-caretip-client": "1" } });
  assert.ok(out.status < 300, `logout ${out.status}`);
  const after = await call("PATCH", "/api/auth/me", { token: String(r.json?.token), body: { hasCompletedOnboarding: true } });
  assert.equal(after.status, 401);
  const refreshAfter = await call("POST", "/api/auth/refresh", { cookie: `caretip_refresh=${s.refresh}`, headers: { "x-caretip-client": "1" } });
  assert.equal(refreshAfter.status, 401);
});
await check("refresh still rotates; password change still ends the other sessions", async () => {
  const a = await session(owner.id);
  const b = await session(owner.id);
  const rot = await call("POST", "/api/auth/refresh", { cookie: `caretip_refresh=${a.refresh}`, headers: { "x-caretip-client": "1" } });
  assert.equal(rot.status, 200);
  const next = rot.setCookie.find((c) => c.startsWith("caretip_refresh="));
  assert.ok(next && !next.startsWith(`caretip_refresh=${a.refresh};`), "rotated cookie");
  const newPw = `Changed-${rnd()}-Pw9!`;
  const cp = await call("POST", "/api/auth/change-password", { token: String(rot.json?.token), body: { currentPassword: PW, newPassword: newPw } });
  assert.equal(cp.status, 200, cp.text.slice(0, 120));
  assert.equal((await call("GET", "/api/auth/oauth/accounts", { token: b.token })).status, 401);
  assert.equal((await call("POST", "/api/auth/refresh", { cookie: `caretip_refresh=${b.refresh}`, headers: { "x-caretip-client": "1" } })).status, 401);
  await prisma.user.update({ where: { id: owner.id }, data: { passwordHash: HASH } });
});

console.log("F-03 OAuth link/unlink step-up, audit, notification");
const pwUser = await manager();
const pwSession = await session(pwUser.id);
identities.set("google:tok-pw", { provider: "google", subject: `g-${rnd()}`, email: "someone@remediation.invalid", emailVerified: true, displayName: "Synthetic" });
await check("accounts list says which factors will be asked for", async () => {
  const r = await call("GET", "/api/auth/oauth/accounts", { token: pwSession.token });
  assert.deepEqual(r.json?.reauth, { password: true, totp: false, recentLogin: false });
});
await check("link without / with a wrong password is refused and creates nothing", async () => {
  const none = await call("POST", "/api/auth/oauth/link", { token: pwSession.token, body: { provider: "google", idToken: "tok-pw" } });
  assert.equal(none.status, 401);
  assert.equal(none.json?.code, "REAUTH_PASSWORD_REQUIRED");
  const wrong = await call("POST", "/api/auth/oauth/link", { token: pwSession.token, body: { provider: "google", idToken: "tok-pw", currentPassword: "Wrong-Pw-123!" } });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.json?.code, "REAUTH_PASSWORD_INVALID");
  assert.equal(await prisma.oAuthAccount.count({ where: { userId: pwUser.id } }), 0);
});
await check("link with the password succeeds, is audited and the owner is emailed", async () => {
  const mails = sent.length;
  const ok = await call("POST", "/api/auth/oauth/link", { token: pwSession.token, body: { provider: "google", idToken: "tok-pw", currentPassword: PW } });
  assert.equal(ok.status, 200, ok.text.slice(0, 160));
  assert.equal(await prisma.oAuthAccount.count({ where: { userId: pwUser.id, provider: "google" } }), 1);
  assert.equal(await auditCount(pwUser.id, "auth.oauth.linked"), 1);
  const mail = sent.slice(mails).find((m) => m.tag === "oauth_linked");
  assert.ok(mail && mail.to.includes(pwUser.email), "oauth_linked email to the owner");
});
await check("an identity linked to one account cannot be attached to another", async () => {
  const other = await manager();
  const s = await session(other.id);
  const r = await call("POST", "/api/auth/oauth/link", { token: s.token, body: { provider: "google", idToken: "tok-pw", currentPassword: PW } });
  assert.equal(r.status, 400);
  assert.equal(await prisma.oAuthAccount.count({ where: { userId: other.id } }), 0);
});
await check("a failed notification rolls the link back (no silent extra sign-in method)", async () => {
  const u = await manager();
  const s = await session(u.id);
  identities.set("google:tok-fail", { provider: "google", subject: `g-${rnd()}`, email: null, emailVerified: false, displayName: null });
  emailMode = "fail";
  const r = await call("POST", "/api/auth/oauth/link", { token: s.token, body: { provider: "google", idToken: "tok-fail", currentPassword: PW } });
  emailMode = "sent";
  assert.equal(r.status, 503);
  assert.equal(r.json?.code, "OAUTH_LINK_NOTIFICATION_FAILED");
  assert.equal(await prisma.oAuthAccount.count({ where: { userId: u.id } }), 0);
  assert.equal(await auditCount(u.id, "auth.oauth.link_rolled_back"), 1);
});
await check("2FA account: password alone is not enough; wrong code refused; valid code accepted", async () => {
  const secret = speakeasy.generateSecret({ length: 20 }).base32;
  const u = await manager({ totpSecret: secret });
  const s = await session(u.id);
  identities.set("google:tok-2fa", { provider: "google", subject: `g-${rnd()}`, email: null, emailVerified: false, displayName: null });
  const noCode = await call("POST", "/api/auth/oauth/link", { token: s.token, body: { provider: "google", idToken: "tok-2fa", currentPassword: PW } });
  assert.equal(noCode.json?.code, "REAUTH_TOTP_REQUIRED");
  const bad = await call("POST", "/api/auth/oauth/link", { token: s.token, body: { provider: "google", idToken: "tok-2fa", currentPassword: PW, code: "000000" } });
  assert.equal(bad.json?.code, "REAUTH_TOTP_INVALID");
  const good = await call("POST", "/api/auth/oauth/link", {
    token: s.token,
    body: { provider: "google", idToken: "tok-2fa", currentPassword: PW, code: speakeasy.totp({ secret, encoding: "base32" }) },
  });
  assert.equal(good.status, 200, good.text.slice(0, 160));
});
await check("passwordless account: recent sign-in accepted, an old session refused", async () => {
  const u = await manager({ password: false });
  await prisma.oAuthAccount.create({ data: { userId: u.id, provider: "apple", subject: `a-${rnd()}` } });
  identities.set("google:tok-pl", { provider: "google", subject: `g-${rnd()}`, email: null, emailVerified: false, displayName: null });
  const old = await session(u.id);
  await prisma.refreshToken.update({ where: { id: old.sid }, data: { sessionStartedAt: new Date(Date.now() - 30 * 60_000) } });
  const stale = await call("POST", "/api/auth/oauth/link", { token: old.token, body: { provider: "google", idToken: "tok-pl" } });
  assert.equal(stale.json?.code, "REAUTH_RECENT_LOGIN_REQUIRED");
  const fresh = await session(u.id);
  const ok = await call("POST", "/api/auth/oauth/link", { token: fresh.token, body: { provider: "google", idToken: "tok-pl" } });
  assert.equal(ok.status, 200, ok.text.slice(0, 160));
});
await check("unlink needs the step-up too, then is audited and emailed", async () => {
  const none = await call("POST", "/api/auth/oauth/unlink", { token: pwSession.token, body: { provider: "google" } });
  assert.equal(none.json?.code, "REAUTH_PASSWORD_REQUIRED");
  const del = await call("DELETE", "/api/auth/oauth/accounts/google", { token: pwSession.token });
  assert.equal(del.json?.code, "REAUTH_PASSWORD_REQUIRED");
  const mails = sent.length;
  const ok = await call("POST", "/api/auth/oauth/unlink", { token: pwSession.token, body: { provider: "google", currentPassword: PW } });
  assert.equal(ok.status, 200);
  assert.equal(await prisma.oAuthAccount.count({ where: { userId: pwUser.id } }), 0);
  assert.equal(await auditCount(pwUser.id, "auth.oauth.unlinked"), 1);
  assert.ok(sent.slice(mails).some((m) => m.tag === "oauth_unlinked"));
});
await check("Facebook redirect link start enforces the same step-up", async () => {
  const r = await call("POST", "/api/auth/facebook/start/link", { token: pwSession.token, body: {}, headers: { "x-caretip-client": "1" } });
  assert.equal(r.status, 401, r.text.slice(0, 120));
  assert.equal(r.json?.code, "REAUTH_PASSWORD_REQUIRED");
});
await check("existing Google sign-in for a linked identity still works", async () => {
  const u = await manager();
  const subject = `g-${rnd()}`;
  await prisma.oAuthAccount.create({ data: { userId: u.id, provider: "google", subject, emailAtLink: u.email } });
  identities.set("google:tok-login", { provider: "google", subject, email: u.email, emailVerified: true, displayName: null });
  const r = await call("POST", "/api/auth/oauth", { body: { provider: "google", idToken: "tok-login", isLogin: true }, headers: { origin: "http://localhost:5173" } });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.ok(typeof r.json?.token === "string");
});
await check("the provider override is refused in production", async () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    assert.throws(() => __setOAuthIdentityVerifierForTests(null));
  } finally {
    process.env.NODE_ENV = prev;
  }
});

console.log("F-04 /uploads serves public media only");
const up = join(uploadsRoot, "uploads");
for (const [rel, body] of [
  ["avatars/a.png", "PUBLIC-AVATAR"],
  ["businesses/biz1/logo.png", "PUBLIC-LOGO"],
  ["platform/businesses/biz1/logo.png", "PUBLIC-PLATFORM-LOGO"],
  ["kyc/biz1/doc.txt", "KYC-CANARY"],
  ["platform-verification/biz1/doc.txt", "KYC-CANARY"],
  ["platform/other/doc.txt", "KYC-CANARY"],
] as const) {
  mkdirSync(join(up, rel, ".."), { recursive: true });
  writeFileSync(join(up, rel), body);
}
await check("public media are still served", async () => {
  for (const p of ["/uploads/avatars/a.png", "/uploads/businesses/biz1/logo.png", "/uploads/platform/businesses/biz1/logo.png", "/uploads/avatars/a.png?v=2"]) {
    const r = await call("GET", p);
    assert.equal(r.status, 200, p);
    assert.ok(r.text.startsWith("PUBLIC"), p);
  }
});
await check("no encoding, slash, dot or case variant reaches KYC or private files", async () => {
  const variants = [
    "/uploads/kyc/biz1/doc.txt",
    "/uploads/%6byc/biz1/doc.txt",
    "/uploads/%6Byc/biz1/doc.txt",
    "/uploads//kyc/biz1/doc.txt",
    "/uploads///kyc/biz1/doc.txt",
    "/uploads/./kyc/biz1/doc.txt",
    "/uploads/x/../kyc/biz1/doc.txt",
    "/uploads/avatars/../kyc/biz1/doc.txt",
    "/uploads/avatars/%2e%2e/kyc/biz1/doc.txt",
    "/uploads/avatars/..%2fkyc%2fbiz1%2fdoc.txt",
    "/uploads/avatars%2f..%2fkyc/biz1/doc.txt",
    "/uploads/avatars/..%5ckyc%5cbiz1%5cdoc.txt",
    "/uploads/kyc%2fbiz1/doc.txt",
    "/uploads/KYC/biz1/doc.txt",
    "/UPLOADS/kyc/biz1/doc.txt",
    "/Uploads/%6byc/biz1/doc.txt",
    "/uploads/%252e%252e/kyc/biz1/doc.txt",
    "/uploads/avatars/%00/../../kyc/biz1/doc.txt",
    "/uploads/%E0%A4%A/kyc",
    "/uploads/platform-verification/biz1/doc.txt",
    "/uploads/platform/other/doc.txt",
    "/uploads/businesses/biz1/kyc/../../../kyc/biz1/doc.txt",
  ];
  for (const v of variants) {
    const r = await call("GET", v);
    assert.ok(!r.text.includes("KYC-CANARY"), `${v} served the canary`);
    assert.notEqual(r.status, 200, `${v} -> 200`);
  }
});
await check("resolvePublicUploadPath unit cases", async () => {
  assert.equal(resolvePublicUploadPath("/avatars/a.png"), "/avatars/a.png");
  assert.equal(resolvePublicUploadPath("//avatars//a.png"), "/avatars/a.png");
  assert.equal(resolvePublicUploadPath("/%6byc/a"), null);
  assert.equal(resolvePublicUploadPath("/avatars/%2e%2e/kyc/a"), null);
  assert.equal(resolvePublicUploadPath("/avatars/a%25b.png"), null);
  assert.equal(resolvePublicUploadPath("/avatars"), null);
  assert.equal(resolvePublicUploadPath("/%"), null);
});

__setOAuthIdentityVerifierForTests(null);
__setSendResendEmailOutcomeFnForTests(null);
server.close();
rmSync(uploadsRoot, { recursive: true, force: true });
await prisma.$disconnect();
console.log(`security-assurance-remediation: ${passed} checks passed`);
process.exit(0);
