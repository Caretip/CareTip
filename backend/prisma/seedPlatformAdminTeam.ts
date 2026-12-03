import type { PrismaClient } from "@prisma/client";
import bcrypt from "bcrypt";
import { randomBytes } from "node:crypto";
import {
  assertAdminSeedTarget,
  generateInitialAdminPassword,
} from "../src/lib/seedDatabaseTarget.js";

export type PlatformAdminTeamMember = {
  email: string;
  displayName: string;
};

/**
 * Additional platform operators — same dashboard & data, separate logins and MFA.
 * DB role is SUPER_ADMIN + isPlatformAdmin (API label: platform_admin).
 */
export function getPlatformAdminTeamMembers(): PlatformAdminTeamMember[] {
  const raw = process.env.SEED_ADMIN_EMAILS?.trim();
  if (!raw) {
    throw new Error(
      "Set SEED_ADMIN_EMAILS (comma-separated platform admin emails) before seeding the admin team.",
    );
  }
  const emails = raw
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (emails.length === 0) {
    throw new Error("SEED_ADMIN_EMAILS must contain at least one email address.");
  }
  return emails.map((email) => ({
    email,
    displayName: email.split("@")[0] ?? email,
  }));
}

/** True when SEED_ADMIN_EMAILS names at least one address (the demo seed only seeds the team then). */
export function hasPlatformAdminTeamConfigured(): boolean {
  return Boolean(process.env.SEED_ADMIN_EMAILS?.split(",").some((e) => e.trim()));
}

export type SeedPlatformAdminTeamResult = {
  created: string[];
  updated: string[];
  passwordReset: string[];
  passwordPreserved: string[];
  /** Deactivated admins are left exactly as they are (never re-activated by a seed). */
  skippedInactive: string[];
  /**
   * One-time initial passwords, unique per admin, for accounts created or reset by this run.
   * Shown once to the operator; the admin must replace it (and enrol MFA) at first sign-in.
   */
  initialPasswords: Record<string, string>;
};

/**
 * Idempotent: creates missing team admins and, only when asked, resets passwords. Never promotes a
 * non-admin account, never re-activates a deactivated admin, never touches MFA.
 *
 * Admin security phase 1 (2026-12-03):
 * - each created/reset admin gets its own random initial password (no shared SEED_ADMIN_PASSWORD);
 * - `passwordChangeRequired` blocks platform access until the admin sets their own password;
 * - the database target is checked (local, or the exact host in ADMIN_SEED_TARGET_HOST plus the Supabase project in ADMIN_SEED_PROJECT_REF);
 * - every provisioning step leaves an audit row.
 */
export async function seedPlatformAdminTeam(
  prisma: PrismaClient,
  options: { resetPasswords?: boolean; operator?: string | null; reason?: string | null } = {},
): Promise<SeedPlatformAdminTeamResult> {
  await assertAdminSeedTarget(prisma);
  const resetPasswords = options.resetPasswords === true;
  const members = getPlatformAdminTeamMembers();
  const result: SeedPlatformAdminTeamResult = {
    created: [],
    updated: [],
    passwordReset: [],
    passwordPreserved: [],
    skippedInactive: [],
    initialPasswords: {},
  };
  const auditMeta = (extra: Record<string, unknown>) =>
    JSON.stringify({ operator: options.operator ?? null, reason: options.reason ?? null, source: "seedPlatformAdminTeam", ...extra });

  for (const member of members) {
    const email = member.email.toLowerCase();
    const existing = await prisma.user.findUnique({
      where: { email },
      select: { id: true, role: true, isPlatformAdmin: true, isActive: true, accountStatus: true },
    });
    if (existing && (existing.role !== "SUPER_ADMIN" || existing.isPlatformAdmin !== true)) {
      throw new Error("Refusing to seed: this email belongs to a non-admin account. Admins must be separate accounts.");
    }
    if (existing && (existing.isActive !== true || existing.accountStatus !== "active")) {
      result.skippedInactive.push(email);
      continue;
    }

    if (!existing) {
      const password = generateInitialAdminPassword(randomBytes);
      const user = await prisma.user.create({
        data: {
          email,
          passwordHash: await bcrypt.hash(password, 10),
          role: "SUPER_ADMIN",
          isPlatformAdmin: true,
          isActive: true,
          emailVerified: true,
          hasCompletedOnboarding: true,
          passwordChangeRequired: true,
          twoFactorEnabled: false,
          twoFactorSecret: null,
          twoFactorTempSecret: null,
        },
        select: { id: true },
      });
      await prisma.userSettings.upsert({ where: { userId: user.id }, create: { userId: user.id }, update: {} });
      await prisma.auditLog.create({
        data: { userId: user.id, action: "platform.admin.created_by_script", metadata: auditMeta({}) },
      });
      result.created.push(email);
      result.passwordReset.push(email);
      result.initialPasswords[email] = password;
      continue;
    }

    result.updated.push(email);
    if (!resetPasswords) {
      result.passwordPreserved.push(email);
      continue;
    }
    const password = generateInitialAdminPassword(randomBytes);
    await prisma.user.update({
      where: { id: existing.id },
      // Never wipe MFA on re-seed — each admin keeps their own authenticator setup.
      data: {
        passwordHash: await bcrypt.hash(password, 10),
        passwordChangeRequired: true,
        authTokenVersion: { increment: 1 },
      },
    });
    await prisma.refreshToken.updateMany({ where: { userId: existing.id, revokedAt: null }, data: { revokedAt: new Date() } });
    await prisma.auditLog.create({
      data: { userId: existing.id, action: "platform.admin.password_reset_by_script", metadata: auditMeta({}) },
    });
    result.passwordReset.push(email);
    result.initialPasswords[email] = password;
  }

  return result;
}

export async function listPlatformAdminAccounts(prisma: PrismaClient) {
  return prisma.user.findMany({
    where: { role: "SUPER_ADMIN", isPlatformAdmin: true },
    select: {
      email: true,
      isActive: true,
      twoFactorEnabled: true,
      passwordChangeRequired: true,
      createdAt: true,
    },
    orderBy: { createdAt: "asc" },
  });
}
