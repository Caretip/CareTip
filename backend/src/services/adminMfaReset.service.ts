/**
 * Two-person reset of a platform administrator's MFA (admin security phase 1, 2026-12-03 — F3).
 *
 *   1. Admin A opens a request for admin T: a written reason and A's own TOTP.
 *   2. A different admin B (never A, never T) approves with B's own TOTP.
 *   3. One transaction closes the request and clears T's factor; T is signed out everywhere and
 *      told by email. T enrols a new factor at the next sign-in.
 *
 * The request row is the durable record (initiator, approver/rejecter, target, reason, timestamps);
 * every step also writes an audit entry. At most one open request per target (unique
 * pendingTargetId). Requests expire after 24 hours. Business users keep the single-admin reset in
 * platform.service.ts — only platform admins are routed here.
 */
import { prisma } from "../prisma.js";
import { verifyAndConsumeTotp } from "./mfaLogin.service.js";
import { writeAuditLog, writeAuditLogStrict } from "./audit.service.js";
import { terminateUserSessions } from "./accountAccess.service.js";
import { notifySecurityChange } from "./accountEmailChange.service.js";

export const ADMIN_MFA_RESET_TTL_MS = 24 * 60 * 60 * 1000;

export type AdminMfaResetErrorCode =
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "ALREADY_PENDING"
  | "ALREADY_DECIDED"
  | "EXPIRED"
  | "SELF_APPROVAL"
  | "INVALID_INPUT"
  | "UNAVAILABLE";

export class AdminMfaResetError extends Error {
  constructor(
    readonly code: AdminMfaResetErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AdminMfaResetError";
  }
}

export function isPlatformAdminTarget(user: { role: string; isPlatformAdmin: boolean }): boolean {
  return user.role === "SUPER_ADMIN" || user.isPlatformAdmin === true;
}

/** The acting admin is an active, enrolled platform admin and proves their own current code. */
export async function proveActingAdminFactor(adminUserId: string, code: unknown): Promise<void> {
  const admin = await prisma.user.findUnique({
    where: { id: adminUserId },
    select: {
      role: true,
      isPlatformAdmin: true,
      isActive: true,
      accountStatus: true,
      passwordChangeRequired: true,
      twoFactorEnabled: true,
      twoFactorSecret: true,
    },
  });
  if (
    !admin ||
    admin.role !== "SUPER_ADMIN" ||
    !admin.isPlatformAdmin ||
    !admin.isActive ||
    admin.accountStatus !== "active" ||
    admin.passwordChangeRequired ||
    !admin.twoFactorEnabled ||
    !admin.twoFactorSecret
  ) {
    throw new AdminMfaResetError("FORBIDDEN", "Insufficient permissions");
  }
  const check = await verifyAndConsumeTotp(adminUserId, admin.twoFactorSecret, typeof code === "string" ? code : "");
  if (check === "unavailable") throw new AdminMfaResetError("UNAVAILABLE", "Please try again.");
  if (check !== "ok") throw new AdminMfaResetError("FORBIDDEN", "Insufficient permissions");
}

/** Close requests whose window passed, so they neither block a new request nor get approved. */
async function expireStaleRequests(now: Date, targetUserId?: string): Promise<void> {
  await prisma.adminMfaResetRequest.updateMany({
    where: { status: "pending", expiresAt: { lte: now }, ...(targetUserId ? { targetUserId } : {}) },
    data: { status: "expired", pendingTargetId: null },
  });
}

/** Step 1 — called by platform.service when the reset target is a platform admin (factor already proven). */
export async function openAdminMfaResetRequest(input: {
  initiatorUserId: string;
  targetUserId: string;
  reason: string;
  now?: Date;
}): Promise<{ requestId: string; expiresAt: Date }> {
  const now = input.now ?? new Date();
  const reason = input.reason.trim().slice(0, 500);
  if (!reason) throw new AdminMfaResetError("INVALID_INPUT", "A reason is required.");
  if (input.initiatorUserId === input.targetUserId) throw new AdminMfaResetError("FORBIDDEN", "Insufficient permissions");
  await expireStaleRequests(now, input.targetUserId);
  const expiresAt = new Date(now.getTime() + ADMIN_MFA_RESET_TTL_MS);
  let row: { id: string };
  try {
    row = await prisma.adminMfaResetRequest.create({
      data: {
        targetUserId: input.targetUserId,
        pendingTargetId: input.targetUserId,
        reason,
        initiatedById: input.initiatorUserId,
        expiresAt,
      },
      select: { id: true },
    });
  } catch (err) {
    if ((err as { code?: unknown })?.code === "P2002") {
      throw new AdminMfaResetError("ALREADY_PENDING", "A reset for this administrator is already waiting for approval.");
    }
    throw err;
  }
  await writeAuditLogStrict({
    userId: input.initiatorUserId,
    action: "mfa.admin_reset.requested",
    metadata: JSON.stringify({ requestId: row.id, targetUserId: input.targetUserId, reason }),
  });
  return { requestId: row.id, expiresAt };
}

/** Step 2 — a second, different admin approves with their own factor; the reset happens atomically. */
export async function approveAdminMfaResetRequest(input: {
  requestId: string;
  approverUserId: string;
  code: unknown;
  now?: Date;
}): Promise<void> {
  const now = input.now ?? new Date();
  const request = await prisma.adminMfaResetRequest.findUnique({
    where: { id: input.requestId },
    select: { id: true, status: true, expiresAt: true, initiatedById: true, targetUserId: true, reason: true },
  });
  if (!request) throw new AdminMfaResetError("NOT_FOUND", "Request not found");
  if (request.status !== "pending") throw new AdminMfaResetError("ALREADY_DECIDED", "This request has already been decided.");
  if (request.expiresAt <= now) {
    await expireStaleRequests(now, request.targetUserId);
    throw new AdminMfaResetError("EXPIRED", "This request has expired. Open a new one.");
  }
  if (input.approverUserId === request.initiatedById) {
    throw new AdminMfaResetError("SELF_APPROVAL", "A different administrator must approve this reset.");
  }
  if (input.approverUserId === request.targetUserId) {
    throw new AdminMfaResetError("FORBIDDEN", "Insufficient permissions");
  }
  await proveActingAdminFactor(input.approverUserId, input.code);

  const target = await prisma.$transaction(async (tx) => {
    // Atomic claim: of two concurrent approvals, exactly one moves the row out of "pending".
    const claimed = await tx.adminMfaResetRequest.updateMany({
      where: { id: request.id, status: "pending", expiresAt: { gt: now } },
      data: { status: "completed", pendingTargetId: null, approvedById: input.approverUserId, approvedAt: now },
    });
    if (claimed.count !== 1) {
      throw new AdminMfaResetError("ALREADY_DECIDED", "This request has already been decided.");
    }
    return tx.user.update({
      where: { id: request.targetUserId },
      data: { twoFactorEnabled: false, twoFactorSecret: null, twoFactorTempSecret: null },
      select: { id: true, email: true, preferredLocale: true },
    });
  });

  await terminateUserSessions(target.id);
  await writeAuditLog({
    userId: input.approverUserId,
    action: "mfa.admin_reset.approved",
    metadata: JSON.stringify({
      requestId: request.id,
      targetUserId: target.id,
      initiatedById: request.initiatedById,
      approvedById: input.approverUserId,
      reason: request.reason,
    }),
  });
  await notifySecurityChange("mfa_reset_by_admin", target.email, target.preferredLocale).catch(() => undefined);
}

/** Any platform admin (including the initiator) may reject an open request. Nothing changes on the target. */
export async function rejectAdminMfaResetRequest(input: {
  requestId: string;
  adminUserId: string;
  reason: unknown;
  now?: Date;
}): Promise<void> {
  const now = input.now ?? new Date();
  const reason = typeof input.reason === "string" ? input.reason.trim().slice(0, 500) : "";
  if (!reason) throw new AdminMfaResetError("INVALID_INPUT", "A reason is required.");
  const closed = await prisma.adminMfaResetRequest.updateMany({
    where: { id: input.requestId, status: "pending" },
    data: { status: "rejected", pendingTargetId: null, rejectedById: input.adminUserId, rejectedAt: now, rejectionReason: reason },
  });
  if (closed.count !== 1) {
    const exists = await prisma.adminMfaResetRequest.count({ where: { id: input.requestId } });
    throw exists
      ? new AdminMfaResetError("ALREADY_DECIDED", "This request has already been decided.")
      : new AdminMfaResetError("NOT_FOUND", "Request not found");
  }
  await writeAuditLog({
    userId: input.adminUserId,
    action: "mfa.admin_reset.rejected",
    metadata: JSON.stringify({ requestId: input.requestId, reason }),
  });
}

export async function listAdminMfaResetRequests(now: Date = new Date()) {
  await expireStaleRequests(now);
  const rows = await prisma.adminMfaResetRequest.findMany({
    orderBy: { createdAt: "desc" },
    take: 50,
    select: {
      id: true,
      status: true,
      reason: true,
      initiatedById: true,
      approvedById: true,
      approvedAt: true,
      rejectedById: true,
      rejectedAt: true,
      rejectionReason: true,
      expiresAt: true,
      createdAt: true,
      target: { select: { id: true, email: true } },
    },
  });
  return rows.map((r) => ({
    ...r,
    approvedAt: r.approvedAt?.toISOString() ?? null,
    rejectedAt: r.rejectedAt?.toISOString() ?? null,
    expiresAt: r.expiresAt.toISOString(),
    createdAt: r.createdAt.toISOString(),
  }));
}
