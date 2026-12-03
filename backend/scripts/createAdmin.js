/**
 * Create one platform administrator (role SUPER_ADMIN, isPlatformAdmin, active, verified email,
 * password change required, MFA enrolled at first sign-in). Runbook: docs/ops/add-platform-admin.md.
 *
 *   cd backend
 *   npm run admin:create:extra -- <email>      (when a SUPER_ADMIN already exists)
 *   npm run admin:create -- <email>            (the very first administrator)
 *
 * Environment (decided explicitly, see src/lib/adminSeedEnvironment.ts):
 *   ADMIN_SEED_ENV_SOURCE=shell   only the shell environment is used, no .env file is read.
 *                                 Required for any non-local database.
 *   ADMIN_SEED_CONFIRM_EMAIL      must repeat the email address (mistyped-target guard; NOT authentication).
 * Non-local database, in addition (checked before any connection is opened):
 *   ALLOW_ADMIN_SEED_IN_PRODUCTION=true, ADMIN_SEED_TARGET_HOST=<exact hostname>,
 *   ADMIN_SEED_PROJECT_REF=<20-character Supabase project reference>,
 *   ADMIN_SEED_OPERATOR, ADMIN_SEED_REASON.
 *
 * The account, its settings row and the audit record are written in one transaction; the generated
 * one-time password is printed once, only after that transaction has committed. Passwords are
 * never accepted on the command line, and never printed anywhere else.
 *
 * Authorization: running this requires the target database's credentials (DATABASE_URL). Whoever
 * holds them can already write to the database directly, so no value checked by this script can
 * authenticate the operator. Access control is: who holds the production database credentials and
 * who can open a Render Shell. Every run is recorded in audit_logs with operator and reason.
 */
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcrypt";
import {
  guardedKeysChanged,
  readAdminSeedEnvFiles,
  redactDatabaseUrls,
  resolveAdminSeedEnvironment,
  validateAdminSeedRequest,
} from "../src/lib/adminSeedEnvironment.js";
import {
  assertAdminSeedTarget,
  assertNonLocalAdminSeedIdentity,
  databaseUrlHost,
  generateInitialAdminPassword,
  SeedTargetRefusedError,
  supabaseProjectRefFromUrl,
} from "../src/lib/seedDatabaseTarget.js";

const backendRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

class Refused extends Error {}

async function main() {
  // 1. Environment: snapshot first, then decide explicitly (no implicit .env loading).
  const shellSnapshot = { ...process.env };
  const shellOnly = shellSnapshot.ADMIN_SEED_ENV_SOURCE?.trim().toLowerCase() === "shell";
  const files = shellOnly
    ? {}
    : readAdminSeedEnvFiles({ root: path.join(backendRoot, "..", ".env"), backend: path.join(backendRoot, ".env") });
  const { env, source } = resolveAdminSeedEnvironment(shellSnapshot, files);

  // 2. Request and target identity: all checks that need no connection.
  const request = validateAdminSeedRequest(env, process.argv.slice(2));
  if (!request.local) assertNonLocalAdminSeedIdentity(env);

  // 3. Load Prisma. Its client fills process.env from backend/.env on import (never overriding):
  //    a target-deciding key must not appear or change because of that.
  const { PrismaClient } = await import("@prisma/client");
  const changed = guardedKeysChanged(shellSnapshot, process.env, { strict: source === "shell" });
  if (changed.length > 0) {
    throw new Refused(
      `Refusing to run: loading modules changed ${changed.join(", ")} (a .env file supplied it). ` +
        "Remove it from the .env file or run from a directory without one.",
    );
  }

  // 4. The exact URL the client will use, re-checked after normalization.
  let url = env.DATABASE_URL.trim();
  if (!request.local) {
    const { getDatabaseUrlForPrisma } = await import("../src/databaseUrl.js");
    url = getDatabaseUrlForPrisma();
    if (
      databaseUrlHost(url) !== databaseUrlHost(env.DATABASE_URL) ||
      supabaseProjectRefFromUrl(url) !== supabaseProjectRefFromUrl(env.DATABASE_URL)
    ) {
      throw new Refused("Refusing to run: the normalized database URL no longer matches the verified target.");
    }
  }

  const db = new PrismaClient({ datasources: { db: { url } }, log: ["error"] });
  try {
    // Local: proves the server itself is local (tunnel check). Non-local: identity again, no query.
    await assertAdminSeedTarget(db, env);
    console.log(
      request.local
        ? "Target: local database (verified)."
        : "Target: non-local database; hostname matches ADMIN_SEED_TARGET_HOST and project matches ADMIN_SEED_PROJECT_REF.",
    );

    const password = request.suppliedPassword ?? generateInitialAdminPassword(randomBytes);
    const passwordHash = await bcrypt.hash(password, 12);
    const { provisionPlatformAdminAccount } = await import("../src/services/adminProvisioning.service.js");
    const result = await provisionPlatformAdminAccount(db, {
      email: request.email,
      passwordHash,
      operator: request.operator,
      reason: request.reason,
      allowMultipleSuperAdmins: request.allowMultipleSuperAdmins,
      allowPasswordReset: request.allowPasswordReset,
    });

    // Only reached after the transaction committed.
    console.log(
      result.created
        ? "Platform administrator created (account, settings and audit record in one transaction)."
        : "New one-time password issued; all sessions of this administrator were ended.",
    );
    console.log("At first sign-in: enrol MFA, then set a new password.");
    if (!request.suppliedPassword) {
      console.log(`One-time initial password (shown once): ${password}`);
    }
  } finally {
    await db.$disconnect().catch(() => {});
  }
}

main().catch((e) => {
  const name = e?.name ?? "";
  if (e instanceof Refused || e instanceof SeedTargetRefusedError || name === "AdminProvisioningRefusedError") {
    console.error(e.message);
    console.error("Nothing was written.");
    process.exit(1);
  }
  const msg = redactDatabaseUrls(String(e?.message ?? e));
  if (msg.includes("invalid input value for enum") && msg.includes("SUPER_ADMIN")) {
    console.error("The database Role enum is missing SUPER_ADMIN: the migrations are not applied (npm run db:migrate:deploy).");
    process.exit(1);
  }
  console.error(`Failed${e?.code ? ` (${e.code})` : ""}: ${msg}`);
  console.error(
    "Account and audit record are written in one transaction, so normally nothing was written: fix the cause and run the same command again.\n" +
      "If the rerun says the administrator already exists, the connection dropped after the commit: run again with " +
      "ALLOW_ADMIN_PASSWORD_RESET=true to issue a new one-time password (the old one was never shown).",
  );
  process.exit(1);
});
