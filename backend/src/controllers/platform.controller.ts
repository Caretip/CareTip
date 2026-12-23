import type { Request, Response } from "express";
import * as accountRecovery from "../services/accountRecovery.service.js";
import * as platformService from "../services/platform.service.js";
import * as businessService from "../services/business.service.js";
import { prisma } from "../prisma.js";
import {
  AdminMfaResetError,
  approveAdminMfaResetRequest,
  listAdminMfaResetRequests,
  rejectAdminMfaResetRequest,
} from "../services/adminMfaReset.service.js";
import * as platformAnalyticsService from "../services/platformAnalytics.service.js";
import {
  uploadPlatformBusinessLogoImage,
  uploadPlatformVerificationDocument,
  removeStoredUploadReferenceIfPossible,
} from "../services/upload.service.js";
import {
  logServerError,
  clientSafeMessage,
} from "../utils/httpErrors.js";
import { removeUploadedObjectByPublicUrlIfPossible } from "../lib/supabaseStorageClient.js";
import { sanitizeIanaTimezone, DEFAULT_BUSINESS_TIMEZONE } from "../utils/businessTime.js";
import { DateTime } from "luxon";
import { isPrismaPoolTimeout } from "../utils/prismaErrors.js";
import { parseBoundedSkip } from "../utils/paginationLimits.js";
import { ProfileFieldValidationError } from "../lib/contactFieldValidation.js";
import {
  SPONSORED_CAPABILITY_PROFILE_KEYS,
  SPONSORED_PROGRAMMES,
  isSponsoredCapabilityProfileKey,
  isSponsoredProgrammeKey,
  type SponsoredCapabilityProfileKey,
  type SponsoredProgrammeKey,
} from "../config/sponsoredAccess.config.js";
import {
  activateSponsoredAccessGrant,
  createSponsoredAccessGrant,
  listSponsoredGrantsForBusiness,
  revokeSponsoredAccessGrant,
  updateSponsoredAccessGrant,
} from "../services/sponsoredAccess.service.js";

export async function getOnboardingQueueMetrics(_req: Request, res: Response) {
  try {
    const { getOnboardingQueueMetrics, getFullyVerifiedBusinessCount } = await import(
      "../services/platformBusinessList.service.js"
    );
    const metrics = await getOnboardingQueueMetrics();
    return res.json(metrics);
  } catch (err) {
    logServerError("platform.getOnboardingQueueMetrics", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't load onboarding queue metrics."),
    });
  }
}

export async function verifyBusinessOnboarding(req: Request, res: Response) {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ message: "id is required" });
    const body = req.body as { status?: string; reviewNote?: string } | undefined;
    const raw = body?.status;
    const action =
      raw === "rejected" || raw === "approved" || raw === "submitted"
        ? raw
        : "approved";
    const { updateOnboardingVerificationStatus } = await import(
      "../services/businessVerificationWorkflow.service.js"
    );
    await updateOnboardingVerificationStatus(id, action, {
      reviewNote: body?.reviewNote,
      adminUserId: req.user?.userId ?? req.user?.id,
    });
    return res.json({ success: true });
  } catch (err) {
    logServerError("platform.verifyBusinessOnboarding", err);
    return res.status(400).json({
      message: clientSafeMessage(err, "We couldn't update onboarding verification."),
    });
  }
}

export async function verifyBusinessKyc(req: Request, res: Response) {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ message: "id is required" });
    const body = req.body as { status?: string; reviewNote?: string } | undefined;
    const raw = body?.status;
    const action =
      raw === "rejected" || raw === "verified" || raw === "pending" || raw === "pending_review"
        ? raw === "pending"
          ? "pending_review"
          : raw === "verified"
            ? "verified"
            : raw
        : "verified";
    const { updateKycVerificationStatus } = await import(
      "../services/businessVerificationWorkflow.service.js"
    );
    await updateKycVerificationStatus(id, action as "verified" | "rejected" | "pending_review", {
      reviewNote: body?.reviewNote,
    });
    return res.json({ success: true });
  } catch (err) {
    logServerError("platform.verifyBusinessKyc", err);
    return res.status(400).json({
      message: clientSafeMessage(err, "We couldn't update KYC verification."),
    });
  }
}

export async function getKycQueueMetrics(_req: Request, res: Response) {
  try {
    const metrics = await platformService.getKycQueueMetrics();
    return res.json(metrics);
  } catch (err) {
    logServerError("platform.getKycQueueMetrics", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't load KYC queue metrics."),
    });
  }
}

export async function patchBusinessKycReviewNotes(req: Request, res: Response) {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ message: "id is required" });
    const notes =
      typeof req.body?.notes === "string" ? req.body.notes : req.body?.notes === null ? null : undefined;
    if (notes === undefined) {
      return res.status(400).json({ message: "notes is required" });
    }
    const business = await platformService.updateBusinessKycReviewNotes(id, notes);
    return res.json({ success: true, business });
  } catch (err) {
    logServerError("platform.patchBusinessKycReviewNotes", err);
    return res.status(400).json({
      message: clientSafeMessage(err, "We couldn't save review notes."),
    });
  }
}

export async function getHealth(_req: Request, res: Response) {
  try {
    const [database, stripe] = await Promise.all([
      platformService.checkDatabaseHealth(),
      platformService.checkStripeHealthCached(),
    ]);
    return res.json({
      database,
      stripe,
    });
  } catch (err) {
    logServerError("platform.getHealth", err);
    return res.status(503).json({
      message: clientSafeMessage(err, "We couldn't verify payment setup. Please try again."),
    });
  }
}

export async function listTransactions(req: Request, res: Response) {
  try {
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    const take = Math.min(Math.max(Number(req.query.take) || 50, 1), 100);
    const skip = parseBoundedSkip(req.query.skip);
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const result = await platformService.listGlobalTransactions({ q, take, skip, status });
    return res.json(result);
  } catch (err) {
    logServerError("platform.listTransactions", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't load global transactions. Try again."),
    });
  }
}

export async function listRefunds(req: Request, res: Response) {
  try {
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    const kind = typeof req.query.kind === "string" ? req.query.kind : undefined;
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const take = Math.min(Math.max(Number(req.query.take) || 50, 1), 100);
    const skip = parseBoundedSkip(req.query.skip);
    const { listTipRefunds } = await import("../services/finance/tipRefunds.service.js");
    const result = await listTipRefunds({ q, take, skip, kind, status });
    return res.json(result);
  } catch (err) {
    logServerError("platform.listRefunds", err);
    return res.status(500).json({
      ledgerAvailable: false,
      total: 0,
      items: [],
      message: clientSafeMessage(err, "No refund data available"),
    });
  }
}

export async function listConnectPayouts(req: Request, res: Response) {
  try {
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const businessId = typeof req.query.businessId === "string" ? req.query.businessId : undefined;
    const reconciliationStatus =
      typeof req.query.reconciliationStatus === "string" ? req.query.reconciliationStatus : undefined;
    const currency = typeof req.query.currency === "string" ? req.query.currency : undefined;
    const method = typeof req.query.method === "string" ? req.query.method : undefined;
    const createdFrom = typeof req.query.createdFrom === "string" ? req.query.createdFrom : undefined;
    const createdTo = typeof req.query.createdTo === "string" ? req.query.createdTo : undefined;
    const recipient = typeof req.query.recipient === "string" ? req.query.recipient : undefined;
    const movement = typeof req.query.movement === "string" ? req.query.movement : undefined;
    const take = Math.min(Math.max(Number(req.query.take) || 50, 1), 100);
    const skip = parseBoundedSkip(req.query.skip);
    const { listPlatformConnectActivity } = await import("../services/platformConnectActivity.service.js");
    const result = await listPlatformConnectActivity({
      q,
      status,
      businessId,
      reconciliationStatus,
      currency,
      method,
      createdFrom,
      createdTo,
      recipient,
      movement,
      take,
      skip,
    });
    return res.json(result);
  } catch (err) {
    logServerError("platform.listConnectPayouts", err);
    return res.status(500).json({
      total: 0,
      items: [],
      message: clientSafeMessage(err, "We couldn't load Connect payouts. Try again."),
    });
  }
}

export async function getConnectPayout(req: Request, res: Response) {
  try {
    const id = typeof req.params.id === "string" ? req.params.id.trim() : "";
    if (!id) return res.status(400).json({ message: "Invalid payout id" });
    const { getPlatformConnectActivity } = await import("../services/platformConnectActivity.service.js");
    const payout = await getPlatformConnectActivity(id);
    if (!payout) return res.status(404).json({ message: "Payout not found" });
    return res.json(payout);
  } catch (err) {
    logServerError("platform.getConnectPayout", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't load that payout. Try again."),
    });
  }
}

export async function retryConnectPayoutReconciliation(req: Request, res: Response) {
  try {
    const id = typeof req.params.id === "string" ? req.params.id.trim() : "";
    if (!id) return res.status(400).json({ message: "Invalid payout id" });
    if (id.startsWith("ep_") || id.startsWith("ct_")) {
      return res.status(400).json({ message: "CareTip sync retry applies to business payouts only." });
    }
    const { retryPlatformConnectPayoutReconciliation } = await import(
      "../services/stripeConnectPayout.service.js"
    );
    const result = await retryPlatformConnectPayoutReconciliation(id);
    if (!result) return res.status(404).json({ message: "Payout not found" });
    const uid = req.user?.sub ?? req.user?.userId ?? req.user?.id ?? null;
    const { writeAuditLog } = await import("../services/audit.service.js");
    await writeAuditLog({
      userId: uid,
      action: "platform.connect_payout.retry_reconciliation",
      metadata: JSON.stringify({ payoutId: id, status: result.status, reason: result.reason }),
    });
    return res.json(result);
  } catch (err) {
    logServerError("platform.retryConnectPayoutReconciliation", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't retry CareTip sync. Try again."),
    });
  }
}

/**
 * Complete refund-ledger CSV (no row cap). Streamed in keyset pages pinned to the export start; the
 * expected row count is sent as X-CareTip-Export-Row-Count and a short stream is aborted, never ended.
 */
export async function exportRefunds(req: Request, res: Response) {
  let streaming = false;
  try {
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    const kind = typeof req.query.kind === "string" ? req.query.kind : undefined;
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const { streamTipRefundsCsv, countTipRefundsForExport } = await import("../services/finance/tipRefunds.service.js");
    const snapshotAt = new Date();
    const expected = await countTipRefundsForExport({ q, kind, status, snapshotAt });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="caretip-refunds-ledger.csv"');
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-CareTip-Export-Row-Count", String(expected));
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition, X-CareTip-Export-Row-Count");
    res.status(200);
    streaming = true;
    const written = await streamTipRefundsCsv({ q, kind, status, snapshotAt }, async (chunk) => {
      if (!res.write(chunk)) await new Promise<void>((resolve) => res.once("drain", resolve));
    });
    if (written !== expected) {
      logServerError("platform.exportRefunds.incomplete", new Error("row count mismatch"), { expected, written });
      res.destroy(new Error("export incomplete"));
      return;
    }
    res.end();
  } catch (err) {
    logServerError("platform.exportRefunds", err);
    if (streaming) {
      res.destroy(err instanceof Error ? err : new Error("export failed"));
      return;
    }
    return res.status(500).json({
      message: clientSafeMessage(err, "No refund data available"),
    });
  }
}

export async function getStats(_req: Request, res: Response) {
  try {
    const stats = await platformService.getGlobalPlatformStats();
    return res.json(stats);
  } catch (err) {
    logServerError("platform.getStats", err);
    // Never crash the platform admin dashboard on aggregation errors.
    // Return safe defaults so the UI can still render (and surface a FixPrompt).
    return res.json({
      totalVolumeEur: 0,
      totalVolumeEurFormatted: "0.00",
      transactionCount: 0,
      successTransactionCount: 0,
      businessesCount: 0,
      employeesCount: 0,
      locationsCount: 0,
      activeUsersCount: 0,
      businessesWithSuccessfulTips: 0,
      platformTotalTipsFromBusinessRollupEur: 0,
      platformTotalsConsistent: false,
      warning: clientSafeMessage(err, "We couldn't load platform statistics. Try again."),
    });
  }
}

export async function getAnalytics(req: Request, res: Response) {
  try {
    const days = req.query.days;
    const timezone =
      typeof req.query.timezone === "string"
        ? sanitizeIanaTimezone(req.query.timezone)
        : DEFAULT_BUSINESS_TIMEZONE;
    const data = await platformAnalyticsService.getPlatformAnalytics({ days, timezone });
    return res.json(data);
  } catch (err) {
    logServerError("platform.getAnalytics", err);
    if (isPrismaPoolTimeout(err)) {
      return res.status(503).json({
        message: "The server is busy. Please try again in a moment.",
      });
    }
    // Safe empty analytics payload: charts must not break the admin dashboard.
    const rawDays = typeof req.query.days === "string" ? Number(req.query.days) : 30;
    const rangeDays = Number.isFinite(rawDays) ? Math.min(Math.max(Math.floor(rawDays), 7), 120) : 30;
    const timezone =
      typeof req.query.timezone === "string"
        ? sanitizeIanaTimezone(req.query.timezone)
        : DEFAULT_BUSINESS_TIMEZONE;
    const localEnd = DateTime.now().setZone(timezone).startOf("day");
    const localStart = localEnd.minus({ days: rangeDays - 1 });
    const growth: Array<{ date: string; newUsers: number; newBusinesses: number; newTips: number }> = [];
    const tipVolume: Array<{ date: string; tipsEur: number; tipCount: number }> = [];
    for (let i = 0; i < rangeDays; i += 1) {
      const iso = localStart.plus({ days: i }).toFormat("yyyy-MM-dd");
      growth.push({ date: iso, newUsers: 0, newBusinesses: 0, newTips: 0 });
      tipVolume.push({ date: iso, tipsEur: 0, tipCount: 0 });
    }
    return res.json({
      timezone,
      rangeDays,
      generatedAt: new Date().toISOString(),
      cacheTtlSeconds: 60,
      userDistributionScope: "all_time",
      tipStatusScope: "range",
      userDistribution: [
        { role: "business", count: 0 },
        { role: "employee", count: 0 },
        { role: "platform_admin", count: 0 },
      ],
      tipStatus: [
        { status: "success", count: 0 },
        { status: "pending", count: 0 },
        { status: "failed", count: 0 },
      ],
      growth,
      tipVolume,
      topBusinessesByTips: [],
      payoutAnalytics: {
        summary: {
          businessPayoutCount: 0,
          employeePayoutCount: 0,
          businessVolumeEur: 0,
          employeeVolumeEur: 0,
          paidCount: 0,
          pendingCount: 0,
          failedCount: 0,
        },
        volumeByDay: [],
        statusBreakdown: [],
      },
      warning: clientSafeMessage(err, "We couldn't load analytics right now. Try again."),
    });
  }
}

/** SuperAdmin: all businesses with live KYC fields, tip totals, and staff/location counts. */
export async function listBusinesses(req: Request, res: Response) {
  const query = req.query as Record<string, unknown>;
  const {
    hasBusinessListQueryParams,
    listPlatformBusinesses,
    parseBusinessListQuery,
  } = await import("../services/platformBusinessList.service.js");

  if (hasBusinessListQueryParams(query)) {
    try {
      const params = parseBusinessListQuery(query);
      const result = await listPlatformBusinesses(params);
      return res.json({ businesses: result.items, total: result.total });
    } catch (err) {
      logServerError("platform.listBusinesses.filtered", err);
      return res.status(500).json({
        message: clientSafeMessage(err, "We couldn't load the business list. Try again."),
      });
    }
  }

  try {
    const businesses = await platformService.getAllBusinessActivity();
    return res.json({ businesses });
  } catch (err) {
    logServerError("platform.listBusinesses", err);
    // Safe empty list: keep dashboard usable even when DB/schema is out of sync.
    return res.json({
      businesses: [],
      warning: clientSafeMessage(err, "We couldn't load the business list. Try again."),
    });
  }
}

export async function uploadBusinessLogo(req: Request, res: Response) {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ message: "id is required" });
    const file = req.file;
    if (!file?.buffer) {
      return res.status(400).json({ message: "File is required (multipart field name: file)" });
    }
    const existing = await prisma.business.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ message: "Business not found" });
    }
    const pathToStore = await uploadPlatformBusinessLogoImage(file.buffer, file.mimetype, id);
    try {
      await platformService.setBusinessLogoPath(id, pathToStore);
    } catch (dbErr) {
      await removeUploadedObjectByPublicUrlIfPossible(pathToStore);
      throw dbErr;
    }
    return res.json({ success: true, path: pathToStore });
  } catch (err) {
    logServerError("platform.uploadBusinessLogo", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't upload the logo. Try again."),
    });
  }
}

export async function uploadVerificationDocument(req: Request, res: Response) {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ message: "id is required" });
    const file = req.file;
    if (!file?.buffer) {
      return res.status(400).json({ message: "File is required (multipart field name: file)" });
    }
    const existing = await prisma.business.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ message: "Business not found" });
    }
    const pathToStore = await uploadPlatformVerificationDocument(file.buffer, file.mimetype, id);
    try {
      await platformService.setBusinessVerificationDocumentPath(id, pathToStore);
    } catch (dbErr) {
      await removeStoredUploadReferenceIfPossible(pathToStore);
      throw dbErr;
    }
    return res.json({ success: true, path: pathToStore });
  } catch (err) {
    logServerError("platform.uploadVerificationDocument", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't upload the verification document. Try again."),
    });
  }
}

export async function verifyBusiness(req: Request, res: Response) {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ message: "id is required" });
    const body = req.body as { status?: string; reviewNote?: string } | undefined;
    const raw = body?.status;
    const status =
      raw === "rejected" || raw === "pending" || raw === "verified" ? raw : "verified";
    const adminUserId = req.user?.userId ?? req.user?.id;
    await platformService.updateBusinessVerificationStatus(id, status, {
      reviewNote: body?.reviewNote,
      adminUserId,
    });
    return res.json({ success: true });
  } catch (err) {
    logServerError("platform.verifyBusiness", err);
    return res.status(400).json({
      message: clientSafeMessage(err, "We couldn't update verification status. Try again."),
    });
  }
}

export async function getBusiness(req: Request, res: Response) {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ message: "id is required" });
    const b = await platformService.getBusinessForAdmin(id);
    if (!b) return res.status(404).json({ message: "Business not found" });
    return res.json({ business: b });
  } catch (err) {
    logServerError("platform.getBusiness", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't load that business. Try again."),
    });
  }
}

/**
 * POST /api/platform/businesses/:id/stripe-connect-reminder
 * Inbox + push to the venue manager to finish Stripe Connect. At most one per venue per 24 h
 * (shared clock with the automatic 3-day reminder). Audited by auditPlatformWriteIntent.
 */
export async function postBusinessStripeConnectReminder(req: Request, res: Response) {
  try {
    const id = req.params.id?.trim();
    if (!id) return res.status(400).json({ message: "id is required" });
    const { remindBusinessToConnectStripe } = await import(
      "../services/notifications/businessStripeConnectReminder.service.js"
    );
    const result = await remindBusinessToConnectStripe(id);
    if (result.ok) return res.json({ sent: true, started: result.started });
    switch (result.reason) {
      case "not_found":
        return res.status(404).json({ message: "Business not found", code: "NOT_FOUND" });
      case "already_ready":
        return res.status(409).json({ message: "This venue's Stripe account is already ready.", code: "ALREADY_READY" });
      case "not_eligible":
        return res.status(409).json({
          message: "Only approved, active venues can be reminded.",
          code: "NOT_ELIGIBLE",
        });
      case "recently_reminded":
        return res.status(429).json({
          message: "This venue was already reminded in the last 24 hours.",
          code: "RECENTLY_REMINDED",
        });
      default:
        return res.status(500).json({ message: "We couldn't send the reminder. Try again.", code: "DELIVERY_FAILED" });
    }
  } catch (err) {
    logServerError("platform.postBusinessStripeConnectReminder", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't send the reminder. Try again."),
    });
  }
}

export async function getBusinessPayoutScheduleContext(req: Request, res: Response) {
  try {
    const { id } = req.params;
    if (!id?.trim()) return res.status(400).json({ message: "id is required" });
    const { getPlatformAdminBusinessPayoutScheduleContext } = await import(
      "../services/platformAdminPayoutSchedule.service.js"
    );
    const ctx = await getPlatformAdminBusinessPayoutScheduleContext(id.trim());
    if (!ctx) return res.status(404).json({ message: "Business not found" });
    return res.json(ctx);
  } catch (err) {
    logServerError("platform.getBusinessPayoutScheduleContext", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't load payout schedule details. Try again."),
    });
  }
}

/** SuperAdmin: removes the business graph and all manager/staff `User` rows for that venue. */
export async function deleteBusiness(req: Request, res: Response) {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ message: "id is required" });
    await businessService.deleteBusinessCascadeUsers(id, {
      actorUserId: req.user?.userId ?? req.user?.id ?? null,
    });
    return res.json({ success: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg === "Business not found") {
      return res.status(404).json({ message: msg });
    }
    if (err instanceof businessService.BusinessHardDeleteBlockedError) {
      return res.status(400).json({ message: err.message, blocker: err.blocker });
    }
    if (err instanceof businessService.BusinessHardDeleteOrderError) {
      logServerError("platform.deleteBusiness.deletionOrder", err);
      return res.status(500).json({
        message: clientSafeMessage(err, "We couldn't delete that business. Try again."),
      });
    }
    if (
      msg.startsWith("Cannot delete") ||
      msg.startsWith("Cannot hard-delete") ||
      msg.includes("unexpected role") ||
      msg.includes("delete aborted")
    ) {
      return res.status(400).json({ message: msg });
    }
    logServerError("platform.deleteBusiness", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't delete that business. Try again."),
    });
  }
}

/** Soft-delete draft/rejected onboarding requests with no production data. */
export async function softDeleteBusiness(req: Request, res: Response) {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ message: "id is required" });
    const body = req.body as { reason?: string } | undefined;
    const { softDeleteBusinessForAdmin } = await import(
      "../services/businessOperationalLifecycle.service.js"
    );
    await softDeleteBusinessForAdmin(id, {
      reason: body?.reason,
      adminUserId: req.user?.userId ?? req.user?.id,
    });
    return res.json({ success: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg === "Business not found") {
      return res.status(404).json({ message: msg });
    }
    if (msg.startsWith("Cannot") || msg.startsWith("Only")) {
      return res.status(400).json({ message: msg });
    }
    logServerError("platform.softDeleteBusiness", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't remove that business request. Try again."),
    });
  }
}

export async function updateBusinessOperationalStatus(req: Request, res: Response) {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ message: "id is required" });
    const body = req.body as { status?: string; reviewNote?: string } | undefined;
    const raw = body?.status;
    const action =
      raw === "suspended" || raw === "inactive" || raw === "active" ? raw : null;
    if (!action) {
      return res.status(400).json({
        message: "status must be one of: active, suspended, inactive",
      });
    }
    const { updateBusinessOperationalStatus: applyOperationalStatus } = await import(
      "../services/businessOperationalLifecycle.service.js"
    );
    await applyOperationalStatus(id, action, {
      reviewNote: body?.reviewNote,
      adminUserId: req.user?.userId ?? req.user?.id,
    });
    return res.json({ success: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg === "Business not found") {
      return res.status(404).json({ message: msg });
    }
    if (msg.startsWith("Cannot")) {
      return res.status(400).json({ message: msg });
    }
    logServerError("platform.updateBusinessOperationalStatus", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't update business status. Try again."),
    });
  }
}

export async function listAuditLogs(req: Request, res: Response) {
  try {
    const take = Math.min(Math.max(Number(req.query.take) || 100, 1), 200);
    const skip = parseBoundedSkip(req.query.skip);
    const result = await platformService.listAuditLogsForAdmin({ take, skip });
    return res.json(result);
  } catch (err) {
    logServerError("platform.listAuditLogs", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't load audit logs. Try again."),
    });
  }
}

export async function updateBusinessSubscriptionTier(req: Request, res: Response) {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ message: "id is required" });
    const tier = req.body?.subscriptionTier;
    if (tier !== "basic" && tier !== "premium" && tier !== "enterprise") {
      return res.status(400).json({ message: "subscriptionTier must be basic, premium, or enterprise" });
    }
    const actorUserId = req.user?.userId ?? req.user?.id;
    if (!actorUserId) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const business = await platformService.updateBusinessSubscriptionTier(id, tier, actorUserId);
    return res.json({ success: true, business });
  } catch (err) {
    logServerError("platform.updateBusinessSubscriptionTier", err);
    const { AdminSubscriptionStripeConflictError } = await import(
      "../lib/subscription/adminSubscriptionPolicy.js"
    );
    if (err instanceof AdminSubscriptionStripeConflictError) {
      return res.status(409).json({ message: err.message, code: err.code });
    }
    return res.status(400).json({
      message: clientSafeMessage(err, "We couldn't update the subscription tier. Try again."),
    });
  }
}

export async function updateBusiness(req: Request, res: Response) {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ message: "id is required" });
    const body = req.body as Record<string, unknown>;
    const business = await platformService.updateBusinessKyc(id, {
      legalContactName:
        body.legalContactName !== undefined ? (body.legalContactName as string | null) : undefined,
      contactEmail: body.contactEmail !== undefined ? (body.contactEmail as string | null) : undefined,
      contactPhone: body.contactPhone !== undefined ? (body.contactPhone as string | null) : undefined,
      registeredAddress:
        body.registeredAddress !== undefined ? (body.registeredAddress as string | null) : undefined,
    });
    return res.json({ success: true, business });
  } catch (err) {
    if (err instanceof ProfileFieldValidationError) {
      return res.status(400).json({
        message: err.message,
        code: err.code,
        field: err.field,
      });
    }
    logServerError("platform.updateBusiness", err);
    return res.status(400).json({
      message: clientSafeMessage(err, "We couldn't save business details. Try again."),
    });
  }
}

export async function listAnnouncements(req: Request, res: Response) {
  try {
    const take = Math.min(Math.max(Number(req.query.take) || 50, 1), 200);
    const skip = parseBoundedSkip(req.query.skip);
    const result = await platformService.listAnnouncementsForAdmin({ take, skip });
    return res.json(result);
  } catch (err) {
    logServerError("platform.listAnnouncements", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't load announcement history. Try again."),
    });
  }
}

export async function sendAnnouncement(req: Request, res: Response) {
  try {
    const body = req.body as Record<string, unknown>;
    const title = typeof body.title === "string" ? body.title : "";
    const message = typeof body.message === "string" ? body.message : typeof body.body === "string" ? body.body : "";
    const url = typeof body.url === "string" ? body.url : undefined;
    const audienceRaw = typeof body.audience === "string" ? body.audience : "all";
    const audience: platformService.PlatformAnnouncementAudience =
      audienceRaw === "managers" ||
      audienceRaw === "employees" ||
      audienceRaw === "admins"
        ? audienceRaw
        : "all";
    if (!title.trim() || !message.trim()) {
      return res.status(400).json({ message: "title and message are required" });
    }
    const adminId = req.user?.userId ?? req.user?.id;
    if (!adminId) return res.status(401).json({ message: "Authentication required" });

    const priorityRaw = typeof body.priority === "string" ? body.priority : "normal";
    const priority = priorityRaw === "high" ? "high" : "normal";
    const channelsBody =
      body.channels && typeof body.channels === "object"
        ? (body.channels as Record<string, unknown>)
        : undefined;

    const result = await platformService.sendPlatformAnnouncement({
      title,
      body: message,
      url,
      audience,
      createdById: adminId,
      priority,
      channels: {
        inApp: channelsBody?.inApp !== false,
        push: channelsBody?.push !== false,
        email: channelsBody?.email === true,
      },
      announcementId:
        typeof body.announcementId === "string" ? body.announcementId : undefined,
    });
    return res.json({
      success: true,
      recipientCount: result.recipientCount,
      announcementId: result.announcementId,
      message: `Announcement queued for ${result.recipientCount} user(s).`,
    });
  } catch (err) {
    logServerError("platform.sendAnnouncement", err);
    return res.status(400).json({
      message: clientSafeMessage(err, "We couldn't send that announcement. Try again."),
    });
  }
}

function respondRecoveryReviewError(res: Response, err: unknown) {
  if (err instanceof accountRecovery.AccountRecoveryError) {
    const status = { FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409, TOO_EARLY: 409, UNAVAILABLE: 503 }[err.code as string] ?? 400;
    return res.status(status).json({ message: err.message, code: err.code });
  }
  logServerError("platform.accountRecovery", err);
  return res.status(503).json({ message: "Please try again." });
}

/** Support view must never reach a review action: the reviewer must be themselves. */
function reviewerId(req: Request): string | null {
  if (req.user?.impersonatedBy) return null;
  return req.user?.userId ?? req.user?.id ?? null;
}

export async function listAccountRecoveryRequests(req: Request, res: Response) {
  try {
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    return res.json({ requests: await accountRecovery.listAccountRecoveryRequests(status) });
  } catch (err) {
    return respondRecoveryReviewError(res, err);
  }
}

export async function verifyAccountRecoveryIdentity(req: Request, res: Response) {
  const adminUserId = reviewerId(req);
  if (!adminUserId) return res.status(403).json({ message: "Insufficient permissions" });
  try {
    const body = req.body as { code?: unknown; method?: unknown; evidenceRef?: unknown };
    await accountRecovery.recordIdentityVerification({
      requestId: String(req.params.id ?? ""),
      adminUserId,
      code: body?.code,
      method: body?.method,
      evidenceRef: body?.evidenceRef,
    });
    return res.json({ ok: true });
  } catch (err) {
    return respondRecoveryReviewError(res, err);
  }
}

export async function approveAccountRecovery(req: Request, res: Response) {
  const adminUserId = reviewerId(req);
  if (!adminUserId) return res.status(403).json({ message: "Insufficient permissions" });
  try {
    const body = req.body as { code?: unknown; reason?: unknown };
    await accountRecovery.approveAccountRecovery({ requestId: String(req.params.id ?? ""), adminUserId, code: body?.code, reason: body?.reason });
    return res.json({ ok: true });
  } catch (err) {
    return respondRecoveryReviewError(res, err);
  }
}

export async function rejectAccountRecovery(req: Request, res: Response) {
  const adminUserId = reviewerId(req);
  if (!adminUserId) return res.status(403).json({ message: "Insufficient permissions" });
  try {
    await accountRecovery.rejectAccountRecovery({ requestId: String(req.params.id ?? ""), adminUserId, reason: (req.body as { reason?: unknown })?.reason });
    return res.json({ ok: true });
  } catch (err) {
    return respondRecoveryReviewError(res, err);
  }
}

export async function resetUserMfa(req: Request, res: Response) {
  try {
    const adminUserId = req.user?.userId ?? req.user?.id;
    if (!adminUserId) return res.status(401).json({ message: "Authentication required" });
    if (req.user?.impersonatedBy) return res.status(403).json({ message: "Insufficient permissions" });
    const body = req.body as { code?: unknown; reason?: unknown };
    const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
    const adminCode = typeof body?.code === "string" ? body.code : "";
    if (!reason || !adminCode) return res.status(400).json({ message: "code and reason are required" });
    const result = await platformService.resetUserMfaAsPlatformAdmin({
      adminUserId,
      adminCode,
      targetUserId: String(req.params.userId ?? ""),
      reason,
    });
    if (result.status === "pending_approval") {
      // Platform admin target: a second, different admin must approve (two-person rule).
      return res.status(202).json({
        ok: true,
        status: "pending_approval",
        requestId: result.requestId,
        expiresAt: result.expiresAt.toISOString(),
      });
    }
    return res.json({ ok: true, status: "completed" });
  } catch (err) {
    if (err instanceof AdminMfaResetError) return respondAdminMfaResetError(res, err);
    const msg = err instanceof Error ? err.message : "";
    if (msg === "Forbidden") return res.status(403).json({ message: "Insufficient permissions" });
    if (msg === "User not found") return res.status(404).json({ message: msg });
    logServerError("platform.resetUserMfa", err);
    return res.status(503).json({ message: "Please try again." });
  }
}

function respondAdminMfaResetError(res: Response, err: AdminMfaResetError) {
  const status: Record<AdminMfaResetError["code"], number> = {
    FORBIDDEN: 403,
    SELF_APPROVAL: 403,
    NOT_FOUND: 404,
    ALREADY_PENDING: 409,
    ALREADY_DECIDED: 409,
    EXPIRED: 410,
    INVALID_INPUT: 400,
    UNAVAILABLE: 503,
  };
  return res.status(status[err.code]).json({ message: err.message, code: err.code });
}

/** GET /platform/admin-mfa-resets — open and recent two-person admin MFA reset requests. */
export async function listAdminMfaResets(_req: Request, res: Response) {
  try {
    return res.json({ requests: await listAdminMfaResetRequests() });
  } catch (err) {
    logServerError("platform.listAdminMfaResets", err);
    return res.status(503).json({ message: "Please try again." });
  }
}

/** POST /platform/admin-mfa-resets/:id/approve { code } — second admin, own TOTP. */
export async function approveAdminMfaReset(req: Request, res: Response) {
  try {
    const adminUserId = req.user?.userId ?? req.user?.id;
    if (!adminUserId) return res.status(401).json({ message: "Authentication required" });
    if (req.user?.impersonatedBy) return res.status(403).json({ message: "Insufficient permissions" });
    const code = typeof (req.body as { code?: unknown })?.code === "string" ? (req.body as { code: string }).code : "";
    if (!code) return res.status(400).json({ message: "code is required" });
    await approveAdminMfaResetRequest({ requestId: String(req.params.id ?? ""), approverUserId: adminUserId, code });
    return res.json({ ok: true, status: "completed" });
  } catch (err) {
    if (err instanceof AdminMfaResetError) return respondAdminMfaResetError(res, err);
    logServerError("platform.approveAdminMfaReset", err);
    return res.status(503).json({ message: "Please try again." });
  }
}

/** POST /platform/admin-mfa-resets/:id/reject { reason } — any platform admin; changes nothing on the target. */
export async function rejectAdminMfaReset(req: Request, res: Response) {
  try {
    const adminUserId = req.user?.userId ?? req.user?.id;
    if (!adminUserId) return res.status(401).json({ message: "Authentication required" });
    if (req.user?.impersonatedBy) return res.status(403).json({ message: "Insufficient permissions" });
    await rejectAdminMfaResetRequest({
      requestId: String(req.params.id ?? ""),
      adminUserId,
      reason: (req.body as { reason?: unknown })?.reason,
    });
    return res.json({ ok: true, status: "rejected" });
  } catch (err) {
    if (err instanceof AdminMfaResetError) return respondAdminMfaResetError(res, err);
    logServerError("platform.rejectAdminMfaReset", err);
    return res.status(503).json({ message: "Please try again." });
  }
}

export async function impersonate(req: Request, res: Response) {
  try {
    const adminId = req.user?.userId ?? req.user?.id;
    if (!adminId) return res.status(401).json({ message: "Authentication required" });
    const businessId = (req.body as { businessId?: string }).businessId;
    if (!businessId || typeof businessId !== "string") {
      return res.status(400).json({ message: "businessId is required" });
    }
    const result = await platformService.impersonateBusinessManager(adminId, businessId);
    return res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg === "Forbidden") {
      return res.status(403).json({ message: "Insufficient permissions" });
    }
    if (msg === "Business not found") {
      return res.status(404).json({ message: msg });
    }
    logServerError("platform.impersonate", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't open support view for that venue. Try again."),
    });
  }
}


export async function getSubscriptionMonitoring(req: Request, res: Response) {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 30, 7), 90);
    const { getPlatformSubscriptionMonitoringBundle } = await import(
      "../services/commercial/platformSubscriptionMonitoring.service.js"
    );
    const data = await getPlatformSubscriptionMonitoringBundle(days);
    return res.json(data);
  } catch (err) {
    logServerError("platform.getSubscriptionMonitoring", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't load subscription monitoring."),
    });
  }
}

export async function listSubscriptionActivity(req: Request, res: Response) {
  try {
    const filterRaw = typeof req.query.filter === "string" ? req.query.filter : "all";
    const allowedFilters = new Set([
      "all",
      "successful",
      "failed",
      "trialing",
      "active",
      "cancelled",
      "past_due",
    ]);
    const filter = allowedFilters.has(filterRaw) ? filterRaw : "all";
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    const take = Math.min(Math.max(Number(req.query.take) || 25, 1), 100);
    const skip = parseBoundedSkip(req.query.skip);
    const sortRaw = typeof req.query.sort === "string" ? req.query.sort : "date";
    const sort = ["date", "business", "status", "amount"].includes(sortRaw)
      ? (sortRaw as "date" | "business" | "status" | "amount")
      : "date";
    const sortDir = req.query.sortDir === "asc" ? "asc" : "desc";

    const { listPlatformSubscriptionActivity } = await import(
      "../services/commercial/platformSubscriptionMonitoring.service.js"
    );
    const result = await listPlatformSubscriptionActivity({
      filter: filter as import("../services/commercial/platformSubscriptionMonitoring.service.js").PlatformSubscriptionActivityFilter,
      q,
      take,
      skip,
      sort,
      sortDir,
    });
    return res.json(result);
  } catch (err) {
    logServerError("platform.listSubscriptionActivity", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't load subscription activity."),
    });
  }
}

export async function getCommercialIntelligence(_req: Request, res: Response) {
  const startedAt = Date.now();
  try {
    const { getPlatformCommercialIntelligence } = await import(
      "../services/commercial/platformCommercialIntelligence.service.js"
    );
    const data = await getPlatformCommercialIntelligence();
    if (process.env.NODE_ENV !== "production") {
      console.info("[platform.getCommercialIntelligence] ok", {
        ms: Date.now() - startedAt,
        businessesScored: data.segments.growthCandidates.length +
          data.segments.atRisk.length +
          data.segments.premiumOpportunities.length +
          data.segments.enterpriseCandidates.length,
      });
    }
    return res.json(data);
  } catch (err) {
    logServerError("platform.getCommercialIntelligence", err, { ms: Date.now() - startedAt });
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't load commercial intelligence."),
    });
  }
}

export async function listSponsoredProgrammes(_req: Request, res: Response) {
  return res.json({
    programmes: Object.values(SPONSORED_PROGRAMMES).map((p) => ({
      programmeKey: p.programmeKey,
      profileKey: p.profileKey,
      labelKey: p.labelKey,
    })),
    capabilityProfiles: SPONSORED_CAPABILITY_PROFILE_KEYS.map((profileKey) => ({
      profileKey,
      labelKey: `sponsored.profiles.${profileKey}`,
    })),
  });
}

export async function listBusinessSponsoredAccess(req: Request, res: Response) {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ message: "id is required" });
    const business = await prisma.business.findUnique({ where: { id }, select: { id: true } });
    if (!business) return res.status(404).json({ message: "Business not found" });
    const grants = await listSponsoredGrantsForBusiness(id);
    return res.json({ grants });
  } catch (err) {
    logServerError("platform.listBusinessSponsoredAccess", err);
    return res.status(500).json({
      message: clientSafeMessage(err, "We couldn't load sponsored access grants."),
    });
  }
}

export async function createBusinessSponsoredAccess(req: Request, res: Response) {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ message: "id is required" });
    const business = await prisma.business.findUnique({ where: { id }, select: { id: true } });
    if (!business) return res.status(404).json({ message: "Business not found" });

    const body = req.body as Record<string, unknown>;
    const programmeKey = typeof body.programmeKey === "string" ? body.programmeKey.trim() : "";
    if (!isSponsoredProgrammeKey(programmeKey)) {
      return res.status(400).json({ message: "programmeKey must be a registered sponsored programme" });
    }

    const actorUserId = req.user?.userId ?? req.user?.id;
    const activate = body.activate !== false;
    const notes = typeof body.notes === "string" ? body.notes : null;
    const capabilityProfileRaw =
      typeof body.capabilityProfileKey === "string" ? body.capabilityProfileKey.trim() : null;
    const capabilityProfileKey =
      capabilityProfileRaw && isSponsoredCapabilityProfileKey(capabilityProfileRaw)
        ? (capabilityProfileRaw as SponsoredCapabilityProfileKey)
        : null;
    const expiresAtRaw = typeof body.expiresAt === "string" ? body.expiresAt.trim() : null;
    const expiresAt = expiresAtRaw ? new Date(expiresAtRaw) : null;
    if (expiresAtRaw && Number.isNaN(expiresAt?.getTime())) {
      return res.status(400).json({ message: "expiresAt must be a valid ISO date" });
    }

    const grant = await createSponsoredAccessGrant({
      businessId: id,
      programmeKey: programmeKey as SponsoredProgrammeKey,
      capabilityProfileKey,
      notes,
      expiresAt,
      activate,
      approvedByUserId: activate ? actorUserId ?? null : null,
    });
    return res.status(201).json({ grant });
  } catch (err) {
    logServerError("platform.createBusinessSponsoredAccess", err);
    return res.status(400).json({
      message: clientSafeMessage(err, "We couldn't create the sponsored access grant."),
    });
  }
}

export async function activateBusinessSponsoredAccess(req: Request, res: Response) {
  try {
    const { id, grantId } = req.params;
    if (!id || !grantId) return res.status(400).json({ message: "id and grantId are required" });
    const actorUserId = req.user?.userId ?? req.user?.id;
    if (!actorUserId) return res.status(401).json({ message: "Authentication required" });

    const grant = await prisma.sponsoredAccessGrant.findFirst({
      where: { id: grantId, businessId: id },
      select: { id: true },
    });
    if (!grant) return res.status(404).json({ message: "Sponsored access grant not found" });

    const updated = await activateSponsoredAccessGrant(grantId, actorUserId);
    return res.json({ grant: updated });
  } catch (err) {
    logServerError("platform.activateBusinessSponsoredAccess", err);
    return res.status(400).json({
      message: clientSafeMessage(err, "We couldn't activate sponsored access."),
    });
  }
}

export async function revokeBusinessSponsoredAccess(req: Request, res: Response) {
  try {
    const { id, grantId } = req.params;
    if (!id || !grantId) return res.status(400).json({ message: "id and grantId are required" });

    const grant = await prisma.sponsoredAccessGrant.findFirst({
      where: { id: grantId, businessId: id },
      select: { id: true },
    });
    if (!grant) return res.status(404).json({ message: "Sponsored access grant not found" });

    const updated = await revokeSponsoredAccessGrant(grantId);
    return res.json({ grant: updated });
  } catch (err) {
    logServerError("platform.revokeBusinessSponsoredAccess", err);
    return res.status(400).json({
      message: clientSafeMessage(err, "We couldn't revoke sponsored access."),
    });
  }
}

export async function updateBusinessSponsoredAccess(req: Request, res: Response) {
  try {
    const { id, grantId } = req.params;
    if (!id || !grantId) return res.status(400).json({ message: "id and grantId are required" });

    const grant = await prisma.sponsoredAccessGrant.findFirst({
      where: { id: grantId, businessId: id },
      select: { id: true },
    });
    if (!grant) return res.status(404).json({ message: "Sponsored access grant not found" });

    const body = req.body as Record<string, unknown>;
    const updates: Parameters<typeof updateSponsoredAccessGrant>[1] = {};

    if (typeof body.programmeKey === "string") {
      const programmeKey = body.programmeKey.trim();
      if (!isSponsoredProgrammeKey(programmeKey)) {
        return res.status(400).json({ message: "programmeKey must be a registered sponsored programme" });
      }
      updates.programmeKey = programmeKey as SponsoredProgrammeKey;
    }

    if (body.capabilityProfileKey === null) {
      updates.capabilityProfileKey = null;
    } else if (typeof body.capabilityProfileKey === "string") {
      const profileKey = body.capabilityProfileKey.trim();
      if (!isSponsoredCapabilityProfileKey(profileKey)) {
        return res.status(400).json({ message: "capabilityProfileKey must be starter, business, or enterprise" });
      }
      updates.capabilityProfileKey = profileKey as SponsoredCapabilityProfileKey;
    }

    if (typeof body.notes === "string") {
      updates.notes = body.notes;
    }

    if (body.clearExpiresAt === true) {
      updates.clearExpiresAt = true;
    } else if (typeof body.expiresAt === "string") {
      const expiresAtRaw = body.expiresAt.trim();
      if (!expiresAtRaw) {
        updates.clearExpiresAt = true;
      } else {
        const expiresAt = new Date(expiresAtRaw);
        if (Number.isNaN(expiresAt.getTime())) {
          return res.status(400).json({ message: "expiresAt must be a valid ISO date" });
        }
        updates.expiresAt = expiresAt;
      }
    }

    const updated = await updateSponsoredAccessGrant(grantId, updates);
    return res.json({ grant: updated });
  } catch (err) {
    logServerError("platform.updateBusinessSponsoredAccess", err);
    return res.status(400).json({
      message: clientSafeMessage(err, "We couldn't update sponsored access."),
    });
  }
}
