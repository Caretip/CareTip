/**
 * Operator provisioning of a platform administrator (scripts/createAdmin.js).
 *
 * Every database write and its audit record happen in ONE transaction: either the account, its
 * settings row and the audit entry all exist, or none of them do. The caller shows the one-time
 * password only after the transaction has committed, so an operator can never be left with an
 * account whose password was never displayed. If anything fails, nothing was written and the same
 * command can simply be run again.
 *
 * Rules (unchanged from the original script): never promotes a non-admin account; never touches an
 * existing admin unless a password reset is explicitly allowed; only one SUPER_ADMIN unless
 * multiple are explicitly allowed.
 */
import type { PrismaClient } from "@prisma/client";

export type AdminProvisioningRefusal = "OTHER_SUPER_ADMIN_EXISTS" | "NOT_AN_ADMIN_ACCOUNT" | "ADMIN_ALREADY_EXISTS";

export class AdminProvisioningRefusedError extends Error {
  constructor(
    readonly code: AdminProvisioningRefusal,
    message: string,
  ) {
    super(message);
    this.name = "AdminProvisioningRefusedError";
  }
}

export type ProvisionPlatformAdminInput = {
  email: string;
  /** bcrypt hash; the plain password never reaches this module. */
  passwordHash: string;
  operator: string | null;
  reason: string | null;
  allowMultipleSuperAdmins: boolean;
  allowPasswordReset: boolean;
};

export async function provisionPlatformAdminAccount(
  db: PrismaClient,
  input: ProvisionPlatformAdminInput,
): Promise<{ userId: string; created: boolean }> {
  const email = input.email.trim().toLowerCase();
  return db.$transaction(
    async (tx) => {
      if (!input.allowMultipleSuperAdmins) {
        const other = await tx.user.findFirst({
          where: { role: "SUPER_ADMIN", email: { not: email } },
          select: { id: true },
        });
        if (other) {
          throw new AdminProvisioningRefusedError(
            "OTHER_SUPER_ADMIN_EXISTS",
            "Another SUPER_ADMIN already exists. Use npm run admin:create:extra to add a platform administrator.",
          );
        }
      }

      const existing = await tx.user.findUnique({
        where: { email },
        select: { id: true, role: true, isPlatformAdmin: true },
      });
      if (existing && (existing.role !== "SUPER_ADMIN" || !existing.isPlatformAdmin)) {
        throw new AdminProvisioningRefusedError(
          "NOT_AN_ADMIN_ACCOUNT",
          "Refusing to run: this email belongs to a non-admin account. Admins must be separate accounts.",
        );
      }
      if (existing && !input.allowPasswordReset) {
        throw new AdminProvisioningRefusedError(
          "ADMIN_ALREADY_EXISTS",
          "Refusing to run: this admin already exists. Set ALLOW_ADMIN_PASSWORD_RESET=true to issue a new one-time password.",
        );
      }

      const metadata = JSON.stringify({ operator: input.operator, reason: input.reason, via: "createAdmin" });

      if (existing) {
        await tx.user.update({
          where: { id: existing.id },
          data: { passwordHash: input.passwordHash, passwordChangeRequired: true, authTokenVersion: { increment: 1 } },
        });
        await tx.refreshToken.updateMany({
          where: { userId: existing.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        await tx.auditLog.create({
          data: { userId: existing.id, action: "platform.admin.password_reset_by_script", metadata },
        });
        return { userId: existing.id, created: false };
      }

      const user = await tx.user.create({
        data: {
          email,
          passwordHash: input.passwordHash,
          role: "SUPER_ADMIN",
          isPlatformAdmin: true,
          isActive: true,
          emailVerified: true,
          passwordChangeRequired: true,
        },
        select: { id: true },
      });
      await tx.userSettings.create({ data: { userId: user.id } });
      await tx.auditLog.create({
        data: { userId: user.id, action: "platform.admin.created_by_script", metadata },
      });
      return { userId: user.id, created: true };
    },
    // The transaction pooler can be slow from a remote shell; still short enough to never hold locks long.
    { maxWait: 10_000, timeout: 20_000 },
  );
}
