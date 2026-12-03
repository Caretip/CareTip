/**
 * Platform administrator lifecycle + session management (admin security phase 2 — F6/F9).
 * Mounted on the platform router (authMiddleware → SUPER_ADMIN claim → DB-verified platform admin →
 * fail-closed write-intent audit). Sensitive actions carry a fresh TOTP `code` (step-up). The two
 * invitation endpoints are public but require a valid, unexpired, single-use invitation token.
 */
import type { Request, Response } from "express";
import {
  AdminLifecycleError,
  acceptAdminInvitation,
  approveAdminLifecycleRequest,
  deactivatePlatformAdmin,
  inspectAdminInvitation,
  listOwnSessions,
  listPlatformAdmins,
  rejectAdminLifecycleRequest,
  requestAdminInvitation,
  requestAdminReactivation,
  revokeOwnSessions,
  revokePlatformAdminSessions,
} from "../services/adminLifecycle.service.js";
import { auditRequestContext } from "../services/audit.service.js";
import { logServerError } from "../utils/httpErrors.js";

const STATUS: Record<AdminLifecycleError["code"], number> = {
  FORBIDDEN: 403,
  SELF_APPROVAL: 403,
  LAST_ADMIN: 409,
  NOT_FOUND: 404,
  ALREADY_PENDING: 409,
  ALREADY_DECIDED: 409,
  EXPIRED: 410,
  INVALID_INPUT: 400,
  UNAVAILABLE: 503,
};

function actor(req: Request, res: Response): string | null {
  const id = req.user?.userId ?? req.user?.id;
  if (!id) {
    res.status(401).json({ message: "Authentication required" });
    return null;
  }
  if (req.user?.impersonatedBy) {
    res.status(403).json({ message: "Insufficient permissions" });
    return null;
  }
  return id;
}

function fail(res: Response, err: unknown, tag: string) {
  if (err instanceof AdminLifecycleError) return res.status(STATUS[err.code]).json({ message: err.message, code: err.code });
  logServerError(tag, err);
  return res.status(503).json({ message: "Please try again." });
}

const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;

export async function listAdmins(req: Request, res: Response) {
  if (!actor(req, res)) return;
  try {
    return res.json(await listPlatformAdmins());
  } catch (err) {
    return fail(res, err, "platformAdmins.list");
  }
}

export async function createInvitationRequest(req: Request, res: Response) {
  const id = actor(req, res);
  if (!id) return;
  try {
    const r = await requestAdminInvitation({ initiatorUserId: id, code: body(req).code, email: body(req).email, reason: body(req).reason, ctx: auditRequestContext(req) });
    return res.status(202).json({ ok: true, status: "pending_approval", requestId: r.requestId, expiresAt: r.expiresAt.toISOString() });
  } catch (err) {
    return fail(res, err, "platformAdmins.invite");
  }
}

export async function createReactivationRequest(req: Request, res: Response) {
  const id = actor(req, res);
  if (!id) return;
  try {
    const r = await requestAdminReactivation({ initiatorUserId: id, code: body(req).code, targetUserId: String(req.params.id ?? ""), reason: body(req).reason, ctx: auditRequestContext(req) });
    return res.status(202).json({ ok: true, status: "pending_approval", requestId: r.requestId, expiresAt: r.expiresAt.toISOString() });
  } catch (err) {
    return fail(res, err, "platformAdmins.reactivationRequest");
  }
}

export async function approveLifecycleRequest(req: Request, res: Response) {
  const id = actor(req, res);
  if (!id) return;
  try {
    const r = await approveAdminLifecycleRequest({ requestId: String(req.params.id ?? ""), approverUserId: id, code: body(req).code, ctx: auditRequestContext(req) });
    return res.json({ ok: true, ...r });
  } catch (err) {
    return fail(res, err, "platformAdmins.approve");
  }
}

export async function rejectLifecycleRequest(req: Request, res: Response) {
  const id = actor(req, res);
  if (!id) return;
  try {
    await rejectAdminLifecycleRequest({ requestId: String(req.params.id ?? ""), adminUserId: id, reason: body(req).reason, ctx: auditRequestContext(req) });
    return res.json({ ok: true, status: "rejected" });
  } catch (err) {
    return fail(res, err, "platformAdmins.reject");
  }
}

export async function deactivateAdmin(req: Request, res: Response) {
  const id = actor(req, res);
  if (!id) return;
  try {
    await deactivatePlatformAdmin({ actorUserId: id, targetUserId: String(req.params.id ?? ""), code: body(req).code, reason: body(req).reason, ctx: auditRequestContext(req) });
    return res.json({ ok: true, status: "deactivated" });
  } catch (err) {
    return fail(res, err, "platformAdmins.deactivate");
  }
}

export async function revokeAdminSessions(req: Request, res: Response) {
  const id = actor(req, res);
  if (!id) return;
  try {
    const r = await revokePlatformAdminSessions({ actorUserId: id, targetUserId: String(req.params.id ?? ""), code: body(req).code, reason: body(req).reason, ctx: auditRequestContext(req) });
    return res.json({ ok: true, ...r });
  } catch (err) {
    return fail(res, err, "platformAdmins.revokeSessions");
  }
}

export async function listMySessions(req: Request, res: Response) {
  const id = actor(req, res);
  if (!id) return;
  try {
    return res.json({ sessions: await listOwnSessions(id, req.user?.sid ?? null) });
  } catch (err) {
    return fail(res, err, "platformAdmins.mySessions");
  }
}

export async function revokeMySession(req: Request, res: Response) {
  const id = actor(req, res);
  if (!id) return;
  try {
    return res.json({ ok: true, ...(await revokeOwnSessions({ userId: id, sessionId: String(req.params.id ?? ""), ctx: auditRequestContext(req) })) });
  } catch (err) {
    return fail(res, err, "platformAdmins.revokeMySession");
  }
}

export async function revokeMyOtherSessions(req: Request, res: Response) {
  const id = actor(req, res);
  if (!id) return;
  try {
    return res.json({ ok: true, ...(await revokeOwnSessions({ userId: id, exceptSessionId: req.user?.sid ?? null, ctx: auditRequestContext(req) })) });
  } catch (err) {
    return fail(res, err, "platformAdmins.revokeMyOtherSessions");
  }
}

// ───────── public (token-gated) ─────────

export async function inspectInvitation(req: Request, res: Response) {
  try {
    const r = await inspectAdminInvitation(body(req).token);
    if (!r) return res.status(410).json({ message: "This invitation is invalid, already used or expired.", code: "EXPIRED" });
    return res.json(r);
  } catch (err) {
    return fail(res, err, "platformAdmins.inspectInvitation");
  }
}

export async function acceptInvitation(req: Request, res: Response) {
  try {
    const r = await acceptAdminInvitation({ token: body(req).token, password: body(req).password, ctx: auditRequestContext(req) });
    return res.status(201).json({ ok: true, email: r.email });
  } catch (err) {
    return fail(res, err, "platformAdmins.acceptInvitation");
  }
}
