/**
 * Platform administrator lifecycle (admin security phase 2, 2026-12-03 — F6, with F7/F9 parts).
 *
 * Provisioning is invitation-only and two-person:
 *   1. Admin A requests an invitation for an email (reason + A's own TOTP).
 *   2. A different admin B approves (B's own TOTP). Approval issues a single-use, email-bound link
 *      valid for 72 hours; only its SHA-256 hash is stored, and no admin ever sees the link or the
 *      new admin's password.
 *   3. The invitee sets their own password on the accept page. At first sign-in they must enrol MFA
 *      (existing rule for every platform admin) before any session is issued.
 * Reactivation of a deactivated admin is two-person as well. Deactivation is one admin + TOTP and is
 * refused when it would leave no usable platform admin. Public registration still cannot create an
 * admin: the only creation path below requires an approved, unexpired, unused invitation.
 *
 * Every state change writes its audit row inside the same database transaction (F7): the change and
 * its record commit together or not at all.
 */
import crypto from "node:crypto";
import bcrypt from "bcrypt";
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma.js";
import { proveActingAdminFactor, AdminMfaResetError } from "./adminMfaReset.service.js";
import { validatePassword } from "../utils/passwordValidation.js";
import { getResendFromAddress, sendResendEmail } from "./resendClient.js";
import { buildTrustedAppUrl } from "../config/frontendUrl.js";
import { logServerError } from "../utils/httpErrors.js";

export const ADMIN_LIFECYCLE_REQUEST_TTL_MS = 72 * 60 * 60 * 1000;
export const ADMIN_INVITATION_TTL_MS = 72 * 60 * 60 * 1000;

export type AdminLifecycleErrorCode =
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "ALREADY_PENDING"
  | "ALREADY_DECIDED"
  | "EXPIRED"
  | "SELF_APPROVAL"
  | "INVALID_INPUT"
  | "LAST_ADMIN"
  | "UNAVAILABLE";

export class AdminLifecycleError extends Error {
  constructor(
    readonly code: AdminLifecycleErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AdminLifecycleError";
  }
}

/** A platform admin who can actually sign in and act: the bar for "last usable admin". */
export const USABLE_PLATFORM_ADMIN_WHERE = {
  role: "SUPER_ADMIN",
  isPlatformAdmin: true,
  isActive: true,
  accountStatus: "active",
  emailVerified: true,
  twoFactorEnabled: true,
  passwordChangeRequired: false,
} satisfies Prisma.UserWhereInput;

type Tx = Prisma.TransactionClient;
type RequestContext = { ipPrefix?: string | null; userAgent?: string | null };

function hashToken(plain: string): string {
  return crypto.createHash("sha256").update(plain, "utf8").digest("hex");
}

function normalizeEmail(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

function requireReason(raw: unknown): string {
  const reason = typeof raw === "string" ? raw.trim().slice(0, 500) : "";
  if (!reason) throw new AdminLifecycleError("INVALID_INPUT", "A reason is required.");
  return reason;
}

/** Step-up: the acting admin proves a fresh TOTP (single-use) — same check as the MFA reset. */
async function stepUp(adminUserId: string, code: unknown): Promise<void> {
  try {
    await proveActingAdminFactor(adminUserId, code);
  } catch (err) {
    if (err instanceof AdminMfaResetError) {
      throw new AdminLifecycleError(err.code === "UNAVAILABLE" ? "UNAVAILABLE" : "FORBIDDEN", err.message);
    }
    throw err;
  }
}

async function audit(tx: Tx, userId: string | null, action: string, meta: Record<string, unknown>): Promise<void> {
  await tx.auditLog.create({ data: { userId, action, metadata: JSON.stringify(meta) } });
}

async function expireStale(now: Date): Promise<void> {
  await prisma.adminLifecycleRequest.updateMany({
    where: { status: "pending_approval", expiresAt: { lte: now } },
    data: { status: "expired", openKey: null },
  });
  await prisma.adminLifecycleRequest.updateMany({
    where: { status: "invited", inviteExpiresAt: { lte: now } },
    data: { status: "expired", openKey: null },
  });
}

function isPlatformAdminRow(u: { role: string; isPlatformAdmin: boolean }): boolean {
  return u.role === "SUPER_ADMIN" || u.isPlatformAdmin === true;
}

// ───────────────────────────── listing ─────────────────────────────

export async function listPlatformAdmins(now: Date = new Date()) {
  await expireStale(now);
  const admins = await prisma.user.findMany({
    where: { OR: [{ role: "SUPER_ADMIN" }, { isPlatformAdmin: true }] },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      email: true,
      isActive: true,
      accountStatus: true,
      emailVerified: true,
      twoFactorEnabled: true,
      passwordChangeRequired: true,
      createdAt: true,
      refreshTokens: {
        where: { revokedAt: null, expiresAt: { gt: now } },
        select: { lastUsedAt: true, createdAt: true },
      },
    },
  });
  const requests = await prisma.adminLifecycleRequest.findMany({
    where: { status: { in: ["pending_approval", "invited"] } },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      kind: true,
      status: true,
      email: true,
      targetUserId: true,
      reason: true,
      initiatedById: true,
      approvedById: true,
      expiresAt: true,
      inviteExpiresAt: true,
      createdAt: true,
    },
  });
  return {
    admins: admins.map(({ refreshTokens, ...a }) => ({
      ...a,
      usable:
        a.isActive && a.accountStatus === "active" && a.emailVerified && a.twoFactorEnabled && !a.passwordChangeRequired,
      activeSessions: refreshTokens.length,
      lastActiveAt: refreshTokens.length
        ? new Date(Math.max(...refreshTokens.map((t) => (t.lastUsedAt ?? t.createdAt).getTime()))).toISOString()
        : null,
      createdAt: a.createdAt.toISOString(),
    })),
    requests: requests.map((r) => ({
      ...r,
      expiresAt: r.expiresAt.toISOString(),
      inviteExpiresAt: r.inviteExpiresAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
    })),
  };
}

// ───────────────────────────── requests (step 1) ─────────────────────────────

export async function requestAdminInvitation(input: {
  initiatorUserId: string;
  code: unknown;
  email: unknown;
  reason: unknown;
  ctx?: RequestContext;
  now?: Date;
}): Promise<{ requestId: string; expiresAt: Date }> {
  const now = input.now ?? new Date();
  const email = normalizeEmail(input.email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new AdminLifecycleError("INVALID_INPUT", "Enter a valid email address.");
  }
  const reason = requireReason(input.reason);
  await stepUp(input.initiatorUserId, input.code);
  if (await prisma.user.findUnique({ where: { email }, select: { id: true } })) {
    // Admin accounts are always separate accounts: an existing customer/employee address is never promoted.
    throw new AdminLifecycleError("INVALID_INPUT", "An account already uses this email. Platform admins need a separate, dedicated address.");
  }
  await expireStale(now);
  const expiresAt = new Date(now.getTime() + ADMIN_LIFECYCLE_REQUEST_TTL_MS);
  try {
    const row = await prisma.$transaction(async (tx) => {
      const created = await tx.adminLifecycleRequest.create({
        data: { kind: "invite", openKey: `invite:${email}`, email, reason, initiatedById: input.initiatorUserId, expiresAt },
        select: { id: true },
      });
      await audit(tx, input.initiatorUserId, "platform.admin.invitation_requested", {
        requestId: created.id,
        email,
        reason,
        ...input.ctx,
      });
      return created;
    });
    return { requestId: row.id, expiresAt };
  } catch (err) {
    if ((err as { code?: unknown })?.code === "P2002") {
      throw new AdminLifecycleError("ALREADY_PENDING", "An invitation for this email is already open.");
    }
    throw err;
  }
}

export async function requestAdminReactivation(input: {
  initiatorUserId: string;
  code: unknown;
  targetUserId: string;
  reason: unknown;
  ctx?: RequestContext;
  now?: Date;
}): Promise<{ requestId: string; expiresAt: Date }> {
  const now = input.now ?? new Date();
  const reason = requireReason(input.reason);
  await stepUp(input.initiatorUserId, input.code);
  const target = await prisma.user.findUnique({
    where: { id: input.targetUserId },
    select: { id: true, role: true, isPlatformAdmin: true, isActive: true, accountStatus: true },
  });
  if (!target || !isPlatformAdminRow(target)) throw new AdminLifecycleError("NOT_FOUND", "Administrator not found");
  if (target.isActive && target.accountStatus === "active") {
    throw new AdminLifecycleError("INVALID_INPUT", "This administrator is already active.");
  }
  if (target.accountStatus !== "deactivated" && target.accountStatus !== "active") {
    // Erasure / anonymisation states are final for this flow.
    throw new AdminLifecycleError("INVALID_INPUT", "This account cannot be reactivated.");
  }
  await expireStale(now);
  const expiresAt = new Date(now.getTime() + ADMIN_LIFECYCLE_REQUEST_TTL_MS);
  try {
    const row = await prisma.$transaction(async (tx) => {
      const created = await tx.adminLifecycleRequest.create({
        data: {
          kind: "reactivate",
          openKey: `reactivate:${target.id}`,
          targetUserId: target.id,
          reason,
          initiatedById: input.initiatorUserId,
          expiresAt,
        },
        select: { id: true },
      });
      await audit(tx, input.initiatorUserId, "platform.admin.reactivation_requested", {
        requestId: created.id,
        targetUserId: target.id,
        reason,
        ...input.ctx,
      });
      return created;
    });
    return { requestId: row.id, expiresAt };
  } catch (err) {
    if ((err as { code?: unknown })?.code === "P2002") {
      throw new AdminLifecycleError("ALREADY_PENDING", "A reactivation request for this administrator is already open.");
    }
    throw err;
  }
}

// ───────────────────────────── approval (step 2) ─────────────────────────────

/**
 * A second, different admin approves with their own TOTP. Invite: issues the single-use link and
 * emails it to the invited address. Reactivate: re-enables the account (its old sessions stay revoked).
 */
export async function approveAdminLifecycleRequest(input: {
  requestId: string;
  approverUserId: string;
  code: unknown;
  ctx?: RequestContext;
  now?: Date;
}): Promise<{ kind: string; status: string; emailSent?: boolean }> {
  const now = input.now ?? new Date();
  const request = await prisma.adminLifecycleRequest.findUnique({ where: { id: input.requestId } });
  if (!request) throw new AdminLifecycleError("NOT_FOUND", "Request not found");
  if (request.status !== "pending_approval") throw new AdminLifecycleError("ALREADY_DECIDED", "This request has already been decided.");
  if (request.expiresAt <= now) {
    await expireStale(now);
    throw new AdminLifecycleError("EXPIRED", "This request has expired. Open a new one.");
  }
  if (input.approverUserId === request.initiatedById) {
    throw new AdminLifecycleError("SELF_APPROVAL", "A different administrator must approve this request.");
  }
  if (request.targetUserId && input.approverUserId === request.targetUserId) {
    throw new AdminLifecycleError("FORBIDDEN", "Insufficient permissions");
  }
  // The requester must still be a usable admin: a request from someone since removed cannot be completed.
  const initiatorOk = await prisma.user.count({ where: { id: request.initiatedById, ...USABLE_PLATFORM_ADMIN_WHERE } });
  if (!initiatorOk) throw new AdminLifecycleError("FORBIDDEN", "The requesting administrator no longer has platform access.");
  await stepUp(input.approverUserId, input.code);

  if (request.kind === "invite") {
    const plain = crypto.randomBytes(32).toString("base64url");
    const inviteExpiresAt = new Date(now.getTime() + ADMIN_INVITATION_TTL_MS);
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.adminLifecycleRequest.updateMany({
        where: { id: request.id, status: "pending_approval", expiresAt: { gt: now } },
        data: {
          status: "invited",
          approvedById: input.approverUserId,
          approvedAt: now,
          inviteTokenHash: hashToken(plain),
          inviteExpiresAt,
        },
      });
      if (claimed.count !== 1) throw new AdminLifecycleError("ALREADY_DECIDED", "This request has already been decided.");
      await audit(tx, input.approverUserId, "platform.admin.invitation_approved", {
        requestId: request.id,
        email: request.email,
        initiatedById: request.initiatedById,
        approvedById: input.approverUserId,
        reason: request.reason,
        inviteExpiresAt: inviteExpiresAt.toISOString(),
        ...input.ctx,
      });
    });
    const emailSent = await sendAdminInvitationEmail(request.email!, plain, inviteExpiresAt);
    return { kind: "invite", status: "invited", emailSent };
  }

  if (request.kind === "reactivate") {
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.adminLifecycleRequest.updateMany({
        where: { id: request.id, status: "pending_approval", expiresAt: { gt: now } },
        data: { status: "completed", openKey: null, approvedById: input.approverUserId, approvedAt: now },
      });
      if (claimed.count !== 1) throw new AdminLifecycleError("ALREADY_DECIDED", "This request has already been decided.");
      await tx.user.update({
        where: { id: request.targetUserId! },
        // Old sessions stay revoked; the bumped token version keeps any old access token dead.
        data: { isActive: true, accountStatus: "active", authTokenVersion: { increment: 1 } },
      });
      await audit(tx, input.approverUserId, "platform.admin.reactivated", {
        requestId: request.id,
        targetUserId: request.targetUserId,
        initiatedById: request.initiatedById,
        approvedById: input.approverUserId,
        reason: request.reason,
        ...input.ctx,
      });
    });
    return { kind: "reactivate", status: "completed" };
  }

  throw new AdminLifecycleError("INVALID_INPUT", "Unknown request kind.");
}

/** Any platform admin may reject an open request or revoke an issued, unused invitation. */
export async function rejectAdminLifecycleRequest(input: {
  requestId: string;
  adminUserId: string;
  reason: unknown;
  ctx?: RequestContext;
  now?: Date;
}): Promise<void> {
  const now = input.now ?? new Date();
  const reason = requireReason(input.reason);
  await prisma.$transaction(async (tx) => {
    const closed = await tx.adminLifecycleRequest.updateMany({
      where: { id: input.requestId, status: { in: ["pending_approval", "invited"] } },
      data: {
        status: "rejected",
        openKey: null,
        rejectedById: input.adminUserId,
        rejectedAt: now,
        rejectionReason: reason,
        inviteTokenHash: null, // an issued link stops working at once
      },
    });
    if (closed.count !== 1) {
      const exists = await tx.adminLifecycleRequest.count({ where: { id: input.requestId } });
      throw exists
        ? new AdminLifecycleError("ALREADY_DECIDED", "This request has already been decided.")
        : new AdminLifecycleError("NOT_FOUND", "Request not found");
    }
    await audit(tx, input.adminUserId, "platform.admin.lifecycle_request_rejected", { requestId: input.requestId, reason, ...input.ctx });
  });
}

// ───────────────────────────── invitation acceptance (public, token only) ─────────────────────────────

async function findOpenInvitation(plain: unknown, now: Date) {
  const token = typeof plain === "string" ? plain.trim() : "";
  if (token.length < 20 || token.length > 200) return null;
  const row = await prisma.adminLifecycleRequest.findUnique({ where: { inviteTokenHash: hashToken(token) } });
  if (!row || row.kind !== "invite" || row.status !== "invited" || !row.inviteExpiresAt || row.inviteExpiresAt <= now) {
    return null;
  }
  return row;
}

export async function inspectAdminInvitation(token: unknown, now: Date = new Date()): Promise<{ email: string; expiresAt: string } | null> {
  const row = await findOpenInvitation(token, now);
  return row ? { email: row.email!, expiresAt: row.inviteExpiresAt!.toISOString() } : null;
}

/**
 * Creates the platform admin for the invited address. Single use (atomic claim), bound to the email
 * the invitation was approved for, refused after expiry or revocation. The new admin has no MFA yet:
 * sign-in forces enrolment before a session exists. The password is chosen here by the invitee.
 */
export async function acceptAdminInvitation(input: {
  token: unknown;
  password: unknown;
  ctx?: RequestContext;
  now?: Date;
}): Promise<{ email: string }> {
  const now = input.now ?? new Date();
  const password = typeof input.password === "string" ? input.password : "";
  const pw = validatePassword(password);
  if (!pw.valid) throw new AdminLifecycleError("INVALID_INPUT", pw.message ?? "Choose a stronger password.");
  const invite = await findOpenInvitation(input.token, now);
  if (!invite) throw new AdminLifecycleError("EXPIRED", "This invitation is invalid, already used or expired.");
  const passwordHash = await bcrypt.hash(password, 12);
  try {
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.adminLifecycleRequest.updateMany({
        where: { id: invite.id, status: "invited", inviteExpiresAt: { gt: now }, inviteTokenHash: invite.inviteTokenHash },
        data: { status: "completed", openKey: null, acceptedAt: now, inviteTokenHash: null },
      });
      if (claimed.count !== 1) throw new AdminLifecycleError("EXPIRED", "This invitation is invalid, already used or expired.");
      const user = await tx.user.create({
        data: {
          email: invite.email!,
          passwordHash,
          role: "SUPER_ADMIN",
          isPlatformAdmin: true,
          isActive: true,
          emailVerified: true, // the single-use link sent to this address proves the inbox
          hasCompletedOnboarding: true,
          passwordChangeRequired: false, // chosen by the invitee; no one else knows it
          twoFactorEnabled: false, // enrolment is forced at first sign-in
        },
        select: { id: true },
      });
      await tx.userSettings.create({ data: { userId: user.id } });
      await tx.adminLifecycleRequest.update({ where: { id: invite.id }, data: { acceptedUserId: user.id } });
      await audit(tx, user.id, "platform.admin.invitation_accepted", {
        requestId: invite.id,
        email: invite.email,
        initiatedById: invite.initiatedById,
        approvedById: invite.approvedById,
        ...input.ctx,
      });
    });
  } catch (err) {
    if ((err as { code?: unknown })?.code === "P2002") {
      throw new AdminLifecycleError("INVALID_INPUT", "An account already uses this email.");
    }
    throw err;
  }
  return { email: invite.email! };
}

// ───────────────────────────── deactivation & session revocation ─────────────────────────────

/**
 * One admin + fresh TOTP. Refused for oneself and when it would leave no usable platform admin
 * (checked under a transaction-scoped advisory lock, so two admins cannot remove each other at once).
 * Ends every session and support view of the target at once (token version bump + session revoke).
 */
export async function deactivatePlatformAdmin(input: {
  actorUserId: string;
  targetUserId: string;
  code: unknown;
  reason: unknown;
  ctx?: RequestContext;
}): Promise<void> {
  const reason = requireReason(input.reason);
  if (input.actorUserId === input.targetUserId) {
    throw new AdminLifecycleError("FORBIDDEN", "Another administrator must deactivate your account.");
  }
  await stepUp(input.actorUserId, input.code);
  await prisma.$transaction(async (tx) => {
    // Serialises admin deactivations: two admins cannot remove each other at the same moment.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(7324011205)`;
    const target = await tx.user.findUnique({
      where: { id: input.targetUserId },
      select: { id: true, role: true, isPlatformAdmin: true, isActive: true, accountStatus: true },
    });
    if (!target || !isPlatformAdminRow(target)) throw new AdminLifecycleError("NOT_FOUND", "Administrator not found");
    if (!target.isActive || target.accountStatus !== "active") {
      throw new AdminLifecycleError("INVALID_INPUT", "This administrator is already deactivated.");
    }
    const actorStillUsable = await tx.user.count({ where: { id: input.actorUserId, ...USABLE_PLATFORM_ADMIN_WHERE } });
    if (!actorStillUsable) throw new AdminLifecycleError("FORBIDDEN", "Insufficient permissions");
    const remaining = await tx.user.count({ where: { ...USABLE_PLATFORM_ADMIN_WHERE, id: { not: target.id } } });
    if (remaining < 1) throw new AdminLifecycleError("LAST_ADMIN", "This would leave no usable platform administrator.");
    await tx.user.update({
      where: { id: target.id },
      data: { isActive: false, accountStatus: "deactivated", authTokenVersion: { increment: 1 } },
    });
    const revoked = await tx.refreshToken.updateMany({ where: { userId: target.id, revokedAt: null }, data: { revokedAt: new Date() } });
    // Open MFA-reset / lifecycle requests started by the removed admin can no longer be completed.
    await tx.adminMfaResetRequest.updateMany({
      where: { status: "pending", OR: [{ initiatedById: target.id }, { targetUserId: target.id }] },
      data: { status: "rejected", pendingTargetId: null, rejectedById: input.actorUserId, rejectedAt: new Date(), rejectionReason: "administrator deactivated" },
    });
    await audit(tx, input.actorUserId, "platform.admin.deactivated", {
      targetUserId: target.id,
      reason,
      sessionsRevoked: revoked.count,
      ...input.ctx,
    });
  });
}

/** Ends every session of a platform admin (self or another — e.g. a lost laptop). Step-up required. */
export async function revokePlatformAdminSessions(input: {
  actorUserId: string;
  targetUserId: string;
  code: unknown;
  reason: unknown;
  ctx?: RequestContext;
}): Promise<{ sessionsRevoked: number }> {
  const reason = requireReason(input.reason);
  await stepUp(input.actorUserId, input.code);
  return prisma.$transaction(async (tx) => {
    const target = await tx.user.findUnique({ where: { id: input.targetUserId }, select: { id: true, role: true, isPlatformAdmin: true } });
    if (!target || !isPlatformAdminRow(target)) throw new AdminLifecycleError("NOT_FOUND", "Administrator not found");
    const revoked = await tx.refreshToken.updateMany({ where: { userId: target.id, revokedAt: null }, data: { revokedAt: new Date() } });
    await tx.user.update({ where: { id: target.id }, data: { authTokenVersion: { increment: 1 } } });
    await audit(tx, input.actorUserId, "platform.admin.sessions_revoked", {
      targetUserId: target.id,
      reason,
      sessionsRevoked: revoked.count,
      ...input.ctx,
    });
    return { sessionsRevoked: revoked.count };
  });
}

// ───────────────────────────── own sessions (no step-up: only reduces access) ─────────────────────────────

export async function listOwnSessions(userId: string, currentSessionId: string | null, now: Date = new Date()) {
  const rows = await prisma.refreshToken.findMany({
    where: { userId, revokedAt: null, expiresAt: { gt: now } },
    orderBy: { createdAt: "desc" },
    select: { id: true, createdAt: true, expiresAt: true, lastUsedAt: true, sessionStartedAt: true, userAgent: true, ipPrefix: true, sessionKind: true },
  });
  return rows.map((r) => ({
    id: r.id,
    current: r.id === currentSessionId,
    startedAt: (r.sessionStartedAt ?? r.createdAt).toISOString(),
    lastUsedAt: (r.lastUsedAt ?? r.createdAt).toISOString(),
    expiresAt: r.expiresAt.toISOString(),
    userAgent: r.userAgent,
    ipPrefix: r.ipPrefix,
    sessionKind: r.sessionKind,
  }));
}

export async function revokeOwnSessions(input: {
  userId: string;
  sessionId?: string;
  exceptSessionId?: string | null;
  ctx?: RequestContext;
}): Promise<{ sessionsRevoked: number }> {
  return prisma.$transaction(async (tx) => {
    const where: Prisma.RefreshTokenWhereInput = input.sessionId
      ? { id: input.sessionId, userId: input.userId, revokedAt: null }
      : { userId: input.userId, revokedAt: null, ...(input.exceptSessionId ? { NOT: { id: input.exceptSessionId } } : {}) };
    const revoked = await tx.refreshToken.updateMany({ where, data: { revokedAt: new Date() } });
    if (input.sessionId && revoked.count !== 1) throw new AdminLifecycleError("NOT_FOUND", "Session not found");
    await audit(tx, input.userId, "platform.admin.own_sessions_revoked", {
      sessionId: input.sessionId ?? null,
      keptSessionId: input.sessionId ? null : input.exceptSessionId ?? null,
      sessionsRevoked: revoked.count,
      ...input.ctx,
    });
    return { sessionsRevoked: revoked.count };
  });
}

// ───────────────────────────── invitation email ─────────────────────────────

async function sendAdminInvitationEmail(to: string, plainToken: string, expiresAt: Date): Promise<boolean> {
  try {
    const link = buildTrustedAppUrl(`/platform-admin/accept-invitation#token=${encodeURIComponent(plainToken)}`);
    const until = expiresAt.toUTCString();
    const subject = "Your CareTip platform administrator invitation";
    const text =
      `You have been invited to become a CareTip platform administrator.\n\n` +
      `Set your password here (single use, valid until ${until}):\n${link}\n\n` +
      `At your first sign-in you will set up an authenticator app. If you did not expect this, ignore this email.`;
    const html =
      `<p>You have been invited to become a CareTip platform administrator.</p>` +
      `<p><a href="${link}">Set your password</a> (single use, valid until ${until}).</p>` +
      `<p>At your first sign-in you will set up an authenticator app. If you did not expect this, ignore this email.</p>`;
    return await sendResendEmail("admin_invitation", { from: getResendFromAddress(), to: [to], subject, html, text });
  } catch (err) {
    logServerError("adminLifecycle.sendInvitation", err);
    return false;
  }
}
