/**
 * Every internal job and how it is meant to run. `scripts/security-hardening-unit-runtime.ts` fails if
 * a route and this list disagree, or if render.yaml differs from BLUEPRINT_JOBS.
 *
 * A job missing from render.yaml may still run as a service created in the Render Dashboard, so its
 * absence says nothing about whether it is scheduled. `schedule` is a suggestion for those jobs.
 *
 * `gate` lists the env flags that must all be "true" before a job can change data. Without them a
 * destructive job only reports what it would do, which is why scheduling one is safe.
 * Runbook: docs/ops/scheduled-jobs.md
 */
export type InternalJobSpec = {
  path: string;
  schedule: string;
  purpose: string;
  destructive: boolean;
  gate?: string[];
  /**
   * Monitored jobs only: how often a successful run is expected. Job health flags a job as stale when
   * its last successful run is older than 3x this (services/internalJobHealth.service.ts).
   */
  expectedIntervalMinutes?: number;
  /** Money or financial-evidence job: staleness raises an operator alert. */
  financial?: boolean;
};

export const INTERNAL_JOBS: InternalJobSpec[] = [
  { path: "trial-reminders", schedule: "0 7 * * *", purpose: "Trial ending reminders", destructive: false },
  { path: "subscription-billing-reconciliation", schedule: "30 5 * * *", purpose: "Stripe and subscription mirror drift", destructive: false, expectedIntervalMinutes: 1440, financial: true },
  { path: "notification-delivery-tick", schedule: "every 60 s in the web service (in-process)", purpose: "Retry notification emails; repair missed payout notifications (backup for the in-process worker)", destructive: false, expectedIntervalMinutes: 5 },
  { path: "subscription-billing-notification-retry", schedule: "*/15 * * * *", purpose: "Retry billing emails", destructive: false, expectedIntervalMinutes: 15 },
  { path: "scheduled-bank-payout-tick", schedule: "see render.yaml", purpose: "Scheduled bank payouts", destructive: false, expectedIntervalMinutes: 5 /* shown in job health, never alerts: its run state is an owner decision */ },
  { path: "scheduled-payout-incident-sync", schedule: "after each scheduled-bank-payout-tick (in-process)", purpose: "Keep payout incident records current", destructive: false, expectedIntervalMinutes: 30 },
  { path: "connect-payout-reconciliation-tick", schedule: "20 * * * *", purpose: "Attach Stripe balance transactions to known business Connect payouts (read-only against Stripe; never creates payouts)", destructive: false, expectedIntervalMinutes: 60, financial: true },
  { path: "business-distribution-integrity-scan", schedule: "45 4 * * *", purpose: "Find tip distribution ledger drift", destructive: false, expectedIntervalMinutes: 1440, financial: true },
  { path: "employee-tip-release-reconciliation-tick", schedule: "*/10 * * * *", purpose: "Resolve uncertain tip transfers", destructive: false, expectedIntervalMinutes: 10, financial: true },
  { path: "payment-refund-operations-tick", schedule: "*/5 * * * *", purpose: "Retry CareTip-initiated refunds; replay billing events deferred while billing was off", destructive: false, expectedIntervalMinutes: 5, financial: true },
  { path: "dispute-reconciliation-tick", schedule: "40 * * * *", purpose: "Re-read Stripe disputes, deadline reminders, recovery attempts", destructive: false, expectedIntervalMinutes: 60, financial: true },
  { path: "payment-reconciliation", schedule: "20 * * * *", purpose: "Stripe and tip/QR order drift (writes payments only with PAYMENT_RECONCILIATION_REPAIR=true)", destructive: false, expectedIntervalMinutes: 60, financial: true },
  { path: "employee-stripe-inactivity-tick", schedule: "15 6 * * *", purpose: "Review inactive employee accounts", destructive: false },
  { path: "dsar-export-tick", schedule: "*/5 * * * *", purpose: "Build data export requests", destructive: false },
  { path: "purge-mobile-web-handoff", schedule: "5 * * * *", purpose: "Remove expired handoff tokens", destructive: false },
  { path: "category-retention-sweep", schedule: "see render.yaml", purpose: "Queue retention work", destructive: true, gate: ["DATA_LIFECYCLE_V1"] },
  { path: "category-retention-tick", schedule: "10,25,40,55 * * * *", purpose: "Apply retention by category", destructive: true, gate: ["DATA_LIFECYCLE_V1", "DATA_LIFECYCLE_*_EXECUTE"] },
  { path: "anonymization-tick", schedule: "35 * * * *", purpose: "Account erasure after the grace period", destructive: true, gate: ["DATA_LIFECYCLE_V1", "DATA_LIFECYCLE_ANONYMIZATION_EXECUTE"] },
  { path: "kyc-secure-destroy-sweep", schedule: "50 3 * * *", purpose: "Queue KYC documents past retention", destructive: true, gate: ["DATA_LIFECYCLE_V1"] },
  { path: "kyc-secure-destroy-tick", schedule: "15 4 * * *", purpose: "Destroy queued KYC documents", destructive: true, gate: ["DATA_LIFECYCLE_V1", "DATA_LIFECYCLE_KYC_DESTROY_EXECUTE"] },
  { path: "business-tombstone-sweep", schedule: "55 3 * * *", purpose: "Queue closed businesses", destructive: true, gate: ["DATA_LIFECYCLE_V1"] },
  { path: "business-tombstone-tick", schedule: "25 4 * * *", purpose: "Finalise closed businesses", destructive: true, gate: ["DATA_LIFECYCLE_V1", "DATA_LIFECYCLE_TOMBSTONE_EXECUTE"] },
];

/** The jobs render.yaml declares. Adding one creates a Render service, so it needs owner approval. */
export const BLUEPRINT_JOBS: readonly string[] = [
  "trial-reminders",
  "subscription-billing-reconciliation",
  "subscription-billing-notification-retry",
  "category-retention-sweep",
  "category-retention-tick",
  "employee-stripe-inactivity-tick",
  "employee-tip-release-reconciliation-tick",
  "scheduled-bank-payout-tick",
];

/**
 * Recovery jobs intended to run as services created by hand in the Render Dashboard (owner decision,
 * 2026-11-28). They are deliberately NOT declared in render.yaml: a Blueprint entry for a service that
 * already exists by hand can create a duplicate on the next sync. Whether each one actually runs is
 * read from the `internal_job.run` audit rows (see services/internalJobHealth.service.ts), never
 * inferred from this list. Runbook: docs/ops/scheduled-jobs.md ("Job inventory").
 */
export const DASHBOARD_MANAGED_JOBS: readonly string[] = [
  "payment-refund-operations-tick",
  "payment-reconciliation",
  "dispute-reconciliation-tick",
  "connect-payout-reconciliation-tick",
  "business-distribution-integrity-scan",
];

/**
 * Work the web service already runs itself, so no external cron service is required (owner decision,
 * 2026-12-03). Their routes stay as optional manual / backup triggers. Job health reports them from
 * their own signals instead of the cron audit trail, so a missing cron is never shown as "not running":
 *   notification-delivery-tick      in-process worker every 60 s (services/notifications/notificationWorker.ts);
 *                                   health = worker enabled on the web service + email queue draining.
 *   scheduled-payout-incident-sync  runs after every scheduled-bank-payout-tick
 *                                   (scheduleScheduledPayoutIncidentSyncAfterPayoutTickAttempt);
 *                                   health follows that tick; its own failures go to Sentry (logServerError).
 */
export const IN_PROCESS_JOBS: readonly string[] = [
  "notification-delivery-tick",
  "scheduled-payout-incident-sync",
];

/** The job whose runs drive scheduled-payout-incident-sync. */
export const INCIDENT_SYNC_DRIVER_JOB = "scheduled-bank-payout-tick";

/** Project rule stated in render.yaml: these destructive jobs must never be declared there. */
export const BLUEPRINT_FORBIDDEN_JOBS: readonly string[] = [
  "anonymization-tick",
  "kyc-secure-destroy-sweep",
  "kyc-secure-destroy-tick",
  "business-tombstone-sweep",
  "business-tombstone-tick",
];
