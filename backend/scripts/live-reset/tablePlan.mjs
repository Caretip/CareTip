/**
 * Classification of every table for the Live reset.
 *
 * class:  PRESERVE  rows stay
 *         ARCHIVE   rows are exported to the archive folder, then removed from the database
 *         DELETE    no retention value; removed (still exported once, for traceability)
 *         REVIEW    a decision in the approvals file decides
 * rule:   all            every row
 *         decision:<key> rows matching `where` (or all) when decisions[key] === "archive_delete"
 *         accounts       only rows that belong to businesses/users you classify "delete"
 *         none           never deleted
 *
 * A table missing from this list stops every mode: a new migration must be classified first.
 */
export const PLAN_VERSION = 3;

/** Owner decision 2026-11-25: no row of these tables may be deleted, updated or recreated. Enforced in plan.mjs and reset.mjs. */
export const UNTOUCHED = ["legal_documents"];

const t = (cls, rule, reason, extra = {}) => ({ cls, rule, reason, ...extra });
const FIN = "Test-mode financial record; must not enter Live processing";
const OPS = "Worker state for test-mode Stripe objects";
const ACC = "Account data; removed only for businesses/users classified delete";
const TOKEN = "Login state; removed only together with its user";

export const TABLES = {
  _prisma_migrations: t("PRESERVE", "none", "Migration history; never touched"),

  // Essential system data
  legal_documents: t("PRESERVE", "none", "Published legal texts; acceptance records refer to their versions"),
  physical_qr_products: t("PRESERVE", "none", "Catalogue rows; the price still needs approval"),
  consumed_mfa_challenges: t("PRESERVE", "none", "Replay protection; expires by itself"),
  facebook_oauth_states: t("PRESERVE", "none", "Short-lived login state"),
  facebook_oauth_completions: t("PRESERVE", "none", "Short-lived login state"),
  tip_receipt_sequences: t("PRESERVE", "none", "Keeps already issued receipt numbers from being reused"),
  audit_logs: t("REVIEW", "decision:auditLogs", "Admin actions and legal acceptances; not a payout input"),
  data_lifecycle_jobs: t("REVIEW", "decision:lifecycleJobs", "GDPR jobs; open jobs are reported"),
  announcements: t("PRESERVE", "none", "Platform announcements"),

  // Accounts
  User: t("REVIEW", "accounts", ACC),
  oauth_accounts: t("REVIEW", "accounts", ACC),
  user_settings: t("REVIEW", "accounts", ACC),
  push_device_tokens: t("REVIEW", "accounts", ACC),
  refresh_tokens: t("DELETE", "all", "Session or one-time link; everyone signs in again"),
  password_reset_tokens: t("DELETE", "all", "Session or one-time link; everyone signs in again"),
  email_verification_tokens: t("DELETE", "all", "Session or one-time link; everyone signs in again"),
  mobile_web_handoff_tokens: t("DELETE", "all", "Session or one-time link; everyone signs in again"),
  employee_activation_tokens: t("REVIEW", "accounts", TOKEN),
  account_recovery_requests: t("REVIEW", "accounts", "Security evidence; blocks deletion of its user"),
  businesses: t("REVIEW", "accounts", `${ACC}. Kept businesses lose all Stripe references`),
  employees: t("REVIEW", "accounts", ACC),
  employee_invites: t("REVIEW", "accounts", ACC),
  employee_invite_redemptions: t("REVIEW", "accounts", ACC),
  locations: t("REVIEW", "accounts", ACC),
  venue_tables: t("REVIEW", "accounts", ACC),
  _EmployeeTableAssignments: t("REVIEW", "accounts", ACC),
  employee_goals: t("REVIEW", "accounts", "Goal definitions; progress is computed from tips"),
  support_tickets: t("REVIEW", "accounts", ACC),
  support_ticket_messages: t("REVIEW", "accounts", ACC),
  platform_product_feedback: t("REVIEW", "accounts", ACC),
  feature_utilization_daily: t("REVIEW", "accounts", "Usage counters, not money"),
  setup_notification_states: t("DELETE", "accounts", "Stripe setup prompts must reappear; other prompts stay", {
    where: `"notification_key" LIKE 'setup:stripe_connect%'`,
  }),
  sponsored_access_grants: t("REVIEW", "accounts", "Gives paid features without Stripe; each open grant needs keep/revoke"),

  // Tips and payables
  employee_tip_distribution_allocations: t("ARCHIVE", "all", FIN),
  employee_tip_distribution_items: t("ARCHIVE", "all", FIN),
  employee_tip_distribution_batches: t("ARCHIVE", "all", FIN),
  employee_tip_payables: t("ARCHIVE", "all", `${FIN}; held rows could trigger a real transfer`),
  tip_refunds: t("ARCHIVE", "all", FIN),
  tip_feedback: t("ARCHIVE", "all", "Guest feedback cannot exist without its test tip"),
  tips: t("ARCHIVE", "all", FIN),

  // Stripe accounts and payouts
  employee_stripe_scheduled_payout_requests: t("ARCHIVE", "all", FIN),
  employee_instant_payout_requests: t("ARCHIVE", "all", FIN),
  employee_stripe_payouts: t("ARCHIVE", "all", FIN),
  employee_stripe_accounts: t("ARCHIVE", "all", "Test connected accounts; employees onboard again in Live"),
  stripe_connect_payout_balance_lines: t("ARCHIVE", "all", FIN),
  stripe_connect_payouts: t("ARCHIVE", "all", FIN),
  stripe_connect_instant_payout_requests: t("ARCHIVE", "all", FIN),
  stripe_connect_scheduled_payout_requests: t("ARCHIVE", "all", FIN),
  stripe_payout_returns: t("ARCHIVE", "all", FIN),
  scheduled_payout_ops_incident_deliveries: t("DELETE", "all", OPS),
  scheduled_payout_ops_incidents: t("ARCHIVE", "all", OPS),
  scheduled_payout_tick_fairness_cursors: t("DELETE", "all", OPS),

  // Refunds, reconciliation, webhooks
  stripe_refund_operations: t("ARCHIVE", "all", FIN),
  payment_discrepancies: t("ARCHIVE", "all", FIN),
  payment_operation_leases: t("DELETE", "all", OPS),
  stripe_customer_creations: t("ARCHIVE", "all", "Binds businesses to test customers"),
  stripe_webhook_events: t("ARCHIVE", "all", "Test event ids; Live ids never overlap"),

  // Subscriptions
  subscription_events: t("ARCHIVE", "all", "Test billing events, including deferred events a job would replay"),
  subscription_billing_notifications: t("ARCHIVE", "all", "Pending rows would email managers about test invoices"),
  subscription_billing_drift_findings: t("ARCHIVE", "all", OPS),
  subscription_billing_reconciliation_runs: t("ARCHIVE", "all", OPS),
  subscription_billing_reconciliation_cursors: t("DELETE", "all", OPS),
  subscriptions: t("REVIEW", "accounts", "Kept businesses are reset to internal Basic, except plans you list"),

  // Print orders
  physical_qr_payment_adjustments: t("REVIEW", "decision:printOrders", FIN),
  physical_qr_hold_resolutions: t("REVIEW", "decision:printOrders", "Admin decisions on test orders"),
  physical_qr_order_internal_notes: t("REVIEW", "decision:printOrders", FIN),
  physical_qr_order_messages: t("REVIEW", "decision:printOrders", FIN),
  physical_qr_order_items: t("REVIEW", "decision:printOrders", FIN),
  physical_qr_orders: t("REVIEW", "decision:printOrders", FIN),

  // Analytics and messages
  qr_guest_visits: t("REVIEW", "decision:qrAnalytics", "Guest analytics mixed with test traffic"),
  qr_funnel_events: t("REVIEW", "decision:qrAnalytics", "Guest analytics; names test tips by id"),
  qr_scan_events: t("REVIEW", "decision:qrAnalytics", "Guest analytics mixed with test traffic"),
  business_activity_events: t("REVIEW", "decision:activityEvents", "Activity feed; only tip and payment entries", {
    where: `"source" IN ('TIPS','PAYMENTS')`,
  }),
  notifications: t("REVIEW", "decision:financialNotifications", "Inbox; only tip and payout messages", {
    where: `"type" IN ('tip_received','payout_paid','qr_payment_success')`,
  }),
  notification_email_deliveries: t("ARCHIVE", "all", "Email outbox: unsent rows would be emailed after restart"),
};

/** Decisions that must be answered before EXECUTE, with the allowed values. */
export const DECISIONS = {
  allFinancialRecordsAreTest: [true],
  tipsWithoutPaymentIntent: ["archive_delete"],
  printOrders: ["archive_delete"],
  qrAnalytics: ["archive_delete", "preserve"],
  activityEvents: ["archive_delete", "preserve"],
  financialNotifications: ["archive_delete", "archive_delete_all", "preserve"],
  subscriptionTrialHistory: ["clear", "keep"],
  employeeInactivityBaseline: ["reset_now"],
  auditLogs: ["archive_delete", "preserve"],
  lifecycleJobs: ["archive_delete", "preserve"],
};

/** Never written to archive files; these values exist only in the backup. */
export const REDACT = /^(password_hash|two_factor_secret|two_factor_temp_secret|token|token_hash|html|text|processing_claim_token|claim_token)$/;

/** Tables where Stripe-looking ids are expected history after the reset. */
export const HISTORY_TABLES = new Set(["audit_logs", "support_tickets", "support_ticket_messages", "data_lifecycle_jobs"]);
