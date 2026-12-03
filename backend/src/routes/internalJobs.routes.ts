import { Router } from "express";
import { safeSecretEqual } from "../lib/safeCompare.js";
import { writeAuditLog } from "../services/audit.service.js";
import { runTrialReminderEmails } from "../services/trialReminderEmail.service.js";
import { purgeStaleMobileWebHandoffTokens } from "../services/mobileWebHandoff.service.js";

const router = Router();

/** Every job run leaves a record of what ran, when, and whether it worked. */
router.use((req, res, next) => {
  // Only real (authorised) runs are recorded. Unauthenticated calls get their 401 from the route,
  // without a database write each: otherwise anyone could turn requests into audit-table inserts.
  if (!authorizeCronRequest(req)) {
    next();
    return;
  }
  const startedAt = Date.now();
  res.once("finish", () => {
    void writeAuditLog({
      userId: null,
      action: "internal_job.run",
      metadata: JSON.stringify({ path: req.path, status: res.statusCode, durationMs: Date.now() - startedAt }),
    });
    if (res.statusCode >= 500) console.error("[internal-job] failed", { path: req.path, status: res.statusCode });
  });
  next();
});

function authorizeCronRequest(req: import("express").Request): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return false;
  return safeSecretEqual(req.get("x-cron-secret"), secret);
}

/** POST /api/internal/jobs/trial-reminders — idempotent trial ending reminders (7 / 3 / 1 days). */
router.post("/trial-reminders", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  const result = await runTrialReminderEmails();
  return res.json({ ok: true, ...result });
});

/** POST /api/internal/jobs/purge-mobile-web-handoff — delete expired / consumed handoff rows. */
router.post("/purge-mobile-web-handoff", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  const result = await purgeStaleMobileWebHandoffTokens();
  return res.json({ ok: true, ...result });
});

/** POST /api/internal/jobs/dsar-export-tick — process pending DSAR jobs + expire artifacts (Slice E). */
router.post("/dsar-export-tick", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  const { tickDsarExportJobs } = await import("../services/dsarExport.service.js");
  const result = await tickDsarExportJobs();
  return res.json({ ok: true, ...result });
});

/**
 * POST /api/internal/jobs/anonymization-tick — Slice F-A anonymize_user / anonymize_employee.
 * Fail-closed: no-ops unless DATA_LIFECYCLE_V1 and DATA_LIFECYCLE_ANONYMIZATION_EXECUTE are enabled.
 * Does not run KYC/payment/T_* destruction.
 */
router.post("/anonymization-tick", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  const { tickAnonymizationJobs } = await import("../services/anonymization.service.js");
  const result = await tickAnonymizationJobs();
  return res.json({ ok: true, ...result });
});

/**
 * POST /api/internal/jobs/kyc-secure-destroy-tick — Slice F-B kyc_secure_destroy.
 * Fail-closed: no-ops unless DATA_LIFECYCLE_V1 and DATA_LIFECYCLE_KYC_DESTROY_EXECUTE are enabled.
 * RETENTION_T_KYC_DAYS must remain UNSET (approved 10-year calendar-year policy).
 * Does not invent T_KYC. Does not run payment retention. Does not enqueue — see kyc-secure-destroy-sweep.
 */
router.post("/kyc-secure-destroy-tick", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  const { tickKycSecureDestroyJobs } = await import("../services/kycSecureDestroy.service.js");
  const result = await tickKycSecureDestroyJobs();
  return res.json({ ok: true, ...result });
});

/**
 * POST /api/internal/jobs/category-retention-tick — Slice F-C analytics/audit/support/notify/guest/billing/staff_pii.
 * Fail-closed per category: UNSET T_* and/or execute flag OFF → no destructive work for that category.
 * Polls queued DataLifecycleJob rows only. Platform discovery is category-retention-sweep.
 */
router.post("/category-retention-tick", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  const { tickCategoryRetentionJobs } = await import("../services/categoryRetention.service.js");
  const result = await tickCategoryRetentionJobs();
  return res.json({ ok: true, ...result });
});

/**
 * POST /api/internal/jobs/category-retention-sweep — discover eligible F-C work and enqueue jobs.
 * Does not run category workers. DRY_RUN (V1+DATA_LIFECYCLE_DRY_RUN) never creates jobs.
 * Enqueue mode (V1, DRY_RUN off) writes DataLifecycleJob rows only; mutation still requires tick+EXECUTE.
 */
router.post("/category-retention-sweep", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  const { sweepCategoryRetention } = await import("../services/categoryRetentionSweep.service.js");
  const result = await sweepCategoryRetention();
  return res.json({
    ok: true,
    mode: result.mode,
    gated: result.gated,
    dryRun: result.dryRun,
    kinds: result.kinds,
  });
});

/**
 * POST /api/internal/jobs/kyc-secure-destroy-sweep — enqueue eligible kyc_secure_destroy jobs.
 * Never calls secureDestroyBusinessKyc. DRY_RUN never creates jobs. Tick+EXECUTE still required to destroy.
 */
router.post("/kyc-secure-destroy-sweep", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  const { sweepKycSecureDestroy } = await import("../services/kycDestroySweep.service.js");
  const result = await sweepKycSecureDestroy();
  return res.json({
    ok: true,
    mode: result.mode,
    gated: result.gated,
    dryRun: result.dryRun,
    wouldEnqueue: result.wouldEnqueue,
    enqueued: result.enqueued,
    exists: result.exists,
    skipped: result.skipped,
    businessIds: result.rows.map((r) => r.businessId),
  });
});

/**
 * POST /api/internal/jobs/business-tombstone-sweep — enqueue eligible business_tombstone jobs.
 * Never strips assets. DRY_RUN never creates jobs.
 */
router.post("/business-tombstone-sweep", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  const { sweepBusinessTombstone } = await import("../services/businessTombstoneSweep.service.js");
  const result = await sweepBusinessTombstone();
  return res.json({
    ok: true,
    mode: result.mode,
    gated: result.gated,
    dryRun: result.dryRun,
    wouldEnqueue: result.wouldEnqueue,
    enqueued: result.enqueued,
    exists: result.exists,
    skipped: result.skipped,
    businessIds: result.rows.map((r) => r.businessId),
  });
});

/**
 * POST /api/internal/jobs/business-tombstone-tick — process queued business_tombstone jobs.
 * No-op unless V1 + DATA_LIFECYCLE_TOMBSTONE_EXECUTE. DRY_RUN does not claim jobs.
 */
router.post("/business-tombstone-tick", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  const { tickBusinessTombstoneJobs } = await import("../services/businessTombstoneSweep.service.js");
  const result = await tickBusinessTombstoneJobs();
  return res.json({ ok: true, ...result });
});

/**
 * POST /api/internal/jobs/connect-payout-reconciliation-tick
 * Resume incomplete Stripe Connect payout balance-transaction sync.
 * Observation only — does not create or cancel payouts.
 */
/**
 * POST /api/internal/jobs/scheduled-bank-payout-tick
 * CareTip-initiated standard payouts for businesses on every_3_days (Stripe manual schedule).
 */
router.post("/scheduled-bank-payout-tick", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  try {
    const { tickScheduledBankPayouts } = await import(
      "../services/businessScheduledBankPayout.service.js"
    );
    const result = await tickScheduledBankPayouts();
    return res.json({ ok: true, ...result });
  } catch (err) {
    const { logServerError } = await import("../utils/httpErrors.js");
    logServerError("internalJobs.scheduled-bank-payout-tick", err);
    return res.status(500).json({
      ok: false,
      message: "Scheduled bank payout tick failed",
    });
  }
});

/**
 * POST /api/internal/jobs/scheduled-payout-incident-sync
 * Phase C — bounded incident discovery + in-app delivery retries (no Stripe payout mutations).
 * Optional cron: same auth as scheduled-bank-payout-tick; not wired in render.yaml by default.
 */
router.post("/scheduled-payout-incident-sync", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  try {
    const { runScheduledPayoutIncidentSync } = await import(
      "../services/scheduledBankPayoutIncident.service.js"
    );
    const result = await runScheduledPayoutIncidentSync(new Date(), { syncTrigger: "standalone_job" });
    return res.json({ ok: true, ...result });
  } catch (err) {
    const { logServerError } = await import("../utils/httpErrors.js");
    logServerError("internalJobs.scheduled-payout-incident-sync", err);
    return res.status(500).json({
      ok: false,
      message: "Scheduled payout incident sync failed",
    });
  }
});

router.post("/connect-payout-reconciliation-tick", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  const { tickConnectPayoutReconciliation } = await import(
    "../services/stripeConnectPayoutReconciliation.service.js"
  );
  const result = await tickConnectPayoutReconciliation();
  return res.json({ ok: true, ...result });
});

/**
 * POST /api/internal/jobs/business-distribution-integrity-scan
 * Read-only detection of business-distribution ledger gaps. No Stripe or DB mutations.
 */
router.post("/business-distribution-integrity-scan", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  const { scanBusinessDistributionLedgerWithCoverage } = await import(
    "../services/businessDistributionIntegrity.service.js"
  );
  const businessId =
    typeof req.body?.businessId === "string" && req.body.businessId.trim()
      ? req.body.businessId.trim()
      : undefined;
  const { issues, coverage } = await scanBusinessDistributionLedgerWithCoverage({ businessId });
  if (issues.length > 0 || !coverage.complete) {
    console.warn("[businessDistributionIntegrity.scan]", {
      businessId: businessId ?? "all",
      issueCount: issues.length,
      codes: [...new Set(issues.map((row) => row.code))],
      complete: coverage.complete,
    });
    // Full (all-business) scans alert once per day; a single-business manual check never does.
    if (!businessId) {
      try {
        const { alertOnBusinessDistributionIntegrity } = await import(
          "../services/businessDistributionIntegrityReport.service.js"
        );
        await alertOnBusinessDistributionIntegrity(issues, coverage);
      } catch (err) {
        console.error("[businessDistributionIntegrity.scan] alert failed", err instanceof Error ? err.message : "unknown");
      }
    }
  }
  return res.json({ ok: true, issueCount: issues.length, issues, coverage });
});

/**
 * POST /api/internal/jobs/employee-stripe-inactivity-tick
 * Daily review of 45-day tip inactivity. Does not disconnect Stripe accounts.
 */
router.post("/employee-stripe-inactivity-tick", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  const { tickEmployeeStripeInactivity } = await import(
    "../services/employeeStripeInactivity.service.js"
  );
  const result = await tickEmployeeStripeInactivity();
  return res.json({ ok: true, ...result });
});

/**
 * POST /api/internal/jobs/employee-tip-release-reconciliation-tick
 * Stripe transfer list + reconcile for uncertain platform-hold payables (no transfers.create).
 * Cadence: Render cron caretip-employee-tip-release-reconciliation (see render.yaml).
 * Env: EMPLOYEE_TIP_RELEASE_RECONCILE_BATCH_SIZE (default 25),
 *      EMPLOYEE_TIP_RELEASE_RECONCILE_STALE_MINUTES (default 60).
 */
router.post("/employee-tip-release-reconciliation-tick", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  try {
    const { tickEmployeeTipReleaseReconciliation } = await import(
      "../services/employeeTipReleaseReconciliation.service.js"
    );
    const result = await tickEmployeeTipReleaseReconciliation();
    return res.json({ ok: true, ...result });
  } catch (err) {
    const { logServerError } = await import("../utils/httpErrors.js");
    logServerError("internalJobs.employee-tip-release-reconciliation-tick", err);
    return res.status(500).json({
      ok: false,
      message: "Employee tip release reconciliation tick failed",
    });
  }
});

/**
 * POST /api/internal/jobs/payment-refund-operations-tick
 * Retries due CareTip-initiated refunds (bounded, idempotent) and replays billing events that were
 * deferred while SUBSCRIPTION_BILLING_ENABLED was off. Intended schedule: every 5 minutes.
 */
router.post("/payment-refund-operations-tick", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  try {
    const { retryDueRefundOperations } = await import("../services/payments/refundOperations.service.js");
    const { replayDeferredBillingEvents } = await import("../services/stripeBillingWebhook.service.js");
    const refunds = await retryDueRefundOperations();
    const deferredBilling = await replayDeferredBillingEvents();
    return res.json({ ok: true, refunds, deferredBilling });
  } catch (err) {
    const { logServerError } = await import("../utils/httpErrors.js");
    logServerError("internalJobs.payment-refund-operations-tick", err);
    return res.status(500).json({ ok: false, message: "Payment refund operations tick failed" });
  }
});

/**
 * POST /api/internal/jobs/dispute-reconciliation-tick
 * Re-reads Stripe disputes (missed webhooks, stale open disputes), sends evidence-deadline reminders and
 * resolves open recovery attempts. Bounded; moves no money; never submits evidence. Intended: hourly.
 */
router.post("/dispute-reconciliation-tick", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  try {
    const { tickStripeDisputeReconciliation } = await import("../services/disputes/stripeDisputeReconciliation.service.js");
    const result = await tickStripeDisputeReconciliation();
    return res.json({ ok: true, ...result });
  } catch (err) {
    const { logServerError } = await import("../utils/httpErrors.js");
    logServerError("internalJobs.dispute-reconciliation-tick", err);
    return res.status(500).json({ ok: false, message: "Dispute reconciliation failed" });
  }
});

/**
 * POST /api/internal/jobs/payment-reconciliation
 * Stripe ↔ CareTip reconciliation for guest tips and QR print orders (detection; verified repair only
 * when PAYMENT_RECONCILIATION_REPAIR=true). Intended schedule: hourly.
 */
router.post("/payment-reconciliation", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  try {
    const { runPaymentReconciliation } = await import("../services/payments/paymentReconciliation.service.js");
    const result = await runPaymentReconciliation();
    return res.json({ ok: true, ...result });
  } catch (err) {
    const { logServerError } = await import("../utils/httpErrors.js");
    logServerError("internalJobs.payment-reconciliation", err);
    return res.status(500).json({ ok: false, message: "Payment reconciliation failed" });
  }
});

/**
 * POST /api/internal/jobs/subscription-billing-reconciliation
 * SUB-008 — Stripe ↔ mirror drift detection + bounded safe repair (no Stripe mutations).
 */
router.post("/subscription-billing-reconciliation", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  try {
    const { runSubscriptionBillingReconciliation } = await import(
      "../services/subscriptionBillingReconciliation.service.js"
    );
    const result = await runSubscriptionBillingReconciliation();
    return res.json({ ok: true, ...result });
  } catch (err) {
    const { logServerError } = await import("../utils/httpErrors.js");
    logServerError("internalJobs.subscription-billing-reconciliation", err);
    return res.status(500).json({ ok: false, message: "Subscription billing reconciliation failed" });
  }
});

/**
 * POST /api/internal/jobs/subscription-billing-notification-retry
 * SUB-004 — retry pending/failed payment-failure emails (mocked in tests).
 */
router.post("/subscription-billing-notification-retry", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  const { retrySubscriptionBillingNotifications } = await import(
    "../services/subscriptionPaymentFailedNotification.service.js"
  );
  const result = await retrySubscriptionBillingNotifications();
  return res.json({ ok: true, ...result });
});

/**
 * POST /api/internal/jobs/notification-delivery-tick
 * Drains the notification email outbox and repairs missed payout notifications. Backup for the
 * in-process worker; safe to overlap with it (rows are claimed with SKIP LOCKED). The response
 * carries counts only, never addresses or message content.
 */
router.post("/notification-delivery-tick", async (req, res) => {
  if (!authorizeCronRequest(req)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  const queue = await import("../services/notifications/notificationEmailQueue.service.js");
  const { sweepRecentPayoutNotifications } = await import("../services/notifications/payoutNotifications.service.js");
  const { repairMissingNotificationEmails } = await import("../services/notifications/notificationEmailRepair.service.js");
  const delivery = await queue.runNotificationEmailDeliveryTick({ limit: 50 });
  const repaired = await repairMissingNotificationEmails({ limit: 100 });
  const payouts = await sweepRecentPayoutNotifications({ limit: 100 });
  const health = await queue.getNotificationEmailQueueHealth();
  return res.json({ ok: true, delivery, repaired, payouts, health });
});

export default router;
