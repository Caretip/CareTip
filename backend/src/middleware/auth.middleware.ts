import type { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { Role } from "@prisma/client";
import type { Role as PrismaRole } from "@prisma/client";
import { prisma } from "../prisma.js";
import {
  ACCESS_JWT_TYPE,
  IMPERSONATION_JWT_TYPE,
  type DecodedAccessClaims,
  accessTokenMissingRequiredSessionBind,
  isAllowedAccessJwtType,
  resolveJwtSubject,
  verifyJwt,
} from "../lib/jwtConfig.js";
import { isPendingMfaLoginJwt } from "../services/mfaLogin.service.js";
import { isWriteBlockedDuringImpersonation } from "../lib/impersonationPolicy.js";
import { auditRequestContext, writeAuditLog, writeAuditLogStrict } from "../services/audit.service.js";

export interface JwtPayload {
  /** Canonical subject (user id). */
  sub: string;
  /** @deprecated Legacy alias — use `sub`. */
  userId?: string;
  /** @deprecated Legacy alias — use `sub`. */
  id?: string;
  role: PrismaRole;
  type?: typeof ACCESS_JWT_TYPE | typeof IMPERSONATION_JWT_TYPE | string;
  /** Refresh session id — when present, must match an active refresh row. */
  sid?: string;
  /** Must match `users.auth_token_version` when present. */
  tv?: number;
  /** Present when a platform admin is acting as a business owner JWT. */
  impersonatedBy?: string;
  /** Impersonation only: the admin's authTokenVersion when support view started. */
  itv?: number;
}

/** DB row loaded once per authenticated request — reused by downstream middleware. */
export type AuthenticatedUserRow = {
  id: string;
  authTokenVersion: number;
  isActive: boolean;
  accountStatus: string;
  role: PrismaRole;
  emailVerified: boolean;
  isPlatformAdmin: boolean;
  hasCompletedOnboarding: boolean;
  onboardingCompletedAt: Date | null;
  passwordChangeRequired: boolean;
  /** Loaded with the row so handlers that localise (notifications, settings) need no extra read. */
  preferredLocale?: string | null;
};

const AUTH_USER_SELECT = {
  id: true,
  authTokenVersion: true,
  isActive: true,
  accountStatus: true,
  role: true,
  emailVerified: true,
  isPlatformAdmin: true,
  hasCompletedOnboarding: true,
  onboardingCompletedAt: true,
  passwordChangeRequired: true,
  preferredLocale: true,
} as const;

declare global {
  namespace Express {
    interface Request {
      user?: JwtPayload;
      /** Populated by authMiddleware after JWT + session validation. */
      authUser?: AuthenticatedUserRow;
    }
  }
}

/** Canonical user id from JWT claims attached by authMiddleware. */
export function resolveRequestUserId(req: Request): string | null {
  const uid = req.user?.sub ?? req.user?.userId ?? req.user?.id;
  return typeof uid === "string" && uid.trim() ? uid.trim() : null;
}

export function normalizeJwtPayload(decoded: DecodedAccessClaims): JwtPayload | null {
  const sub = resolveJwtSubject(decoded);
  if (!sub || !decoded.role) return null;
  return {
    sub,
    userId: sub,
    id: sub,
    role: decoded.role as PrismaRole,
    type: decoded.type,
    sid: typeof decoded.sid === "string" ? decoded.sid : undefined,
    tv: typeof decoded.tv === "number" ? decoded.tv : undefined,
    impersonatedBy:
      typeof decoded.impersonatedBy === "string" ? decoded.impersonatedBy : undefined,
    itv: typeof decoded.itv === "number" ? decoded.itv : undefined,
  };
}

type AuthLookupDb = {
  user: {
    findUnique(args: { where: { id: string }; select: typeof AUTH_USER_SELECT }): Promise<AuthenticatedUserRow | null>;
  };
  refreshToken: {
    findUnique(args: {
      where: { id: string };
      select: { userId: true; revokedAt: true; expiresAt: true };
    }): Promise<{ userId: string; revokedAt: Date | null; expiresAt: Date } | null>;
  };
};

let authLookupDbOverride: AuthLookupDb | null = null;

function authLookupDb(): AuthLookupDb {
  return authLookupDbOverride ?? (prisma as unknown as AuthLookupDb);
}

/** Isolated tests only — swaps the store used for session validation. */
export const authMiddlewareTestHooks = {
  setDb(db: AuthLookupDb | null): void {
    authLookupDbOverride = db;
  },
};

async function loadAuthenticatedUser(uid: string): Promise<AuthenticatedUserRow | null> {
  return authLookupDb().user.findUnique({
    where: { id: uid },
    select: AUTH_USER_SELECT,
  });
}

/**
 * Loads everything the session check needs in ONE parallel step: the user row, the refresh session
 * (`sid`) and, in support view, the admin behind it. None depends on another, and the API sits far
 * from its database (one round trip ≈ 160 ms in production), so loading them one after another made
 * every authenticated request wait two or three trips before its handler ran. The checks below still
 * run in the same order with the same outcomes; only the reads moved earlier.
 */
export async function validateAccessSession(
  payload: JwtPayload,
  userRow?: AuthenticatedUserRow | null,
): Promise<{ userRow: AuthenticatedUserRow | null; staleCode: string | null }> {
  if (accessTokenMissingRequiredSessionBind(payload)) {
    return { userRow: userRow ?? null, staleCode: "SESSION_STALE" };
  }

  const db = authLookupDb();
  const sid = payload.sid?.trim();
  const [row, session, admin] = await Promise.all([
    userRow ?? loadAuthenticatedUser(payload.sub),
    sid
      ? db.refreshToken.findUnique({
          where: { id: sid },
          select: { userId: true, revokedAt: true, expiresAt: true },
        })
      : Promise.resolve(null),
    payload.impersonatedBy
      ? db.user.findUnique({ where: { id: payload.impersonatedBy }, select: AUTH_USER_SELECT })
      : Promise.resolve(null),
  ]);
  return { userRow: row, staleCode: evaluateAccessSession(payload, row, sid ? session : undefined, admin) };
}

/** Validates JWT session bind against a loaded user row (no extra user query). */
export async function assertAccessJwtStillValid(
  payload: JwtPayload,
  userRow?: AuthenticatedUserRow | null,
): Promise<string | null> {
  return (await validateAccessSession(payload, userRow)).staleCode;
}

/** `session` is undefined when the token carries no `sid` (nothing to check). */
function evaluateAccessSession(
  payload: JwtPayload,
  row: AuthenticatedUserRow | null,
  session: { userId: string; revokedAt: Date | null; expiresAt: Date } | null | undefined,
  admin: AuthenticatedUserRow | null,
): string | null {
  if (!row || row.isActive !== true || row.accountStatus !== "active") {
    return "Authentication required";
  }

  if (typeof payload.tv === "number" && payload.tv !== row.authTokenVersion) {
    return "SESSION_STALE";
  }

  if (session !== undefined) {
    if (
      !session ||
      session.userId !== payload.sub ||
      session.revokedAt != null ||
      session.expiresAt.getTime() <= Date.now()
    ) {
      return "SESSION_STALE";
    }
  }

  // Support view never acts as a platform administrator (F8), whatever issued the token.
  if (payload.impersonatedBy && (row.role === Role.SUPER_ADMIN || row.isPlatformAdmin === true)) {
    return "SESSION_STALE";
  }

  // Support view lives only as long as the admin who opened it keeps platform access (F2): checked
  // against the database on every request, so a deactivation or demotion on any instance ends it at
  // once everywhere. Sockets re-check the same function on connect and in the periodic sweep.
  if (payload.impersonatedBy) {
    if (!impersonatorStillAuthorized(admin, payload.itv)) {
      void revokeImpersonationSession(payload);
      return "SESSION_STALE";
    }
  }

  return null;
}

/** The admin behind a support view still has full platform access (same bar as requirePlatformAdmin). */
export function impersonatorStillAuthorized(
  admin: AuthenticatedUserRow | null,
  impersonatorTokenVersion: number | undefined,
): boolean {
  if (
    !admin ||
    admin.role !== Role.SUPER_ADMIN ||
    admin.isPlatformAdmin !== true ||
    admin.isActive !== true ||
    admin.accountStatus !== "active" ||
    admin.emailVerified !== true ||
    admin.passwordChangeRequired === true
  ) {
    return false;
  }
  return typeof impersonatorTokenVersion !== "number" || impersonatorTokenVersion === admin.authTokenVersion;
}

/** Best effort: close the support-view session row and record why (once per session). */
async function revokeImpersonationSession(payload: JwtPayload): Promise<void> {
  const sid = payload.sid?.trim();
  if (!sid) return;
  try {
    const closed = await prisma.refreshToken.updateMany({
      where: { id: sid, userId: payload.sub, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (closed.count > 0) {
      await writeAuditLog({
        userId: payload.impersonatedBy ?? null,
        action: "platform.impersonation.revoked",
        metadata: JSON.stringify({ targetUserId: payload.sub, reason: "admin_lost_platform_access" }),
      });
    }
  } catch {
    // The per-request check above already refuses the token; the row is closed on a later request.
  }
}

async function resolveAuthUserForRequest(
  req: Request,
  uid: string,
): Promise<AuthenticatedUserRow | null> {
  if (req.authUser?.id === uid) {
    return req.authUser;
  }
  const row = await loadAuthenticatedUser(uid);
  if (row) {
    req.authUser = row;
  }
  return row;
}

function invalidTokenResponse(res: Response, err: unknown) {
  if (err instanceof jwt.TokenExpiredError) {
    return res.status(401).json({ message: "Access token expired", code: "TOKEN_EXPIRED" });
  }
  return res.status(401).json({ message: "Invalid or expired token", code: "TOKEN_INVALID" });
}

/** Sets `req.user` when a valid Bearer token is present; does not reject missing/invalid tokens. */
export function optionalAuthMiddleware(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (!token) {
    return next();
  }
  void (async () => {
    try {
      const decoded = verifyJwt<DecodedAccessClaims>(token);
      if (isPendingMfaLoginJwt(decoded) || !isAllowedAccessJwtType(decoded.type)) return next();
      const payload = normalizeJwtPayload(decoded);
      if (!payload) return next();

      const { userRow, staleCode } = await validateAccessSession(payload);
      if (staleCode) return next();

      req.authUser = userRow ?? undefined;
      req.user = payload;
    } catch {
      // ignore invalid optional token
    }
    next();
  })();
}

export function authMiddleware(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;

  if (!token) {
    return res.status(401).json({ message: "Authentication required" });
  }

  void (async () => {
    let decoded: DecodedAccessClaims;
    try {
      decoded = verifyJwt<DecodedAccessClaims>(token);
    } catch (err) {
      return invalidTokenResponse(res, err);
    }
    try {
      if (isPendingMfaLoginJwt(decoded) || !isAllowedAccessJwtType(decoded.type)) {
        return res.status(401).json({ message: "Invalid or expired token", code: "TOKEN_INVALID" });
      }
      const payload = normalizeJwtPayload(decoded);
      if (!payload) {
        return res.status(401).json({ message: "Invalid or expired token", code: "TOKEN_INVALID" });
      }

      let userRow: AuthenticatedUserRow | null;
      let staleCode: string | null;
      try {
        ({ userRow, staleCode } = await validateAccessSession(payload));
      } catch {
        // Session store unreachable — not evidence the token is invalid.
        return res.status(503).json({ message: "Service temporarily unavailable", code: "AUTH_UNAVAILABLE" });
      }
      if (staleCode) {
        return res.status(401).json({
          message: "Authentication required",
          code: staleCode === "SESSION_STALE" ? "SESSION_STALE" : undefined,
        });
      }

      if (!userRow) {
        return res.status(401).json({ message: "Authentication required" });
      }

      req.authUser = userRow;
      req.user = payload;

      if (payload.impersonatedBy) {
        const path = req.originalUrl ?? req.url;
        const blocked = isWriteBlockedDuringImpersonation(req.method, path);
        const isWrite = req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
        if (isWrite) {
          // Every write attempt in support view — refused ones included — is attributed to the admin.
          res.once("finish", () => {
            void writeAuditLog({
              userId: payload.impersonatedBy ?? null,
              action: "platform.impersonation.write",
              metadata: JSON.stringify({ method: req.method, path, targetUserId: payload.sub, status: res.statusCode }),
            });
          });
        }
        if (blocked) {
          return res.status(403).json({ message: "Insufficient permissions", code: "IMPERSONATION_FORBIDDEN" });
        }
        if (isWrite) {
          // The intent of an allowed write is recorded strictly BEFORE it runs (F7): if it cannot be
          // recorded, the write does not happen.
          try {
            await writeAuditLogStrict({
              userId: payload.impersonatedBy,
              action: "platform.impersonation.write_intent",
              metadata: JSON.stringify({ method: req.method, path, targetUserId: payload.sub, ...auditRequestContext(req) }),
            });
          } catch {
            return res.status(503).json({
              message: "This action can't be recorded right now, so it was not carried out. Try again shortly.",
              code: "AUDIT_UNAVAILABLE",
            });
          }
        }
      }
      next();
    } catch (err) {
      return invalidTokenResponse(res, err);
    }
  })();
}

export function requireRole(...roles: PrismaRole[]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const uid = req.user?.sub ?? req.user?.userId ?? req.user?.id;
    if (!uid) {
      return res.status(401).json({ message: "Authentication required" });
    }
    try {
      const row = await resolveAuthUserForRequest(req, uid);
      if (!row || row.isActive !== true) {
        return res.status(401).json({ message: "Authentication required" });
      }
      if (!roles.includes(row.role)) {
        return res.status(403).json({ message: "Insufficient permissions" });
      }
      if (req.user) {
        req.user.role = row.role;
        req.user.sub = uid;
        req.user.userId = uid;
        req.user.id = uid;
      }
      next();
    } catch {
      return res.status(503).json({ message: "Service temporarily unavailable" });
    }
  };
}

/**
 * Admin-route gate based on JWT role claim.
 * Applies only where explicitly mounted (e.g. /api/platform).
 *
 * IMPORTANT:
 * - Does not replace DB-backed checks (see requirePlatformAdmin).
 * - If role claim is missing, logs a warning and returns 403 (does not crash).
 */
export function requireAdminRoleClaim(req: Request, res: Response, next: NextFunction) {
  const role = req.user?.role;
  if (!role) {
    console.warn("[rbac] Missing role claim on admin route", {
      userId: req.user?.sub ?? req.user?.userId ?? req.user?.id,
      path: req.originalUrl ?? req.url,
    });
    return res.status(403).json({ message: "Insufficient permissions" });
  }

  // Canonical role only (F10, 2026-12-03): the legacy "admin" alias is no longer accepted. The
  // database-backed checks in requirePlatformAdmin (flag, active, verified) still follow.
  if (role !== Role.SUPER_ADMIN) {
    return res.status(403).json({ message: "Insufficient permissions" });
  }
  next();
}

/**
 * Enforces that the authenticated user's email is verified.
 * Kept separate from authMiddleware so public routes can still authenticate without this gate if needed.
 */
export async function requireVerifiedEmail(req: Request, res: Response, next: NextFunction) {
  const uid = req.user?.sub ?? req.user?.userId ?? req.user?.id;
  if (!uid) {
    return res.status(401).json({ message: "Authentication required" });
  }
  try {
    const row = await resolveAuthUserForRequest(req, uid);
    if (!row || row.isActive !== true) {
      return res.status(401).json({ message: "Authentication required" });
    }
    if (row.emailVerified !== true) {
      return res.status(403).json({ message: "Email verification required" });
    }
    // Reject stale JWT role claims (e.g. after demotion or role change in DB).
    if (req.user && req.user.role !== row.role) {
      return res.status(401).json({ message: "Authentication required", code: "SESSION_STALE" });
    }
    if (req.user) {
      req.user.role = row.role;
    }
    next();
  } catch {
    return res.status(503).json({ message: "Service temporarily unavailable" });
  }
}

/**
 * Platform / Super Admin routes only. Does **not** trust JWT role claims: always loads the user from PostgreSQL.
 * Requires: user exists, `role === SUPER_ADMIN`, `isPlatformAdmin === true`, `isActive === true`.
 */
export async function requirePlatformAdmin(req: Request, res: Response, next: NextFunction) {
  const uid = req.user?.sub ?? req.user?.userId ?? req.user?.id;
  if (!uid) {
    return res.status(401).json({ message: "Authentication required" });
  }
  try {
    const row = await resolveAuthUserForRequest(req, uid);
    if (
      !row ||
      row.role !== Role.SUPER_ADMIN ||
      !row.isPlatformAdmin ||
      !row.isActive ||
      !row.emailVerified
    ) {
      return res.status(403).json({ message: "Insufficient permissions" });
    }
    // Seeded admins must replace the operator-issued initial password first (F4). Only
    // /api/auth/change-password (outside the platform router) is reachable until then.
    if (row.passwordChangeRequired === true) {
      return res.status(403).json({ message: "Set a new password to continue.", code: "PASSWORD_CHANGE_REQUIRED" });
    }
    next();
  } catch {
    return res.status(503).json({ message: "Service temporarily unavailable" });
  }
}
