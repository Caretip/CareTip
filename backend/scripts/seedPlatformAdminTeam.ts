/**
 * Idempotent seed for additional platform admin accounts (shared platform, separate logins).
 *
 * Creates the accounts listed in SEED_ADMIN_EMAILS (comma-separated) that do not exist yet. Each new
 * admin gets its own random one-time password, printed once below. At first sign-in the admin must
 * enrol MFA and then replace that password before any platform access.
 *
 * Requirements:
 *   SEED_ADMIN_EMAILS, ADMIN_SEED_SECRET (≥ 8 chars)
 *   Non-local database: ADMIN_SEED_TARGET_HOST=<exact hostname of DATABASE_URL>
 *   Production (NODE_ENV=production): also ALLOW_ADMIN_SEED_IN_PRODUCTION=true
 *   Optional for the audit record: ADMIN_SEED_OPERATOR, ADMIN_SEED_REASON
 *
 * SEED_ADMIN_PASSWORD is no longer used: a shared initial password is not allowed.
 *
 * Usage (from backend/):
 *   npm run admin:seed-team
 *   npm run admin:seed-team -- --reset-passwords   (new one-time password for each listed admin)
 */
import "dotenv/config";
import "../src/loadEnv.js";
import { prisma } from "../src/prisma.js";
import {
  getPlatformAdminTeamMembers,
  listPlatformAdminAccounts,
  seedPlatformAdminTeam,
} from "../prisma/seedPlatformAdminTeam.js";

const seedSecret = process.env.ADMIN_SEED_SECRET?.trim();
if (!seedSecret || seedSecret.length < 8) {
  console.error(
    "Refusing to run: set ADMIN_SEED_SECRET in your environment (at least 8 characters).",
  );
  process.exit(1);
}

if (process.env.NODE_ENV === "production" && process.env.ALLOW_ADMIN_SEED_IN_PRODUCTION !== "true") {
  console.error(
    "Refusing to run in production. Set ALLOW_ADMIN_SEED_IN_PRODUCTION=true only when intentional.",
  );
  process.exit(1);
}

if (process.env.SEED_ADMIN_PASSWORD?.trim()) {
  console.warn("Note: SEED_ADMIN_PASSWORD is ignored. Each admin now gets a unique one-time password.\n");
}

const resetPasswords = process.argv.includes("--reset-passwords");

try {
  getPlatformAdminTeamMembers();
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}

async function main() {
  console.log("Seeding platform admin team (idempotent)…\n");

  const result = await seedPlatformAdminTeam(prisma, {
    resetPasswords,
    operator: process.env.ADMIN_SEED_OPERATOR?.trim() || null,
    reason: process.env.ADMIN_SEED_REASON?.trim() || null,
  });

  if (result.created.length) console.log("Created:", result.created.join(", "));
  if (result.passwordPreserved.length) {
    console.log("Passwords preserved (existing admins):", result.passwordPreserved.join(", "));
  }
  if (result.skippedInactive.length) {
    console.log("Left unchanged (deactivated — never re-activated by a seed):", result.skippedInactive.join(", "));
  }

  const issued = Object.entries(result.initialPasswords);
  if (issued.length) {
    console.log("\nOne-time initial passwords — shown ONCE. Hand each one only to its owner, over a separate channel:");
    for (const [email, password] of issued) console.log(`  ${email}  ${password}`);
  }

  const admins = await listPlatformAdminAccounts(prisma);
  console.log("\nAll platform admins in database:");
  for (const row of admins) {
    console.log(
      `  ${row.email} | active=${row.isActive} | mfa=${row.twoFactorEnabled ? "enabled" : "not yet"} | password change pending=${row.passwordChangeRequired}`,
    );
  }

  console.log("\nNext steps for each new admin:");
  console.log("  1. Sign in at /platform-admin/login with the one-time password.");
  console.log("  2. Enrol an authenticator app (required).");
  console.log("  3. Set their own password when asked. Platform access opens after that.");
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
