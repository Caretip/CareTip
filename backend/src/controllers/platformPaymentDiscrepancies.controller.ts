/**
 * Platform admin: payment discrepancies (read). Mounted behind platform.routes (auth + platform admin
 * + access audit). Admin recovery actions live in platformPaymentRecovery.controller.ts.
 */
import type { Request, Response } from "express";
import { logServerError, clientSafeMessage } from "../utils/httpErrors.js";
import { parseBoundedSkip } from "../utils/paginationLimits.js";
import {
  getPaymentDiscrepancy,
  listPaymentDiscrepancies,
  paymentDiscrepancySummary,
} from "../services/payments/paymentDiscrepancyAdmin.service.js";
import {
  availableRecoveryActions,
  executeRecoveryAction,
  listRecoveryActions,
  PaymentRecoveryError,
  RECOVERY_RESOLUTIONS,
  recoveryPolicyFor,
} from "../services/payments/paymentRecovery.service.js";
import { resolveRequestUserId } from "../middleware/auth.middleware.js";
import { prisma } from "../prisma.js";

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

export async function listDiscrepancies(req: Request, res: Response) {
  try {
    const take = Math.min(Math.max(Number(req.query.take) || 50, 1), 100);
    const skip = parseBoundedSkip(req.query.skip);
    const olderThanHours = Number(req.query.olderThanHours);
    const result = await listPaymentDiscrepancies({
      status: str(req.query.status) ?? "open",
      workflow: str(req.query.workflow),
      kind: str(req.query.kind),
      q: str(req.query.q),
      olderThanHours: Number.isFinite(olderThanHours) ? olderThanHours : undefined,
      take,
      skip,
    });
    return res.json(result);
  } catch (err) {
    logServerError("platform.listDiscrepancies", err);
    return res.status(500).json({ message: clientSafeMessage(err, "Discrepancies are unavailable") });
  }
}

export async function getDiscrepancySummary(_req: Request, res: Response) {
  try {
    return res.json(await paymentDiscrepancySummary());
  } catch (err) {
    logServerError("platform.getDiscrepancySummary", err);
    return res.status(500).json({ message: clientSafeMessage(err, "Discrepancies are unavailable") });
  }
}

export async function getDiscrepancy(req: Request, res: Response) {
  try {
    const id = String(req.params.id ?? "").slice(0, 64);
    const row = await getPaymentDiscrepancy(id);
    if (!row) return res.status(404).json({ message: "Discrepancy not found" });
    const raw = await prisma.paymentDiscrepancy.findUniqueOrThrow({
      where: { id },
      select: { kind: true, status: true, stripeCheckoutSessionId: true, subjectKey: true, adminResolution: true, adminResolutionNote: true, adminResolvedAt: true },
    });
    const policy = recoveryPolicyFor(raw.kind);
    return res.json({
      ...row,
      adminResolution: raw.adminResolution,
      adminResolutionNote: raw.adminResolutionNote,
      adminResolvedAt: raw.adminResolvedAt?.toISOString() ?? null,
      availableActions: availableRecoveryActions(raw),
      repairEffect: policy.repair ? (policy.repairEffect ?? null) : null,
      resolutions: RECOVERY_RESOLUTIONS,
      actions: (await listRecoveryActions(id)).map((a) => ({
        id: a.id,
        action: a.action,
        outcome: a.outcome,
        actorUserId: a.actorUserId,
        resolution: a.resolution,
        note: a.note,
        createdAt: a.createdAt.toISOString(),
        completedAt: a.completedAt?.toISOString() ?? null,
      })),
    });
  } catch (err) {
    logServerError("platform.getDiscrepancy", err);
    return res.status(500).json({ message: clientSafeMessage(err, "Discrepancies are unavailable") });
  }
}

/**
 * POST /platform/payment-discrepancies/:id/actions {action, note?, resolution?, confirm?}
 * Platform admin only (router), rate limited. The actor is the session user — never the body.
 * Money-relevant repair needs confirm:true and a written reason; all attempts are recorded.
 */
export async function postDiscrepancyAction(req: Request, res: Response) {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const action = body.action;
  if (
    action !== "recheck" &&
    action !== "repair" &&
    action !== "record_resolution" &&
    action !== "approve_reversal" &&
    action !== "reject_reversal"
  ) {
    return res.status(400).json({ message: "Unknown action.", code: "ACTION_NOT_ALLOWED" });
  }
  // Stripe objects and amounts come from Stripe and the ledger, never from the request. The one
  // exception is approvedAmountCents on approve_reversal: it does not set the amount, it binds the
  // approval to the amount the administrator reviewed (review M1); the server rejects it if the
  // ledger no longer requires exactly that amount.
  for (const k of ["amountCents", "transferId", "refundId", "stripeAccountId", "paymentIntentId", "status"]) {
    if (body[k] !== undefined) {
      return res.status(400).json({ message: "Only action, note, resolution, confirm and approvedAmountCents are accepted.", code: "CLIENT_FIELD_REJECTED" });
    }
  }
  if (body.approvedAmountCents !== undefined && action !== "approve_reversal") {
    return res.status(400).json({ message: "approvedAmountCents is only accepted when approving a reversal.", code: "CLIENT_FIELD_REJECTED" });
  }
  const actorUserId = resolveRequestUserId(req);
  if (!actorUserId) return res.status(401).json({ message: "Authentication required" });
  if (action === "approve_reversal" && typeof body.approvedAmountCents !== "number") {
    return res.status(400).json({ message: "Approve the exact amount shown (whole cents).", code: "APPROVED_AMOUNT_REQUIRED" });
  }
  try {
    const result = await executeRecoveryAction({
      discrepancyId: String(req.params.id ?? "").slice(0, 64),
      action,
      actorUserId,
      note: typeof body.note === "string" ? body.note : undefined,
      resolution: typeof body.resolution === "string" ? body.resolution : undefined,
      confirm: body.confirm === true,
      ...(action === "approve_reversal" ? { approvedAmountCents: body.approvedAmountCents } : {}),
    });
    return res.status(result.outcome === "failed" ? 502 : 200).json(result);
  } catch (err) {
    if (err instanceof PaymentRecoveryError) {
      const status =
        err.code === "NOT_FOUND"
          ? 404
          : err.code === "IN_PROGRESS" || err.code === "APPROVAL_STALE" || err.code === "REVERSAL_RETRY_LIMIT"
            ? 409
            : 400;
      return res.status(status).json({
        message: err.message,
        code: err.code,
        ...(Object.keys(err.details).length ? { details: err.details } : {}),
      });
    }
    logServerError("platform.postDiscrepancyAction", err);
    return res.status(500).json({ message: clientSafeMessage(err, "The action could not be completed") });
  }
}

/**
 * GET /platform/business-distribution-integrity — live read-only scan of every business's
 * distribution ledger, grouped per business. Detection only; never changes money or ledger rows.
 */
export async function getBusinessDistributionIntegrity(_req: Request, res: Response) {
  try {
    const { buildBusinessDistributionIntegrityReport } = await import(
      "../services/businessDistributionIntegrityReport.service.js"
    );
    return res.json(await buildBusinessDistributionIntegrityReport());
  } catch (err) {
    logServerError("platform.getBusinessDistributionIntegrity", err);
    return res.status(500).json({ message: clientSafeMessage(err, "The integrity check is unavailable") });
  }
}

/** GET /platform/internal-jobs/health — last successful run per job from the audit trail. */
export async function getInternalJobsHealth(_req: Request, res: Response) {
  try {
    const { getInternalJobHealth } = await import("../services/internalJobHealth.service.js");
    return res.json(await getInternalJobHealth());
  } catch (err) {
    logServerError("platform.getInternalJobsHealth", err);
    return res.status(500).json({ message: clientSafeMessage(err, "Job health is unavailable") });
  }
}
