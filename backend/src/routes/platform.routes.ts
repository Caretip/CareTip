import type { NextFunction, Request, Response } from "express";
import { mfaTotpRateLimit } from "../middleware/securityRateLimit.middleware.js";
import { Router } from "express";
import { authMiddleware, requireAdminRoleClaim, requirePlatformAdmin } from "../middleware/auth.middleware.js";
import { auditPlatformAccess, auditPlatformWriteIntent } from "../middleware/audit.middleware.js";
import * as platformAdminsController from "../controllers/platformAdmins.controller.js";
import {
  platformUploadLogo,
  platformUploadVerification,
} from "../middleware/platformUpload.middleware.js";
import * as platformController from "../controllers/platform.controller.js";
import * as supportTicketController from "../controllers/supportTicket.controller.js";
import * as platformProductFeedbackController from "../controllers/platformProductFeedback.controller.js";
import { supportTicketReplyLimiter } from "../middleware/supportTicketRateLimit.middleware.js";
import { clientSafeMessage } from "../utils/httpErrors.js";
import {
  platformScheduledPayoutOpsMutationRateLimit,
  platformDisputeMutationRateLimit,
  uploadImageRateLimit,
  uploadKycRateLimit,
} from "../middleware/securityRateLimit.middleware.js";
import * as platformScheduledPayoutOpsController from "../controllers/platformScheduledPayoutOps.controller.js";
import * as platformDisputesController from "../controllers/platformDisputes.controller.js";
import * as platformPaymentDiscrepanciesController from "../controllers/platformPaymentDiscrepancies.controller.js";

const router = Router();

router.use(authMiddleware, requireAdminRoleClaim, requirePlatformAdmin, auditPlatformAccess, auditPlatformWriteIntent);

function multerHandler(
  mw: (req: Request, res: Response, next: NextFunction) => void,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    mw(req, res, (err: unknown) => {
      if (err) {
        return res.status(400).json({
          message: clientSafeMessage(err, "We couldn't complete the upload. Please try again."),
        });
      }
      next();
    });
  };
}

router.get("/health", platformController.getHealth);
router.get("/stats", platformController.getStats);
router.get("/analytics", platformController.getAnalytics);
router.get("/transactions", platformController.listTransactions);
router.get("/refunds", platformController.listRefunds);
router.get("/refunds/export", platformController.exportRefunds);
router.get("/payment-discrepancies", platformPaymentDiscrepanciesController.listDiscrepancies);
router.get("/payment-discrepancies/summary", platformPaymentDiscrepanciesController.getDiscrepancySummary);
router.get("/payment-discrepancies/:id", platformPaymentDiscrepanciesController.getDiscrepancy);
router.post(
  "/payment-discrepancies/:id/actions",
  platformDisputeMutationRateLimit,
  platformPaymentDiscrepanciesController.postDiscrepancyAction,
);
router.get("/internal-jobs/health", platformPaymentDiscrepanciesController.getInternalJobsHealth);
// Admin lifecycle + sessions (admin security phase 2). Step-up TOTP on every action that adds,
// restores or removes access; mfaTotpRateLimit caps code guessing.
router.get("/admins", platformAdminsController.listAdmins);
router.post("/admins/invitations", mfaTotpRateLimit, platformAdminsController.createInvitationRequest);
router.post("/admins/:id/reactivation-requests", mfaTotpRateLimit, platformAdminsController.createReactivationRequest);
router.post("/admins/:id/deactivate", mfaTotpRateLimit, platformAdminsController.deactivateAdmin);
router.post("/admins/:id/sessions/revoke", mfaTotpRateLimit, platformAdminsController.revokeAdminSessions);
router.post("/admin-lifecycle-requests/:id/approve", mfaTotpRateLimit, platformAdminsController.approveLifecycleRequest);
router.post("/admin-lifecycle-requests/:id/reject", platformAdminsController.rejectLifecycleRequest);
router.get("/sessions/me", platformAdminsController.listMySessions);
router.post("/sessions/me/revoke-others", platformAdminsController.revokeMyOtherSessions);
router.post("/sessions/me/:id/revoke", platformAdminsController.revokeMySession);
router.get("/admin-mfa-resets", platformController.listAdminMfaResets);
router.post("/admin-mfa-resets/:id/approve", mfaTotpRateLimit, platformController.approveAdminMfaReset);
router.post("/admin-mfa-resets/:id/reject", platformController.rejectAdminMfaReset);
router.get(
  "/business-distribution-integrity",
  platformPaymentDiscrepanciesController.getBusinessDistributionIntegrity,
);
router.get("/disputes", platformDisputesController.listDisputes);
router.get("/disputes/summary", platformDisputesController.getDisputeSummary);
router.get("/disputes/:id", platformDisputesController.getDispute);
router.post("/disputes/:id/sync", platformDisputeMutationRateLimit, platformDisputesController.postDisputeSync);
router.patch("/disputes/:id/internal", platformDisputesController.patchDisputeInternal);
router.get("/disputes/:id/evidence/suggestion", platformDisputesController.getEvidenceSuggestion);
router.put("/disputes/:id/evidence/draft", platformDisputesController.putEvidenceDraft);
router.post("/disputes/:id/evidence/submit", platformDisputeMutationRateLimit, platformDisputesController.postEvidenceSubmit);
router.post("/disputes/:id/recovery", platformDisputeMutationRateLimit, mfaTotpRateLimit, platformDisputesController.postDisputeRecovery);
router.post("/disputes/:id/recovery/retry", platformDisputeMutationRateLimit, mfaTotpRateLimit, platformDisputesController.postDisputeRecoveryRetry);
router.post("/disputes/:id/recovery/cancel", platformDisputeMutationRateLimit, platformDisputesController.postDisputeRecoveryCancel);
router.get("/disputes/:id/recovery/context", platformDisputesController.getDisputeRecoveryContext);
router.get("/connect-payouts", platformController.listConnectPayouts);
router.get("/connect-payouts/:id", platformController.getConnectPayout);
router.post(
  "/connect-payout-reconciliation/:id/retry",
  platformController.retryConnectPayoutReconciliation,
);
router.get("/audit-logs", platformController.listAuditLogs);
router.get("/kyc/metrics", platformController.getKycQueueMetrics);
router.get("/onboarding/metrics", platformController.getOnboardingQueueMetrics);
router.get("/commercial-intelligence", platformController.getCommercialIntelligence);
router.get("/subscriptions/monitoring", platformController.getSubscriptionMonitoring);
router.get("/subscriptions/activity", platformController.listSubscriptionActivity);
router.get("/businesses", platformController.listBusinesses);
router.get("/businesses/:id", platformController.getBusiness);
router.get("/businesses/:id/payout-schedule-context", platformController.getBusinessPayoutScheduleContext);

router.get(
  "/scheduled-payout-operations/summary",
  platformScheduledPayoutOpsController.getScheduledPayoutOperationsSummary,
);
router.get(
  "/scheduled-payout-operations",
  platformScheduledPayoutOpsController.listScheduledPayoutOperations,
);
router.get(
  "/scheduled-payout-operations/:payoutType/:ledgerId",
  platformScheduledPayoutOpsController.getScheduledPayoutOperationDetail,
);
router.post(
  "/scheduled-payout-operations/:payoutType/:ledgerId/reconcile",
  platformScheduledPayoutOpsMutationRateLimit,
  platformScheduledPayoutOpsController.postScheduledPayoutReconcile,
);
router.post(
  "/scheduled-payout-operations/:payoutType/:ledgerId/run-recovery",
  platformScheduledPayoutOpsMutationRateLimit,
  platformScheduledPayoutOpsController.postScheduledPayoutRunRecovery,
);
router.post(
  "/scheduled-payout-operations/:payoutType/:ledgerId/manual-attachment",
  platformScheduledPayoutOpsMutationRateLimit,
  platformScheduledPayoutOpsController.postScheduledPayoutManualAttachment,
);
router.delete("/businesses/:id", platformController.deleteBusiness);
router.post("/businesses/:id/soft-delete", platformController.softDeleteBusiness);
router.post("/businesses/:id/ownership/transfer", async (req, res) => {
  const { transferOwnershipAsPlatform } = await import(
    "../controllers/lifecycleExport.controller.js"
  );
  return transferOwnershipAsPlatform(req, res);
});

/** Slice G — category-specific legal holds (platform-admin only; fail-closed audit). */
router.get("/legal-hold/subjects", async (req, res) => {
  const { searchPlatformLegalHoldSubjects } = await import("../controllers/legalHold.controller.js");
  return searchPlatformLegalHoldSubjects(req, res);
});
router.get("/users/:userId/legal-hold", async (req, res) => {
  const { getPlatformUserLegalHold } = await import("../controllers/legalHold.controller.js");
  return getPlatformUserLegalHold(req, res);
});
router.put("/users/:userId/legal-hold", async (req, res) => {
  const { putPlatformUserLegalHold } = await import("../controllers/legalHold.controller.js");
  return putPlatformUserLegalHold(req, res);
});
router.delete("/users/:userId/legal-hold", async (req, res) => {
  const { deletePlatformUserLegalHold } = await import("../controllers/legalHold.controller.js");
  return deletePlatformUserLegalHold(req, res);
});
router.get("/businesses/:id/legal-hold", async (req, res) => {
  const { getPlatformBusinessLegalHold } = await import("../controllers/legalHold.controller.js");
  return getPlatformBusinessLegalHold(req, res);
});
router.put("/businesses/:id/legal-hold", async (req, res) => {
  const { putPlatformBusinessLegalHold } = await import("../controllers/legalHold.controller.js");
  return putPlatformBusinessLegalHold(req, res);
});
router.delete("/businesses/:id/legal-hold", async (req, res) => {
  const { deletePlatformBusinessLegalHold } = await import("../controllers/legalHold.controller.js");
  return deletePlatformBusinessLegalHold(req, res);
});

router.patch("/businesses/:id/operational-status", platformController.updateBusinessOperationalStatus);
router.post("/businesses/:id/stripe-connect-reminder", platformController.postBusinessStripeConnectReminder);
router.patch("/businesses/:id/verify", platformController.verifyBusinessKyc);
router.patch("/businesses/:id/verify-kyc", platformController.verifyBusinessKyc);
router.patch("/businesses/:id/verify-onboarding", platformController.verifyBusinessOnboarding);
router.patch("/businesses/:id/kyc-review-notes", platformController.patchBusinessKycReviewNotes);
router.patch("/businesses/:id/subscription-tier", platformController.updateBusinessSubscriptionTier);
router.get("/sponsored-access/programmes", platformController.listSponsoredProgrammes);
router.get("/businesses/:id/sponsored-access", platformController.listBusinessSponsoredAccess);
router.post("/businesses/:id/sponsored-access", platformController.createBusinessSponsoredAccess);
router.post(
  "/businesses/:id/sponsored-access/:grantId/activate",
  platformController.activateBusinessSponsoredAccess,
);
router.post(
  "/businesses/:id/sponsored-access/:grantId/revoke",
  platformController.revokeBusinessSponsoredAccess,
);
router.patch(
  "/businesses/:id/sponsored-access/:grantId",
  platformController.updateBusinessSponsoredAccess,
);
router.patch("/businesses/:id", platformController.updateBusiness);
router.post(
  "/businesses/:id/logo",
  uploadImageRateLimit,
  multerHandler(platformUploadLogo),
  platformController.uploadBusinessLogo,
);
router.post(
  "/businesses/:id/verification-document",
  uploadKycRateLimit,
  multerHandler(platformUploadVerification),
  platformController.uploadVerificationDocument,
);
router.post("/impersonate", platformController.impersonate);
router.post("/users/:userId/mfa-reset", mfaTotpRateLimit, platformController.resetUserMfa);
router.get("/account-recovery", platformController.listAccountRecoveryRequests);
router.post("/account-recovery/:id/verify-identity", mfaTotpRateLimit, platformController.verifyAccountRecoveryIdentity);
router.post("/account-recovery/:id/approve", mfaTotpRateLimit, platformController.approveAccountRecovery);
router.post("/account-recovery/:id/reject", mfaTotpRateLimit, platformController.rejectAccountRecovery);
router.get("/physical-qr/orders", async (req, res) => {
  const { adminListPhysicalQrOrders } = await import("../controllers/platformPhysicalQr.controller.js");
  return adminListPhysicalQrOrders(req, res);
});
router.post("/physical-qr/orders/print-bulk", async (req, res) => {
  const { adminPrintPhysicalQrOrdersBulk } = await import("../controllers/platformPhysicalQr.controller.js");
  return adminPrintPhysicalQrOrdersBulk(req, res);
});
router.get("/physical-qr/orders/:orderId", async (req, res) => {
  const { adminGetPhysicalQrOrder } = await import("../controllers/platformPhysicalQr.controller.js");
  return adminGetPhysicalQrOrder(req, res);
});
router.get("/physical-qr/orders/:orderId/print", async (req, res) => {
  const { adminPrintPhysicalQrOrder } = await import("../controllers/platformPhysicalQr.controller.js");
  return adminPrintPhysicalQrOrder(req, res);
});
router.post("/physical-qr/orders/:orderId/release-hold", async (req, res) => {
  const { adminReleasePhysicalQrHold } = await import("../controllers/platformPhysicalQr.controller.js");
  return adminReleasePhysicalQrHold(req, res);
});
router.post("/physical-qr/orders/:orderId/processing", async (req, res) => {
  const { adminMarkPhysicalQrProcessing } = await import("../controllers/platformPhysicalQr.controller.js");
  return adminMarkPhysicalQrProcessing(req, res);
});
router.post("/physical-qr/orders/:orderId/printing", async (req, res) => {
  const { adminMarkPhysicalQrPrinting } = await import("../controllers/platformPhysicalQr.controller.js");
  return adminMarkPhysicalQrPrinting(req, res);
});
router.post("/physical-qr/orders/:orderId/ship", async (req, res) => {
  const { adminShipPhysicalQrOrder } = await import("../controllers/platformPhysicalQr.controller.js");
  return adminShipPhysicalQrOrder(req, res);
});
router.post("/physical-qr/orders/:orderId/deliver", async (req, res) => {
  const { adminDeliverPhysicalQrOrder } = await import("../controllers/platformPhysicalQr.controller.js");
  return adminDeliverPhysicalQrOrder(req, res);
});
router.get("/physical-qr/orders/:orderId/notes", async (req, res) => {
  const { adminListPhysicalQrNotes } = await import("../controllers/platformPhysicalQr.controller.js");
  return adminListPhysicalQrNotes(req, res);
});
router.post("/physical-qr/orders/:orderId/notes", async (req, res) => {
  const { adminPostPhysicalQrNote } = await import("../controllers/platformPhysicalQr.controller.js");
  return adminPostPhysicalQrNote(req, res);
});
router.get("/announcements", platformController.listAnnouncements);
router.post("/announcements", platformController.sendAnnouncement);

router.get("/support/tickets", supportTicketController.listPlatformTickets);
router.get("/support/tickets/:ticketId", supportTicketController.getPlatformTicket);
router.post(
  "/support/tickets/:ticketId/messages",
  supportTicketReplyLimiter,
  supportTicketController.replyPlatformTicket,
);
router.patch(
  "/support/tickets/:ticketId/status",
  supportTicketController.patchPlatformTicketStatus,
);

router.get("/product-reviews/summary", platformProductFeedbackController.getPlatformProductReviewSummary);
router.get("/product-reviews", platformProductFeedbackController.listPlatformProductReviews);
router.get("/product-reviews/:id", platformProductFeedbackController.getPlatformProductReviewById);
router.patch("/product-reviews/:id", platformProductFeedbackController.patchPlatformProductReviewStatus);

export default router;
