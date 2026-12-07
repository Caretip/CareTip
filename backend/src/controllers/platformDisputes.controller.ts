/**
 * Platform admin dispute management. Mounted behind requirePlatformAdmin (DB-verified SUPER_ADMIN) and
 * the platform audit middleware. Every Stripe-facing action re-reads Stripe; the ids used are the
 * stored ones, never ids from the request body.
 */
import type { Request, Response } from "express";
import { resolveRequestUserId } from "../middleware/auth.middleware.js";
import { prisma } from "../prisma.js";
import { logServerError } from "../utils/httpErrors.js";
import {
  disputeSummaryForAdmin,
  getDisputeDetailForAdmin,
  listDisputesForAdmin,
  updateDisputeInternalFields,
} from "../services/disputes/stripeDisputeAdmin.service.js";
import { syncStripeDisputeFromStripe } from "../services/disputes/stripeDisputeProjection.service.js";
import {
  buildEvidenceSuggestion,
  DisputeEvidenceError,
  saveEvidenceDraft,
  submitEvidence,
} from "../services/disputes/stripeDisputeEvidence.service.js";
import {
  approveAndRecover,
  cancelApprovedRecovery,
  DisputeRecoveryError,
  getRecoveryContext,
  retryApprovedRecovery,
} from "../services/disputes/stripeDisputeRecovery.service.js";
import { AdminMfaResetError, proveActingAdminFactor } from "../services/adminMfaReset.service.js";
import { auditRequestContext, writeAuditLog, writeAuditLogStrict } from "../services/audit.service.js";

function disputeIdParam(req: Request): string | null {
  const id = String(req.params.id ?? "").trim();
  return /^[a-z0-9]{10,40}$/i.test(id) ? id : null;
}

function fail(res: Response, err: unknown, context: string) {
  if (err instanceof DisputeEvidenceError || err instanceof DisputeRecoveryError) {
    return res.status(err.httpStatus).json({ message: err.message, code: err.code });
  }
  const status = (err as { httpStatus?: unknown })?.httpStatus;
  if (typeof status === "number" && status >= 400 && status < 500) {
    return res.status(status).json({ message: (err as Error).message });
  }
  logServerError(context, err);
  return res.status(502).json({ message: "Stripe could not be reached. Please try again.", code: "STRIPE_UNAVAILABLE" });
}

type ExistingDispute = { id: string; stripeDisputeId: string; stripeEventAccountId: string | null; businessId: string | null };

async function existing(req: Request, res: Response): Promise<ExistingDispute | null> {
  const id = disputeIdParam(req);
  const row = id
    ? await prisma.stripeDispute.findUnique({
        where: { id },
        select: { id: true, stripeDisputeId: true, stripeEventAccountId: true, businessId: true },
      })
    : null;
  if (!row) {
    res.status(404).json({ message: "Dispute not found." });
    return null;
  }
  return row;
}

export async function listDisputes(req: Request, res: Response) {
  try {
    return res.json(await listDisputesForAdmin({ view: req.query.view, q: req.query.q, take: req.query.take, skip: req.query.skip }));
  } catch (err) {
    logServerError("platformDisputes.list", err);
    return res.status(500).json({ message: "Disputes could not be loaded." });
  }
}

export async function getDisputeSummary(_req: Request, res: Response) {
  try {
    return res.json(await disputeSummaryForAdmin());
  } catch (err) {
    logServerError("platformDisputes.summary", err);
    return res.status(500).json({ message: "Disputes could not be loaded." });
  }
}

export async function getDispute(req: Request, res: Response) {
  const id = disputeIdParam(req);
  if (!id) return res.status(404).json({ message: "Dispute not found." });
  try {
    const row = await getDisputeDetailForAdmin(id);
    if (!row) return res.status(404).json({ message: "Dispute not found." });
    return res.json(row);
  } catch (err) {
    logServerError("platformDisputes.get", err);
    return res.status(500).json({ message: "The dispute could not be loaded." });
  }
}

export async function postDisputeSync(req: Request, res: Response) {
  const row = await existing(req, res);
  if (!row) return;
  try {
    const result = await syncStripeDisputeFromStripe(row.stripeDisputeId, { source: "admin", stripeEventAccount: row.stripeEventAccountId });
    return res.json(result);
  } catch (err) {
    return fail(res, err, "platformDisputes.sync");
  }
}

export async function patchDisputeInternal(req: Request, res: Response) {
  const row = await existing(req, res);
  if (!row) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  // Stripe-owned fields are not accepted here at all.
  const forbidden = Object.keys(body).filter((k) => !["investigationStatus", "internalNotes"].includes(k));
  if (forbidden.length) {
    return res.status(400).json({ message: "Only the investigation status and internal notes can be changed here.", code: "STRIPE_OWNED_FIELD" });
  }
  try {
    await updateDisputeInternalFields({
      id: row.id,
      adminUserId: resolveRequestUserId(req)!,
      investigationStatus: body.investigationStatus,
      internalNotes: body.internalNotes,
    });
    return res.json({ ok: true });
  } catch (err) {
    return fail(res, err, "platformDisputes.internal");
  }
}

export async function getEvidenceSuggestion(req: Request, res: Response) {
  const row = await existing(req, res);
  if (!row) return;
  try {
    return res.json(await buildEvidenceSuggestion(row.id));
  } catch (err) {
    return fail(res, err, "platformDisputes.evidenceSuggestion");
  }
}

export async function putEvidenceDraft(req: Request, res: Response) {
  const row = await existing(req, res);
  if (!row) return;
  try {
    return res.json(await saveEvidenceDraft({ disputeRowId: row.id, adminUserId: resolveRequestUserId(req)!, draft: (req.body ?? {}).evidence }));
  } catch (err) {
    return fail(res, err, "platformDisputes.evidenceDraft");
  }
}

export async function postEvidenceSubmit(req: Request, res: Response) {
  const row = await existing(req, res);
  if (!row) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.confirm !== true) {
    return res.status(400).json({ message: "Confirm that you reviewed the evidence.", code: "CONFIRMATION_REQUIRED" });
  }
  try {
    return res.json(await submitEvidence({ disputeRowId: row.id, adminUserId: resolveRequestUserId(req)!, reviewedHash: body.reviewedHash }));
  } catch (err) {
    return fail(res, err, "platformDisputes.evidenceSubmit");
  }
}

type RecoveryKind = "approve" | "retry";

/**
 * Fresh-MFA step-up for the two admin actions that take money back from a connected account
 * (security assessment 2026-12-07, INFO-02). Runs after the cheap input checks and before anything
 * that calls Stripe or writes dispute/payment rows:
 *  - support-view (impersonation) sessions are refused;
 *  - `proveActingAdminFactor` re-reads the admin from the database (SUPER_ADMIN, platform admin,
 *    active, no pending password change, MFA enrolled) and verifies the code with
 *    `verifyAndConsumeTotp`, which burns the code's time step: a code works once, an old code fails;
 *  - nothing is remembered between requests, so every approval and every retry needs its own code;
 *  - success is recorded with the fail-closed audit write before the operation (503 if it fails);
 *    a failed check is recorded best-effort. The code itself is never logged or returned.
 * The session itself was already checked by authMiddleware (token version, refresh session) and
 * requirePlatformAdmin on this router.
 */
async function requireRecoveryStepUp(
  req: Request,
  res: Response,
  row: ExistingDispute,
  kind: RecoveryKind,
  requestedAmountCents: number | null,
): Promise<string | null> {
  const adminUserId = resolveRequestUserId(req);
  if (!adminUserId) {
    res.status(401).json({ message: "Authentication required" });
    return null;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const ctx = auditRequestContext(req);
  const target = { disputeRowId: row.id, stripeDisputeId: row.stripeDisputeId, businessId: row.businessId, kind };
  if (req.user?.impersonatedBy) {
    res.status(403).json({ message: "Insufficient permissions" });
    return null;
  }
  const code = typeof body.code === "string" ? body.code.trim() : "";
  if (!code) {
    await writeAuditLog({
      userId: adminUserId,
      action: "stripe_dispute.recovery_step_up_failed",
      metadata: JSON.stringify({ ...target, failure: "code_missing", ...ctx }),
    });
    res.status(403).json({ message: "Enter the current code from your authenticator app.", code: "MFA_STEP_UP_REQUIRED" });
    return null;
  }
  try {
    await proveActingAdminFactor(adminUserId, code);
  } catch (err) {
    const unavailable = err instanceof AdminMfaResetError && err.code === "UNAVAILABLE";
    if (!(err instanceof AdminMfaResetError)) logServerError("platformDisputes.recoveryStepUp", err);
    await writeAuditLog({
      userId: adminUserId,
      action: "stripe_dispute.recovery_step_up_failed",
      metadata: JSON.stringify({ ...target, failure: unavailable ? "verification_unavailable" : "code_rejected", ...ctx }),
    });
    if (unavailable || !(err instanceof AdminMfaResetError)) {
      res.status(503).json({ message: "The code could not be checked right now. Please try again.", code: "MFA_STEP_UP_UNAVAILABLE" });
    } else {
      res.status(403).json({ message: "That code is not valid. Enter a new code from your authenticator app.", code: "MFA_STEP_UP_FAILED" });
    }
    return null;
  }
  const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 300) : "";
  try {
    await writeAuditLogStrict({
      userId: adminUserId,
      action: "stripe_dispute.recovery_step_up_verified",
      metadata: JSON.stringify({ ...target, requestedAmountCents, ...(reason ? { reason } : {}), ...ctx }),
    });
  } catch {
    res.status(503).json({ message: "This action can't be recorded right now, so it was not carried out. Try again shortly.", code: "AUDIT_UNAVAILABLE" });
    return null;
  }
  return adminUserId;
}

async function auditRecoveryOutcome(adminUserId: string, row: ExistingDispute, kind: RecoveryKind, outcome: Record<string, unknown>) {
  await writeAuditLog({
    userId: adminUserId,
    action: "stripe_dispute.recovery_admin_outcome",
    metadata: JSON.stringify({ disputeRowId: row.id, stripeDisputeId: row.stripeDisputeId, businessId: row.businessId, kind, ...outcome }),
  });
}

function outcomeOf(result: { status: string; amountCents: number; recoveredCents: number; outstandingCents: number }) {
  return { result: result.status, amountCents: result.amountCents, recoveredCents: result.recoveredCents, outstandingCents: result.outstandingCents };
}

export async function postDisputeRecovery(req: Request, res: Response) {
  const row = await existing(req, res);
  if (!row) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.confirm !== true) {
    return res.status(400).json({ message: "Confirm the recovery.", code: "CONFIRMATION_REQUIRED" });
  }
  if (body.transferId !== undefined || body.accountId !== undefined || body.stripeAccountId !== undefined) {
    return res.status(400).json({ message: "Transfer and account come from Stripe, not from the request.", code: "CLIENT_STRIPE_ID_REJECTED" });
  }
  const amountCents = body.amountCents !== undefined ? Number(body.amountCents) : undefined;
  // Same rule as the service, checked here too so a typo never costs the admin an authenticator code.
  if (amountCents !== undefined && (!Number.isInteger(amountCents) || amountCents <= 0)) {
    return res.status(400).json({ message: "Enter a whole positive amount in cents.", code: "INVALID_AMOUNT" });
  }
  const adminUserId = await requireRecoveryStepUp(req, res, row, "approve", amountCents ?? null);
  if (!adminUserId) return;
  try {
    const result = await approveAndRecover({
      disputeRowId: row.id,
      adminUserId,
      ...(amountCents !== undefined ? { amountCents } : {}),
    });
    await auditRecoveryOutcome(adminUserId, row, "approve", outcomeOf(result));
    return res.json(result);
  } catch (err) {
    await auditRecoveryOutcome(adminUserId, row, "approve", { result: "error", errorCode: (err as { code?: unknown })?.code ?? "unexpected" });
    return fail(res, err, "platformDisputes.recovery");
  }
}

/** POST /disputes/:id/recovery/retry — "retry now" within the existing approval (confirmation + fresh MFA). */
export async function postDisputeRecoveryRetry(req: Request, res: Response) {
  const row = await existing(req, res);
  if (!row) return;
  if ((req.body ?? {}).confirm !== true) {
    return res.status(400).json({ message: "Confirm the retry.", code: "CONFIRMATION_REQUIRED" });
  }
  const adminUserId = await requireRecoveryStepUp(req, res, row, "retry", null);
  if (!adminUserId) return;
  try {
    const result = await retryApprovedRecovery({ disputeRowId: row.id, adminUserId });
    await auditRecoveryOutcome(adminUserId, row, "retry", outcomeOf(result));
    return res.json(result);
  } catch (err) {
    await auditRecoveryOutcome(adminUserId, row, "retry", { result: "error", errorCode: (err as { code?: unknown })?.code ?? "unexpected" });
    return fail(res, err, "platformDisputes.recoveryRetry");
  }
}

/** POST /disputes/:id/recovery/cancel — stops an approval and its retries; moves no money. */
export async function postDisputeRecoveryCancel(req: Request, res: Response) {
  const row = await existing(req, res);
  if (!row) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.confirm !== true) {
    return res.status(400).json({ message: "Confirm the cancellation.", code: "CONFIRMATION_REQUIRED" });
  }
  try {
    const cancelled = await cancelApprovedRecovery({
      disputeRowId: row.id,
      adminUserId: resolveRequestUserId(req)!,
      reason: typeof body.reason === "string" ? body.reason.slice(0, 160) : "",
    });
    return res.json({ cancelled });
  } catch (err) {
    return fail(res, err, "platformDisputes.recoveryCancel");
  }
}

/** GET /disputes/:id/recovery/context — transfer, reversals and account balance read from Stripe. */
export async function getDisputeRecoveryContext(req: Request, res: Response) {
  const row = await existing(req, res);
  if (!row) return;
  try {
    return res.json(await getRecoveryContext(row.id));
  } catch (err) {
    return fail(res, err, "platformDisputes.recoveryContext");
  }
}
