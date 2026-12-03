import type { Request, Response, NextFunction } from "express";
import * as auditService from "../services/audit.service.js";

/**
 * Logs a platform admin API access after `requirePlatformAdmin` succeeds.
 * Place **after** `requirePlatformAdmin` on specific routes, or use {@link auditPlatformAccess}.
 */
export function auditAdminAction(action: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const uid = req.user?.userId ?? req.user?.id;
    if (uid) {
      const meta = JSON.stringify({
        method: req.method,
        path: req.originalUrl ?? req.url,
      });
      void auditService.writeAuditLog({ userId: uid, action, metadata: meta });
    }
    next();
  };
}

/**
 * Fail-closed intent record for every state-changing platform request (admin security phase 2, F7).
 * Written strictly BEFORE the handler runs: when the audit store is unavailable the request is
 * refused (503 AUDIT_UNAVAILABLE) and nothing changes, so a platform write can never happen without
 * its audit entry. Reads (GET/HEAD/OPTIONS) are not blocked; they keep the best-effort completion
 * entry below. Only the free-text `reason` is taken from the body — never codes, passwords,
 * tokens or document contents.
 */
export async function auditPlatformWriteIntent(req: Request, res: Response, next: NextFunction) {
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    next();
    return;
  }
  const uid = req.user?.userId ?? req.user?.id;
  if (!uid) {
    next();
    return;
  }
  const body = req.body as { reason?: unknown } | undefined;
  const reason = typeof body?.reason === "string" ? body.reason.trim().slice(0, 300) : undefined;
  try {
    await auditService.writeAuditLogStrict({
      userId: uid,
      action: "platform.api.intent",
      metadata: JSON.stringify({
        method,
        path: req.originalUrl ?? req.url,
        target: req.params,
        ...(reason ? { reason } : {}),
        ...auditService.auditRequestContext(req),
      }),
    });
  } catch {
    res.status(503).json({ message: "This action can't be recorded right now, so it was not carried out. Try again shortly.", code: "AUDIT_UNAVAILABLE" });
    return;
  }
  next();
}

/**
 * Audit entry for any authenticated platform route, written once the outcome is known, so the
 * trail shows what happened rather than what was attempted. Bodies are never logged: they can hold
 * personal data and secrets.
 */
export function auditPlatformAccess(req: Request, res: Response, next: NextFunction) {
  const uid = req.user?.userId ?? req.user?.id;
  if (uid) {
    const startedAt = Date.now();
    res.once("finish", () => {
      void auditService.writeAuditLog({
        userId: uid,
        action: "platform.api",
        metadata: JSON.stringify({
          method: req.method,
          path: req.originalUrl ?? req.url,
          target: req.params,
          status: res.statusCode,
          durationMs: Date.now() - startedAt,
        }),
      });
    });
  }
  next();
}
