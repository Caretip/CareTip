/**
 * Session validation after the 2026-12-25 performance audit: the user row, the refresh session and
 * (support view) the impersonating admin load in ONE parallel step, and every outcome is unchanged.
 * Uses the authMiddleware test store (no database reads for the checks themselves).
 * Run: node scripts/safe-test.mjs test:auth-session-parallel  (from backend/)
 */
import assert from "node:assert/strict";
import { Role } from "@prisma/client";
import {
  authMiddleware,
  authMiddlewareTestHooks,
  validateAccessSession,
  type AuthenticatedUserRow,
  type JwtPayload,
} from "../src/middleware/auth.middleware.js";

const READ_DELAY_MS = 40;
let inFlight = 0;
let maxInFlight = 0;
let sessionReads = 0;
let userReads = 0;

type SessionRow = { userId: string; revokedAt: Date | null; expiresAt: Date };
const users = new Map<string, AuthenticatedUserRow>();
const sessions = new Map<string, SessionRow>();

async function delayed<T>(value: T): Promise<T> {
  inFlight += 1;
  maxInFlight = Math.max(maxInFlight, inFlight);
  await new Promise((r) => setTimeout(r, READ_DELAY_MS));
  inFlight -= 1;
  return value;
}

authMiddlewareTestHooks.setDb({
  user: {
    findUnique: ({ where }) => {
      userReads += 1;
      return delayed(users.get(where.id) ?? null);
    },
  },
  refreshToken: {
    findUnique: ({ where }) => {
      sessionReads += 1;
      return delayed(sessions.get(where.id) ?? null);
    },
  },
});

function user(id: string, patch: Partial<AuthenticatedUserRow> = {}): AuthenticatedUserRow {
  const row: AuthenticatedUserRow = {
    id,
    authTokenVersion: 3,
    isActive: true,
    accountStatus: "active",
    role: Role.MANAGER,
    emailVerified: true,
    isPlatformAdmin: false,
    hasCompletedOnboarding: true,
    onboardingCompletedAt: new Date(),
    passwordChangeRequired: false,
    preferredLocale: "de",
    ...patch,
  };
  users.set(id, row);
  return row;
}
const future = () => new Date(Date.now() + 3_600_000);

user("u1");
sessions.set("s1", { userId: "u1", revokedAt: null, expiresAt: future() });
sessions.set("s-revoked", { userId: "u1", revokedAt: new Date(), expiresAt: future() });
sessions.set("s-expired", { userId: "u1", revokedAt: null, expiresAt: new Date(Date.now() - 1000) });
sessions.set("s-other", { userId: "someone-else", revokedAt: null, expiresAt: future() });
user("u-inactive", { isActive: false });
sessions.set("s-inactive", { userId: "u-inactive", revokedAt: null, expiresAt: future() });
user("u-suspended", { accountStatus: "suspended" });
sessions.set("s-suspended", { userId: "u-suspended", revokedAt: null, expiresAt: future() });
user("admin", { role: Role.SUPER_ADMIN, isPlatformAdmin: true, authTokenVersion: 7 });
user("admin-demoted", { role: Role.MANAGER, isPlatformAdmin: false, authTokenVersion: 7 });
user("u-admin-target", { role: Role.SUPER_ADMIN, isPlatformAdmin: true });
sessions.set("s-admin-target", { userId: "u-admin-target", revokedAt: null, expiresAt: future() });

const base: JwtPayload = { sub: "u1", role: Role.MANAGER, type: "access", sid: "s1", tv: 3 };
let failures = 0;

async function check(name: string, payload: JwtPayload, expected: string | null, opts?: { parallel?: number }) {
  inFlight = 0;
  maxInFlight = 0;
  const t0 = performance.now();
  const { staleCode } = await validateAccessSession(payload);
  const ms = performance.now() - t0;
  try {
    assert.equal(staleCode, expected, `${name}: outcome`);
    if (opts?.parallel) {
      assert.equal(maxInFlight, opts.parallel, `${name}: ${opts.parallel} reads in flight together`);
      assert.ok(ms < READ_DELAY_MS * 1.9, `${name}: one round trip, not ${opts.parallel} (${Math.round(ms)}ms)`);
    }
    console.log(`  ok  ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`  FAIL ${name}: ${(err as Error).message}`);
  }
}

console.log("validateAccessSession");
await check("valid session: user + session in one parallel step", base, null, { parallel: 2 });
await check("revoked session", { ...base, sid: "s-revoked" }, "SESSION_STALE");
await check("expired session", { ...base, sid: "s-expired" }, "SESSION_STALE");
await check("session of another user", { ...base, sid: "s-other" }, "SESSION_STALE");
await check("unknown session", { ...base, sid: "nope" }, "SESSION_STALE");
await check("token version changed (logout everywhere / password change)", { ...base, tv: 2 }, "SESSION_STALE");
await check("deactivated user", { ...base, sub: "u-inactive", sid: "s-inactive" }, "Authentication required");
await check("suspended account", { ...base, sub: "u-suspended", sid: "s-suspended" }, "Authentication required");
await check("unknown user", { ...base, sub: "ghost" }, "Authentication required");
await check(
  "support view, admin still authorized: three reads in one step",
  { ...base, type: "impersonation", impersonatedBy: "admin", itv: 7 },
  null,
  { parallel: 3 },
);
await check(
  "support view, admin demoted",
  { ...base, type: "impersonation", impersonatedBy: "admin-demoted", itv: 7 },
  "SESSION_STALE",
);
await check(
  "support view, admin token version changed",
  { ...base, type: "impersonation", impersonatedBy: "admin", itv: 6 },
  "SESSION_STALE",
);
await check(
  "support view never targets a platform admin",
  { ...base, sub: "u-admin-target", sid: "s-admin-target", type: "impersonation", impersonatedBy: "admin", itv: 7 },
  "SESSION_STALE",
);

sessionReads = 0;
const before = sessionReads;
await check("token without sid: no session read", { sub: "u1", role: Role.MANAGER, type: "access", tv: 3 }, null);
try {
  assert.equal(sessionReads, before, "no refresh-session read without sid");
  console.log("  ok  no refresh-session read without sid");
} catch (err) {
  failures += 1;
  console.error(`  FAIL ${(err as Error).message}`);
}

// authMiddleware: one user read per request (row reused downstream), 503 when the store fails.
console.log("authMiddleware");
{
  const failingDb = {
    user: { findUnique: () => Promise.reject(new Error("db down")) },
    refreshToken: { findUnique: () => Promise.resolve(null) },
  };
  authMiddlewareTestHooks.setDb(failingDb as never);
  const { signJwt, ACCESS_JWT_TYPE } = await import("../src/lib/jwtConfig.js");
  const token = signJwt({ sub: "u1", role: "MANAGER", type: ACCESS_JWT_TYPE, sid: "s1", tv: 3 }, 60);
  const status = await new Promise<number>((resolve) => {
    const res = {
      status(code: number) {
        resolve(code);
        return { json: () => undefined };
      },
    };
    authMiddleware({ headers: { authorization: `Bearer ${token}` } } as never, res as never, () => resolve(200));
  });
  try {
    assert.equal(status, 503, "session store unreachable → 503 AUTH_UNAVAILABLE, never a pass");
    console.log("  ok  store failure answers 503, request not authenticated");
  } catch (err) {
    failures += 1;
    console.error(`  FAIL ${(err as Error).message}`);
  }
}

authMiddlewareTestHooks.setDb(null);
if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall session checks passed");
process.exit(0);
