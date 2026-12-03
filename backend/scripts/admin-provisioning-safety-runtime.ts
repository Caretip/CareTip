/**
 * Safety of the single platform-admin provisioning script (scripts/createAdmin.js), 2026-12-03:
 *   A  Supabase project identity (not just the shared pooler hostname)
 *   B  .env files can never silently replace the explicitly chosen target
 *   C  account + audit record are atomic; the password is shown only after commit
 *   D  existing protections (no promotion, no accidental reset, single SUPER_ADMIN) unchanged
 *
 * Disposable database only, synthetic accounts. Non-local URLs carry no credentials and every one
 * of them is refused before a connection would be opened.
 *
 * The end-to-end CLI checks (E*) run the real script in a child process. They create temporary
 * .env files, so they only run where NO real .env file exists (CI, a clean checkout); otherwise they
 * are reported as skipped and nothing is touched.
 *
 *   CARETIP_ISOLATED_POSTGRES_URL=postgresql://…@127.0.0.1:…/db npm run test:admin-provisioning-safety
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcrypt";

const ISOLATED_URL = process.env.DATABASE_URL ?? "";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(ISOLATED_URL)) {
  console.error("REFUSING: admin-provisioning-safety needs a disposable loopback database");
  process.exit(1);
}
console.info = () => {};

const { prisma } = await import("../src/prisma.js");
const target = await import("../src/lib/seedDatabaseTarget.js");
const seedEnv = await import("../src/lib/adminSeedEnvironment.js");
const { provisionPlatformAdminAccount, AdminProvisioningRefusedError } = await import("../src/services/adminProvisioning.service.js");

const backendRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const rnd = () => Math.random().toString(36).slice(2, 10);
let passed = 0;
let skipped = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`PASS ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL ${name}: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
  }
}

// Synthetic references (20 lower-case letters) — not real projects.
const REF_A = "aaaabbbbccccddddeeee";
const REF_B = "zzzzyyyyxxxxwwwwvvvv";
const POOLER = "aws-1-eu-central-1.pooler.supabase.com";
const poolerUrl = (ref: string, port = 6543) => `postgresql://postgres.${ref}@${POOLER}:${port}/postgres`;
const neverDb = { $queryRaw: async () => { throw new Error("must not connect"); } } as never;
const remoteEnv = (over: Record<string, string | undefined> = {}) => ({
  DATABASE_URL: poolerUrl(REF_A),
  ADMIN_SEED_TARGET_HOST: POOLER,
  ADMIN_SEED_PROJECT_REF: REF_A,
  ...over,
});

// ═══ A — project identity ═══
await check("A1 project reference is read from the pooler user name and from a direct db.<ref> host", () => {
  assert.equal(target.supabaseProjectRefFromUrl(poolerUrl(REF_A)), REF_A);
  assert.equal(target.supabaseProjectRefFromUrl(poolerUrl(REF_A, 5432)), REF_A);
  assert.equal(target.supabaseProjectRefFromUrl(`postgresql://postgres@db.${REF_B}.supabase.co:5432/postgres`), REF_B);
  for (const bad of [
    `postgresql://postgres@${POOLER}:6543/postgres`, // no reference
    `postgresql://postgres.short@${POOLER}:6543/postgres`, // malformed
    `postgresql://postgres.${REF_A}.extra@${POOLER}:6543/postgres`, // ambiguous
    `postgresql://postgres.${REF_A}@db.example.com:5432/postgres`, // not Supabase
    "not a url",
    "",
  ]) assert.equal(target.supabaseProjectRefFromUrl(bad), null, bad);
});
await check("A2 correct production project accepted (hostname + project reference), without connecting", async () => {
  const t = await target.assertAdminSeedTarget(neverDb, remoteEnv());
  assert.equal(t.isLocal, false);
  assert.equal(t.projectRef, REF_A);
  assert.deepEqual(target.assertNonLocalAdminSeedIdentity(remoteEnv({ ADMIN_SEED_PROJECT_REF: REF_A.toUpperCase() })), { urlHost: POOLER, projectRef: REF_A });
});
await check("A3 wrong Supabase project rejected although the pooler hostname matches", async () => {
  await assert.rejects(() => target.assertAdminSeedTarget(neverDb, remoteEnv({ ADMIN_SEED_PROJECT_REF: REF_B })), /different Supabase project/);
  await assert.rejects(() => target.assertAdminSeedTarget(neverDb, remoteEnv({ DATABASE_URL: poolerUrl(REF_B) })), /different Supabase project/);
});
await check("A4 missing or malformed ADMIN_SEED_PROJECT_REF rejected", async () => {
  for (const ref of [undefined, "", "true", "1", "short", `${REF_A}x`, "AAAA-BBBB-CCCC-DDDD-E"]) {
    await assert.rejects(() => target.assertAdminSeedTarget(neverDb, remoteEnv({ ADMIN_SEED_PROJECT_REF: ref })), /ADMIN_SEED_PROJECT_REF/, String(ref));
  }
});
await check("A5 undeterminable project rejected (no reference in the URL, or a non-Supabase host)", async () => {
  await assert.rejects(() => target.assertAdminSeedTarget(neverDb, remoteEnv({ DATABASE_URL: `postgresql://postgres@${POOLER}:6543/postgres` })), /cannot be determined/);
  const other = "postgresql://postgres@db.example-prod.co:5432/postgres";
  await assert.rejects(() => target.assertAdminSeedTarget(neverDb, { DATABASE_URL: other, ADMIN_SEED_TARGET_HOST: "db.example-prod.co", ADMIN_SEED_PROJECT_REF: REF_A }), /cannot be determined/);
});
await check("A6 hostname check still applies first (missing / boolean / other host)", async () => {
  for (const ack of [undefined, "1", "true", "yes", "aws-0-eu-central-1.pooler.supabase.com"]) {
    await assert.rejects(() => target.assertAdminSeedTarget(neverDb, remoteEnv({ ADMIN_SEED_TARGET_HOST: ack })), /ADMIN_SEED_TARGET_HOST/, String(ack));
  }
});
await check("A7 refusal messages never contain the URL, user name or reference values", async () => {
  const env = remoteEnv({ ADMIN_SEED_PROJECT_REF: REF_B });
  const err = await target.assertAdminSeedTarget(neverDb, env).catch((e) => e as Error);
  for (const secret of [env.DATABASE_URL, REF_A, REF_B, `postgres.${REF_A}`]) assert.ok(!err.message.includes(secret), "leaked value");
});
await check("A8 local databases keep their protections (tunnel refused, real local accepted)", async () => {
  const fake = (addr: string | null) => ({ $queryRaw: async () => [{ addr }] }) as never;
  await assert.rejects(() => target.assertDemoSeedTarget(fake("10.4.2.9"), { DATABASE_URL: "postgresql://u@127.0.0.1:6543/db" }));
  assert.equal((await target.assertAdminSeedTarget(fake("127.0.0.1/32"), { DATABASE_URL: "postgresql://u@localhost:5432/db" })).isLocal, true);
  // A loopback URL that reaches a remote server is not local: it then needs the full identity, which it cannot have.
  await assert.rejects(() => target.assertAdminSeedTarget(fake("10.4.2.9"), { DATABASE_URL: "postgresql://u@127.0.0.1:6543/db" }));
});

// ═══ B — environment precedence ═══
const LOCAL_A = "postgresql://postgres@127.0.0.1:5432/a";
const LOCAL_B = "postgresql://postgres@127.0.0.1:5432/b";
await check("B1 shell source: .env files are ignored entirely, even when they set DATABASE_URL", () => {
  const r = seedEnv.resolveAdminSeedEnvironment(
    { ADMIN_SEED_ENV_SOURCE: "shell", DATABASE_URL: poolerUrl(REF_A) },
    { backendEnv: { DATABASE_URL: poolerUrl(REF_B), ADMIN_SEED_PROJECT_REF: REF_B } },
  );
  assert.equal(r.source, "shell");
  assert.equal(r.env.DATABASE_URL, poolerUrl(REF_A));
  assert.equal(r.env.ADMIN_SEED_PROJECT_REF, undefined);
});
await check("B2 files source: a .env file that would replace the shell's DATABASE_URL is refused as ambiguous", () => {
  assert.throws(
    () => seedEnv.resolveAdminSeedEnvironment({ DATABASE_URL: LOCAL_A }, { backendEnv: { DATABASE_URL: LOCAL_B } }),
    /Ambiguous configuration: a \.env file would replace DATABASE_URL/,
  );
  // root .env never overrides, backend/.env does — the same precedence as the app
  assert.throws(() => seedEnv.resolveAdminSeedEnvironment({ ALLOW_ADMIN_PASSWORD_RESET: "false", DATABASE_URL: LOCAL_A }, { backendEnv: { ALLOW_ADMIN_PASSWORD_RESET: "true" } }), /ALLOW_ADMIN_PASSWORD_RESET/);
  assert.equal(seedEnv.resolveAdminSeedEnvironment({ DATABASE_URL: LOCAL_A }, { rootEnv: { DATABASE_URL: LOCAL_B } }).env.DATABASE_URL, LOCAL_A);
});
await check("B3 files source never selects a non-local database (from a file or from the shell)", () => {
  assert.throws(() => seedEnv.resolveAdminSeedEnvironment({}, { backendEnv: { DATABASE_URL: poolerUrl(REF_A) } }), /ADMIN_SEED_ENV_SOURCE=shell/);
  assert.throws(() => seedEnv.resolveAdminSeedEnvironment({ DATABASE_URL: poolerUrl(REF_A) }, {}), /ADMIN_SEED_ENV_SOURCE=shell/);
  assert.equal(seedEnv.resolveAdminSeedEnvironment({}, { backendEnv: { DATABASE_URL: LOCAL_B } }).env.DATABASE_URL, LOCAL_B);
});
await check("B4 invalid source value, and shell source without DATABASE_URL, are refused", () => {
  assert.throws(() => seedEnv.resolveAdminSeedEnvironment({ ADMIN_SEED_ENV_SOURCE: "both", DATABASE_URL: LOCAL_A }, {}), /must be "shell" or "files"/);
  assert.throws(() => seedEnv.resolveAdminSeedEnvironment({ ADMIN_SEED_ENV_SOURCE: "shell" }, { backendEnv: { DATABASE_URL: LOCAL_B } }), /must be set in the environment/);
});
await check("B5 the real file reader parses (never applies) .env files", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "caretip-envread-"));
  try {
    writeFileSync(path.join(dir, "backend.env"), `DATABASE_URL="${LOCAL_B}"\nADMIN_SEED_REASON=from-file\n`);
    const before = process.env.ADMIN_SEED_REASON;
    const files = seedEnv.readAdminSeedEnvFiles({ root: path.join(dir, "missing.env"), backend: path.join(dir, "backend.env") });
    assert.equal(files.rootEnv, undefined);
    assert.equal(files.backendEnv?.DATABASE_URL, LOCAL_B);
    assert.equal(process.env.ADMIN_SEED_REASON, before, "file values must not be applied to process.env");
    assert.throws(() => seedEnv.resolveAdminSeedEnvironment({ DATABASE_URL: LOCAL_A }, files), /Ambiguous/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
await check("B6 guard against module loading: strict (shell) counts appearing keys, files mode only changed ones", () => {
  assert.deepEqual(seedEnv.guardedKeysChanged({ DATABASE_URL: LOCAL_A }, { DATABASE_URL: LOCAL_A, ADMIN_SEED_PROJECT_REF: REF_A }, { strict: true }), ["ADMIN_SEED_PROJECT_REF"]);
  assert.deepEqual(seedEnv.guardedKeysChanged({ DATABASE_URL: LOCAL_A }, { DATABASE_URL: LOCAL_A, ADMIN_SEED_PROJECT_REF: REF_A }, { strict: false }), []);
  assert.deepEqual(seedEnv.guardedKeysChanged({ DATABASE_URL: LOCAL_A }, { DATABASE_URL: LOCAL_B }, { strict: false }), ["DATABASE_URL"]);
  assert.equal(seedEnv.redactDatabaseUrls(`at ${poolerUrl(REF_A)} failed`), "at <database-url> failed");
});

// ═══ Request validation (production requirements, no secrets on the command line) ═══
const email = "new.admin@provisioning.invalid";
const full = (over: Record<string, string | undefined> = {}) => ({
  ...remoteEnv(),
  ADMIN_SEED_CONFIRM_EMAIL: email,
  ALLOW_ADMIN_SEED_IN_PRODUCTION: "true",
  ADMIN_SEED_OPERATOR: "Operator",
  ADMIN_SEED_REASON: "Test",
  ...over,
});
await check("R1 complete non-local request accepted; NODE_ENV is irrelevant", () => {
  for (const nodeEnv of [undefined, "development", "production"]) {
    const r = seedEnv.validateAdminSeedRequest(full({ NODE_ENV: nodeEnv }), [email]);
    assert.equal(r.local, false);
    assert.equal(r.suppliedPassword, null);
  }
});
await check("R2 non-local: production enablement, operator and reason required even without NODE_ENV=production", () => {
  for (const k of ["ALLOW_ADMIN_SEED_IN_PRODUCTION", "ADMIN_SEED_OPERATOR", "ADMIN_SEED_REASON"]) {
    assert.throws(() => seedEnv.validateAdminSeedRequest(full({ [k]: undefined, NODE_ENV: "development" }), [email]), new RegExp(k), k);
  }
  assert.throws(() => seedEnv.validateAdminSeedRequest(full({ ALLOW_ADMIN_SEED_IN_PRODUCTION: "1" }), [email]));
});
await check("R3 confirmation must repeat the address; password arguments and chosen passwords on non-local refused", () => {
  assert.throws(() => seedEnv.validateAdminSeedRequest(full({ ADMIN_SEED_CONFIRM_EMAIL: undefined }), [email]), /ADMIN_SEED_CONFIRM_EMAIL/);
  assert.throws(() => seedEnv.validateAdminSeedRequest(full({ ADMIN_SEED_CONFIRM_EMAIL: "other@provisioning.invalid" }), [email]), /ADMIN_SEED_CONFIRM_EMAIL/);
  assert.throws(() => seedEnv.validateAdminSeedRequest(full(), [email, "Some!Password123"]), /shell history/);
  assert.throws(() => seedEnv.validateAdminSeedRequest(full({ ADMIN_INITIAL_PASSWORD: "Some!Password123" }), [email]), /always generated/);
  assert.throws(() => seedEnv.validateAdminSeedRequest(full(), []), /Usage/);
  assert.throws(() => seedEnv.validateAdminSeedRequest(full({ ADMIN_SEED_CONFIRM_EMAIL: "not-an-email" }), ["not-an-email"]), /not valid/);
});
await check("R4 local database: no production flags needed, chosen password allowed (>= 12)", () => {
  const r = seedEnv.validateAdminSeedRequest({ DATABASE_URL: LOCAL_A, ADMIN_SEED_CONFIRM_EMAIL: email, ADMIN_INITIAL_PASSWORD: "Local!Passw0rd1" }, [email]);
  assert.equal(r.local, true);
  assert.throws(() => seedEnv.validateAdminSeedRequest({ DATABASE_URL: LOCAL_A, ADMIN_SEED_CONFIRM_EMAIL: email, ADMIN_INITIAL_PASSWORD: "short" }, [email]), /12/);
  assert.throws(() => seedEnv.validateAdminSeedRequest({ DATABASE_URL: LOCAL_A, ADMIN_SEED_CONFIRM_EMAIL: email, NODE_ENV: "production" }, [email]), /ALLOW_ADMIN_SEED_IN_PRODUCTION/);
});

// ═══ C — atomic provisioning (real PostgreSQL, failures injected with database triggers) ═══
const PASSWORD = "Gen3rated!OneTime#Pass";
const HASH = await bcrypt.hash(PASSWORD, 4);
const base = { passwordHash: HASH, operator: "Test operator", reason: "test", allowMultipleSuperAdmins: true, allowPasswordReset: false };
const counts = async (addr: string) => {
  const u = await prisma.user.findUnique({ where: { email: addr }, select: { id: true } });
  return {
    user: u ? 1 : 0,
    settings: u ? await prisma.userSettings.count({ where: { userId: u.id } }) : 0,
    audit: await prisma.auditLog.count({ where: { action: { startsWith: "platform.admin." }, metadata: { contains: addr } } }) +
      (u ? await prisma.auditLog.count({ where: { userId: u.id, action: { endsWith: "_by_script" } } }) : 0),
  };
};

await prisma.$executeRawUnsafe(`
  CREATE OR REPLACE FUNCTION test_fail_marked_audit() RETURNS trigger AS $$
  BEGIN
    IF NEW.metadata LIKE '%FAIL_AUDIT%' THEN RAISE EXCEPTION 'injected audit failure'; END IF;
    RETURN NEW;
  END $$ LANGUAGE plpgsql`);
await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS test_fail_marked_audit ON audit_logs`);
await prisma.$executeRawUnsafe(`CREATE TRIGGER test_fail_marked_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION test_fail_marked_audit()`);
await prisma.$executeRawUnsafe(`
  CREATE OR REPLACE FUNCTION test_fail_marked_user() RETURNS trigger AS $$
  BEGIN
    IF NEW.email LIKE 'fail-create-%' THEN RAISE EXCEPTION 'injected account failure'; END IF;
    RETURN NEW;
  END $$ LANGUAGE plpgsql`);
await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS test_fail_marked_user ON "User"`);
await prisma.$executeRawUnsafe(`CREATE TRIGGER test_fail_marked_user BEFORE INSERT ON "User" FOR EACH ROW EXECUTE FUNCTION test_fail_marked_user()`);

await check("C1 audit write succeeds: account, settings row and audit record all exist; flags as required", async () => {
  const addr = `ok-${rnd()}@provisioning.invalid`;
  const r = await provisionPlatformAdminAccount(prisma, { ...base, email: addr });
  assert.equal(r.created, true);
  const u = await prisma.user.findUniqueOrThrow({ where: { id: r.userId } });
  assert.equal(u.role, "SUPER_ADMIN");
  assert.equal(u.isPlatformAdmin, true);
  assert.equal(u.isActive, true);
  assert.equal(u.emailVerified, true);
  assert.equal(u.passwordChangeRequired, true);
  assert.equal(u.twoFactorEnabled, false);
  assert.equal(await prisma.userSettings.count({ where: { userId: u.id } }), 1);
  const audit = await prisma.auditLog.findFirstOrThrow({ where: { userId: u.id, action: "platform.admin.created_by_script" } });
  assert.deepEqual(JSON.parse(audit.metadata!), { operator: "Test operator", reason: "test", via: "createAdmin" });
});
await check("C2 audit write fails: transaction rolls back, no account / settings / audit left behind", async () => {
  const addr = `auditfail-${rnd()}@provisioning.invalid`;
  await assert.rejects(() => provisionPlatformAdminAccount(prisma, { ...base, email: addr, reason: "FAIL_AUDIT" }), /injected audit failure/);
  assert.deepEqual(await counts(addr), { user: 0, settings: 0, audit: 0 });
});
await check("C3 account creation fails: nothing written, no orphan audit record", async () => {
  const addr = `fail-create-${rnd()}@provisioning.invalid`;
  const auditBefore = await prisma.auditLog.count();
  await assert.rejects(() => provisionPlatformAdminAccount(prisma, { ...base, email: addr }), /injected account failure/);
  assert.equal(await prisma.user.count({ where: { email: addr } }), 0);
  assert.equal(await prisma.auditLog.count(), auditBefore);
});
await check("C4 after a failure the same command simply works (nothing to clean up, recoverable)", async () => {
  const addr = `retry-${rnd()}@provisioning.invalid`;
  await assert.rejects(() => provisionPlatformAdminAccount(prisma, { ...base, email: addr, reason: "FAIL_AUDIT" }));
  const r = await provisionPlatformAdminAccount(prisma, { ...base, email: addr });
  assert.equal(r.created, true);
  assert.deepEqual(await counts(addr), { user: 1, settings: 1, audit: 1 });
});
await check("C5 password reset path is atomic too: audit failure leaves hash, sessions and token version untouched", async () => {
  const addr = `reset-${rnd()}@provisioning.invalid`;
  const { userId } = await provisionPlatformAdminAccount(prisma, { ...base, email: addr });
  await prisma.refreshToken.create({ data: { userId, tokenHash: `h-${rnd()}`, expiresAt: new Date(Date.now() + 3600_000) } });
  const before = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  const newHash = await bcrypt.hash("An0ther!OneTime#Pass", 4);
  await assert.rejects(() =>
    provisionPlatformAdminAccount(prisma, { ...base, email: addr, passwordHash: newHash, allowPasswordReset: true, reason: "FAIL_AUDIT" }),
  );
  const after = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  assert.equal(after.passwordHash, before.passwordHash);
  assert.equal(after.authTokenVersion, before.authTokenVersion);
  assert.equal(await prisma.refreshToken.count({ where: { userId, revokedAt: null } }), 1);
  // and the reset works when the audit write works
  const ok = await provisionPlatformAdminAccount(prisma, { ...base, email: addr, passwordHash: newHash, allowPasswordReset: true });
  assert.equal(ok.created, false);
  const reset = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  assert.equal(reset.passwordHash, newHash);
  assert.equal(reset.authTokenVersion, before.authTokenVersion + 1);
  assert.equal(await prisma.refreshToken.count({ where: { userId, revokedAt: null } }), 0);
});
await check("C6 no plaintext password is persisted (user row, settings, audit records)", async () => {
  const addr = `plain-${rnd()}@provisioning.invalid`;
  const { userId } = await provisionPlatformAdminAccount(prisma, { ...base, email: addr });
  const rows = JSON.stringify([
    await prisma.user.findUnique({ where: { id: userId } }),
    await prisma.userSettings.findMany({ where: { userId } }),
    await prisma.auditLog.findMany({ where: { userId } }),
  ]);
  assert.ok(!rows.includes(PASSWORD), "plaintext found");
  assert.ok(await bcrypt.compare(PASSWORD, (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).passwordHash!));
});

// ═══ D — existing protections ═══
await check("D1 a customer / manager account is never promoted", async () => {
  const addr = `customer-${rnd()}@provisioning.invalid`;
  await prisma.user.create({ data: { email: addr, passwordHash: HASH, role: "MANAGER", emailVerified: true } });
  for (const allowPasswordReset of [false, true]) {
    await assert.rejects(
      () => provisionPlatformAdminAccount(prisma, { ...base, email: addr, allowPasswordReset }),
      (e: unknown) => e instanceof AdminProvisioningRefusedError && e.code === "NOT_AN_ADMIN_ACCOUNT",
    );
  }
  const u = await prisma.user.findUniqueOrThrow({ where: { email: addr } });
  assert.equal(u.role, "MANAGER");
  assert.equal(u.isPlatformAdmin, false);
  assert.equal(u.passwordHash, HASH);
});
await check("D2 an existing admin is not reset by accident (needs ALLOW_ADMIN_PASSWORD_RESET)", async () => {
  const addr = `exists-${rnd()}@provisioning.invalid`;
  const { userId } = await provisionPlatformAdminAccount(prisma, { ...base, email: addr });
  const before = (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).passwordHash;
  await assert.rejects(
    () => provisionPlatformAdminAccount(prisma, { ...base, email: addr, passwordHash: "other" }),
    (e: unknown) => e instanceof AdminProvisioningRefusedError && e.code === "ADMIN_ALREADY_EXISTS",
  );
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).passwordHash, before);
});
await check("D3 without the :extra flag a second SUPER_ADMIN is refused", async () => {
  const addr = `second-${rnd()}@provisioning.invalid`;
  await assert.rejects(
    () => provisionPlatformAdminAccount(prisma, { ...base, email: addr, allowMultipleSuperAdmins: false }),
    (e: unknown) => e instanceof AdminProvisioningRefusedError && e.code === "OTHER_SUPER_ADMIN_EXISTS",
  );
  assert.equal(await prisma.user.count({ where: { email: addr } }), 0);
});

// ═══ E — the real script, end to end (only where no real .env file exists) ═══
const realEnvFiles = [path.join(backendRoot, ".env"), path.join(backendRoot, "..", ".env")].filter((p) => existsSync(p));
if (realEnvFiles.length > 0) {
  skipped = 4;
  console.log("SKIP E1–E4: a real .env file exists in this checkout; the CLI tests create temporary .env files and only run in a clean checkout.");
} else {
  const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
  const dbB = `prov_b_${rnd()}`;
  await prisma.$executeRawUnsafe(`CREATE DATABASE ${dbB}`);
  const urlB = ISOLATED_URL.replace(/\/[^/?]+(\?|$)/, `/${dbB}$1`);
  const backendEnvFile = path.join(backendRoot, ".env");
  const baseChildEnv: Record<string, string> = {};
  for (const k of ["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "windir", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ComSpec"]) {
    if (process.env[k]) baseChildEnv[k] = process.env[k]!;
  }
  const run = (args: string[], env: Record<string, string>) => {
    const r = spawnSync(process.execPath, [tsxCli, "scripts/createAdmin.js", ...args], {
      cwd: backendRoot,
      env: { ...baseChildEnv, ...env },
      encoding: "utf8",
      timeout: 120_000,
    });
    return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
  };
  const { PrismaClient } = await import("@prisma/client");
  const dbBClient = new PrismaClient({ datasources: { db: { url: urlB } } });
  try {
    // DB B is only a marker target: the fake .env points there. It never gets a schema; any write
    // attempt to it would fail loudly, and we additionally check it stayed empty.
    writeFileSync(backendEnvFile, `DATABASE_URL="${urlB}"\n`);

    await check("E1 default (files) mode: shell chose DB A, .env says DB B → refused as ambiguous, nothing written", () => {
      const addr = `e1-${rnd()}@provisioning.invalid`;
      const r = run([addr], { DATABASE_URL: ISOLATED_URL, ADMIN_SEED_CONFIRM_EMAIL: addr, ALLOW_MULTIPLE_SUPER_ADMINS: "true" });
      assert.equal(r.code, 1, r.out + r.err);
      assert.match(r.err, /Ambiguous configuration: a \.env file would replace DATABASE_URL/);
      assert.match(r.err, /Nothing was written/);
    });
    await check("E2 shell mode: .env pointing elsewhere is ignored; account created in the chosen DB; password printed once", async () => {
      const addr = `e2-${rnd()}@provisioning.invalid`;
      const r = run([addr], {
        ADMIN_SEED_ENV_SOURCE: "shell", DATABASE_URL: ISOLATED_URL, ADMIN_SEED_CONFIRM_EMAIL: addr, ALLOW_MULTIPLE_SUPER_ADMINS: "true",
        ADMIN_SEED_OPERATOR: "E2 operator", ADMIN_SEED_REASON: "e2e",
      });
      assert.equal(r.code, 0, r.out + r.err);
      const m = /One-time initial password \(shown once\): (\S+)/.exec(r.out);
      assert.ok(m, "password line");
      const pw = m![1];
      assert.equal(r.out.split(pw).length - 1, 1, "printed exactly once");
      assert.ok(!r.err.includes(pw), "never on stderr");
      assert.ok(!r.out.includes(ISOLATED_URL) && !r.err.includes(ISOLATED_URL), "URL never printed");
      const u = await prisma.user.findUniqueOrThrow({ where: { email: addr } });
      assert.ok(await bcrypt.compare(pw, u.passwordHash!));
      assert.ok(!JSON.stringify(await prisma.auditLog.findMany({ where: { userId: u.id } })).includes(pw));
      const tables = await dbBClient.$queryRaw<Array<{ n: bigint }>>`SELECT count(*)::bigint AS n FROM information_schema.tables WHERE table_schema = 'public'`;
      assert.equal(Number(tables[0].n), 0, "DB B untouched");
    });
    // Prisma's client loads <real location of node_modules/.prisma/client>/../../../.env on import.
    // E3 can only plant a key there when that is this checkout's backend/.env (not a linked node_modules).
    const prismaClientDir = path.dirname(
      createRequire(import.meta.url).resolve(".prisma/client/index.js", { paths: [path.dirname(createRequire(import.meta.url).resolve("@prisma/client"))] }),
    );
    const prismaEnvFile = path.resolve(prismaClientDir, "../../../.env");
    if (path.resolve(prismaEnvFile).toLowerCase() !== path.resolve(backendEnvFile).toLowerCase()) {
      skipped++;
      console.log("SKIP E3: node_modules is linked from another checkout, so Prisma reads that checkout's .env (not planted here).");
    } else await check("E3 shell mode: a target-deciding key appearing from .env during Prisma loading is refused", () => {
      writeFileSync(backendEnvFile, `ADMIN_SEED_PROJECT_REF=${REF_A}\n`);
      const addr = `e3-${rnd()}@provisioning.invalid`;
      const r = run([addr], { ADMIN_SEED_ENV_SOURCE: "shell", DATABASE_URL: ISOLATED_URL, ADMIN_SEED_CONFIRM_EMAIL: addr, ALLOW_MULTIPLE_SUPER_ADMINS: "true" });
      assert.equal(r.code, 1, r.out + r.err);
      assert.match(r.err, /loading modules changed ADMIN_SEED_PROJECT_REF/);
    });
    rmSync(backendEnvFile, { force: true });
    await check("E4 wrong Supabase project with matching hostname: refused before connecting, values not printed", () => {
      const addr = `e4-${rnd()}@provisioning.invalid`;
      const r = run([addr], {
        ADMIN_SEED_ENV_SOURCE: "shell", DATABASE_URL: poolerUrl(REF_B), ADMIN_SEED_TARGET_HOST: POOLER, ADMIN_SEED_PROJECT_REF: REF_A,
        ADMIN_SEED_CONFIRM_EMAIL: addr, ALLOW_ADMIN_SEED_IN_PRODUCTION: "true", ADMIN_SEED_OPERATOR: "o", ADMIN_SEED_REASON: "r", ALLOW_MULTIPLE_SUPER_ADMINS: "true",
      });
      assert.equal(r.code, 1, r.out + r.err);
      assert.match(r.err, /different Supabase project/);
      for (const v of [REF_A, REF_B, POOLER]) assert.ok(!(r.out + r.err).includes(v), "value printed");
    });
  } finally {
    rmSync(backendEnvFile, { force: true });
    await dbBClient.$disconnect();
    await prisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${dbB} WITH (FORCE)`);
  }
}

await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS test_fail_marked_audit ON audit_logs`);
await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS test_fail_marked_user ON "User"`);
await prisma.$disconnect();
console.log(`\nadmin-provisioning-safety: ${passed} passed, ${failures.length} failed${skipped ? `, ${skipped} skipped` : ""}`);
for (const f of failures) console.log(`  FAIL ${f}`);
process.exit(failures.length ? 1 : 0);
