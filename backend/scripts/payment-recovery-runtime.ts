/**
 * Audit P2 — reconciliation recovery: administrator-controlled actions, aged discrepancies, job health.
 *
 *   CARETIP_ISOLATED_POSTGRES_URL=postgresql://…@127.0.0.1:…/db node scripts/safe-test.mjs test:payment-recovery
 *
 * Disposable loopback Postgres only. Every Stripe call is stubbed (no network).
 */
import { deleteAuditLogsForTest } from "./lib/testAuditCleanup.js";
import assert from "node:assert/strict";
import type Stripe from "stripe";
import { PaymentDiscrepancyStatus } from "@prisma/client";
import { prisma } from "../src/prisma.js";
import {
  __setPaymentIntentsRetrieveFnForTests,
  __setRefundsCreateFnForTests,
  __setRefundsListFnForTests,
  __setRefundsRetrieveFnForTests,
} from "../src/services/stripe.service.js";
import {
  __setReconciliationSessionRetrieveFnForTests,
  __setReconciliationSessionsListFnForTests,
  runPaymentReconciliation,
} from "../src/services/payments/paymentReconciliation.service.js";
import {
  availableRecoveryActions,
  executeRecoveryAction,
  PaymentRecoveryError,
  recoveryPolicyFor,
} from "../src/services/payments/paymentRecovery.service.js";
import { recordPaymentDiscrepancy } from "../src/services/payments/paymentDiscrepancy.service.js";
import { upsertStripeRefundEvent } from "../src/services/finance/tipRefunds.service.js";
import { alertOnUnhealthyFinancialJobs, getInternalJobHealth } from "../src/services/internalJobHealth.service.js";

let passed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${err instanceof Error ? (err.stack ?? err.message).split("\n").slice(0, 4).join(" | ") : String(err)}`);
  }
}
async function rejectsWith(code: string, fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof PaymentRecoveryError, `expected PaymentRecoveryError, got ${String(err)}`);
    assert.equal(err.code, code);
    return;
  }
  assert.fail(`expected rejection ${code}`);
}

const sfx = Date.now().toString(36);
const admin = await prisma.user.create({ data: { email: `rec-admin-${sfx}@example.com`, passwordHash: "x", role: "SUPER_ADMIN", isPlatformAdmin: true, emailVerified: true } });
const manager = await prisma.user.create({ data: { email: `rec-mgr-${sfx}@example.com`, passwordHash: "x", role: "MANAGER", emailVerified: true } });
const business = await prisma.business.create({ data: { name: `Rec ${sfx}`, slug: `rec-${sfx}`, userId: manager.id } });
const inactive = await prisma.employee.create({ data: { name: "Gone", jobTitle: "Server", businessId: business.id, isActive: false } });
const active = await prisma.employee.create({ data: { name: "Here", jobTitle: "Server", businessId: business.id } });

// ── Stripe stubs ──
const sessions = new Map<string, Stripe.Checkout.Session>();
__setReconciliationSessionsListFnForTests(async () => ({ sessions: [], truncated: false }));
__setReconciliationSessionRetrieveFnForTests(async (id) => {
  const s = sessions.get(id);
  if (!s) throw Object.assign(new Error("No such checkout session"), { type: "StripeInvalidRequestError", statusCode: 404 });
  return s;
});
const pis = new Map<string, Partial<Stripe.PaymentIntent>>();
__setPaymentIntentsRetrieveFnForTests(async (id) => {
  const p = pis.get(id);
  if (!p) throw Object.assign(new Error("No such payment_intent"), { code: "resource_missing" });
  return { id, object: "payment_intent", metadata: {}, latest_charge: null, ...p } as Stripe.PaymentIntent;
});
__setRefundsListFnForTests(async () => []);
let refundCreates = 0;
__setRefundsCreateFnForTests(async (params) => {
  refundCreates += 1;
  return { id: `re_rec_${params.payment_intent}`, status: "succeeded" } as Stripe.Refund;
});
const stripeRefunds = new Map<string, Stripe.Refund>();
__setRefundsRetrieveFnForTests(async (id) => {
  const r = stripeRefunds.get(id);
  if (!r) throw new Error("stubbed Stripe unavailable");
  return r;
});

const old = Math.floor(Date.now() / 1000) - 3600;
function tipSession(pi: string, amount: number, employeeId: string, refunded = 0) {
  const piObj = { id: pi, object: "payment_intent", status: "succeeded", amount, amount_received: amount, currency: "eur", latest_charge: { id: `ch_${pi}`, object: "charge", amount, amount_refunded: refunded, refunded: refunded >= amount, disputed: false } };
  return {
    id: `cs_${pi}`, object: "checkout.session", created: old, currency: "eur", amount_total: amount,
    payment_status: "paid", status: "complete", payment_intent: piObj,
    metadata: { source: "checkout_session", businessId: business.id, employeeId },
  } as unknown as Stripe.Checkout.Session;
}
const discrepancy = (kind: string, subjectKey: string) => prisma.paymentDiscrepancy.findFirstOrThrow({ where: { kind, subjectKey } });
const actions = (discrepancyId: string) => prisma.paymentDiscrepancyAction.findMany({ where: { discrepancyId }, orderBy: { createdAt: "asc" } });

await check("R0 policy: sensitive kinds have no repair; unknown kinds fall back to resolution only", async () => {
  assert.equal(recoveryPolicyFor("refund_without_transfer_reversal").repair, false, "never an automatic or one-click reversal");
  assert.equal(recoveryPolicyFor("tip_missing").repair, true);
  assert.equal(recoveryPolicyFor("duplicate_payment_unrefunded").repair, false);
  assert.deepEqual(recoveryPolicyFor("something_new"), { recheck: false, repair: false });
  assert.deepEqual(
    availableRecoveryActions({ kind: "something_new", status: "open", stripeCheckoutSessionId: null, subjectKey: "x" }),
    ["record_resolution"],
  );
  assert.deepEqual(
    availableRecoveryActions({ kind: "tip_missing", status: "resolved", stripeCheckoutSessionId: "cs_x", subjectKey: "tip:pi" }),
    ["recheck"],
    "a resolved discrepancy can only be re-checked",
  );
});

// Shared fixture: a paid tip session with no CareTip record (ineligible employee).
const piMissing = `pi_rec_missing_${sfx}`;
sessions.set(`cs_${piMissing}`, tipSession(piMissing, 1200, inactive.id));
pis.set(piMissing, { status: "succeeded", amount: 1200, amount_received: 1200, currency: "eur" });

await check("R1 recheck is read-only: detects tip_missing, creates no ledger row, records the action", async () => {
  await recordPaymentDiscrepancy({ workflow: "tip", kind: "tip_missing", subjectKey: `tip:${piMissing}`, stripeCheckoutSessionId: `cs_${piMissing}`, stripePaymentIntentId: piMissing, businessId: business.id, alert: false });
  const d = await discrepancy("tip_missing", `tip:${piMissing}`);
  const r = await executeRecoveryAction({ discrepancyId: d.id, action: "recheck", actorUserId: admin.id });
  assert.equal(r.outcome, "no_change");
  assert.equal(r.discrepancyStatus, "open");
  assert.equal(await prisma.transaction.count({ where: { stripePaymentIntentId: piMissing } }), 0);
  const a = await actions(d.id);
  assert.equal(a.at(-1)?.action, "recheck");
  assert.equal(a.at(-1)?.outcome, "no_change");
  assert.equal(a.at(-1)?.actorUserId, admin.id);
  assert.ok(a.at(-1)?.completedAt);
});

await check("R2 repair needs explicit confirmation and a written reason; rejections are recorded", async () => {
  const d = await discrepancy("tip_missing", `tip:${piMissing}`);
  await rejectsWith("CONFIRMATION_REQUIRED", () => executeRecoveryAction({ discrepancyId: d.id, action: "repair", actorUserId: admin.id, note: "guest paid, no tip row" }));
  await rejectsWith("REASON_REQUIRED", () => executeRecoveryAction({ discrepancyId: d.id, action: "repair", actorUserId: admin.id, confirm: true, note: "short" }));
  assert.equal(await prisma.transaction.count({ where: { stripePaymentIntentId: piMissing } }), 0, "nothing ran");
  assert.equal(refundCreates, 0);
  const rejected = (await actions(d.id)).filter((x) => x.outcome === "rejected");
  assert.equal(rejected.length, 2);
});

await check("R3 approved repair runs the verified webhook path once (ineligible → failed tip + refund) and is idempotent", async () => {
  const d = await discrepancy("tip_missing", `tip:${piMissing}`);
  const r = await executeRecoveryAction({ discrepancyId: d.id, action: "repair", actorUserId: admin.id, confirm: true, note: "Guest paid but webhook endpoint was disabled" });
  assert.equal(r.outcome, "succeeded");
  const tip = await prisma.transaction.findUniqueOrThrow({ where: { stripePaymentIntentId: piMissing } });
  assert.equal(tip.status, "failed", "eligibility re-checked: ineligible employee → no success tip");
  assert.equal(refundCreates, 1, "guest refunded through the durable refund operation");
  const after = await prisma.paymentDiscrepancy.findUniqueOrThrow({ where: { id: d.id } });
  assert.equal(after.status, PaymentDiscrepancyStatus.auto_repaired);
  // A second approval cannot double-apply: the handler is idempotent and the discrepancy is closed.
  await rejectsWith("ALREADY_RESOLVED", () => executeRecoveryAction({ discrepancyId: d.id, action: "repair", actorUserId: admin.id, confirm: true, note: "Trying the same repair a second time" }));
  assert.equal(await prisma.transaction.count({ where: { stripePaymentIntentId: piMissing } }), 1);
  assert.equal(refundCreates, 1);
  const audit = await prisma.auditLog.findFirst({ where: { action: "payment_discrepancy.repair", userId: admin.id }, orderBy: { createdAt: "desc" } });
  assert.ok(audit, "audit log written");
});

await check("R4 concurrent approvals on one discrepancy: one runs, the other is refused, one ledger effect", async () => {
  const pi = `pi_rec_race_${sfx}`;
  sessions.set(`cs_${pi}`, tipSession(pi, 900, inactive.id));
  pis.set(pi, { status: "succeeded", amount: 900, amount_received: 900, currency: "eur" });
  await recordPaymentDiscrepancy({ workflow: "tip", kind: "tip_missing", subjectKey: `tip:${pi}`, stripeCheckoutSessionId: `cs_${pi}`, stripePaymentIntentId: pi, businessId: business.id, alert: false });
  const d = await discrepancy("tip_missing", `tip:${pi}`);
  const before = refundCreates;
  const results = await Promise.allSettled([1, 2, 3].map(() =>
    executeRecoveryAction({ discrepancyId: d.id, action: "repair", actorUserId: admin.id, confirm: true, note: "parallel approval race test" }),
  ));
  const ok = results.filter((r) => r.status === "fulfilled");
  const refused = results.filter((r) => r.status === "rejected" && ["IN_PROGRESS", "ALREADY_RESOLVED"].includes((r.reason as PaymentRecoveryError).code));
  assert.ok(ok.length >= 1);
  assert.equal(ok.length + refused.length, 3, JSON.stringify(results.map((r) => r.status === "rejected" ? String(r.reason) : "ok")));
  assert.equal(await prisma.transaction.count({ where: { stripePaymentIntentId: pi } }), 1);
  assert.equal(refundCreates - before, 1, "one refund");
});

// Refund discrepancy fixture (destination charge, Dashboard refund without reversal).
async function destinationRefund(label: string) {
  const pi = `pi_rec_${label}_${sfx}`;
  const tip = await prisma.transaction.create({ data: { amount: 10, status: "success", businessId: business.id, employeeId: active.id, stripePaymentIntentId: pi } });
  await prisma.employeeTipPayable.create({
    data: {
      transactionId: tip.id, businessId: business.id, employeeId: active.id, routingMode: "direct_to_employee", chargeModel: "destination_employee",
      status: "destination_settled", grossCents: 1000, platformFeeCents: 149, payableCents: 851, transferredCents: 851,
      stripePaymentIntentId: pi, stripeDestinationAccountId: `acct_rec_${label}`, stripeTransferId: `tr_rec_${label}_${sfx}`,
    },
  });
  const refundId = `re_rec_${label}_${sfx}`;
  stripeRefunds.set(refundId, { id: refundId, amount: 1000, status: "succeeded", transfer_reversal: null } as unknown as Stripe.Refund);
  await upsertStripeRefundEvent({ stripeRefundId: refundId, stripePaymentIntentId: pi, amountCents: 1000, currency: "eur", status: "succeeded", occurredAt: new Date() });
  const d = await discrepancy("refund_without_transfer_reversal", `refund:${refundId}`);
  return { pi, refundId, d };
}

await check("R5 'corrected in Stripe' is verified, not trusted: stays open until Stripe shows the reversal", async () => {
  const { refundId, d } = await destinationRefund("fix");
  const r1 = await executeRecoveryAction({ discrepancyId: d.id, action: "record_resolution", resolution: "corrected_in_stripe", actorUserId: admin.id, note: "Reversed the transfer in the Dashboard" });
  assert.equal(r1.outcome, "no_change");
  assert.equal((await prisma.paymentDiscrepancy.findUniqueOrThrow({ where: { id: d.id } })).status, "open");
  stripeRefunds.set(refundId, { id: refundId, amount: 1000, status: "succeeded", transfer_reversal: { id: `trr_${refundId}`, amount: 1000 } } as unknown as Stripe.Refund);
  const r2 = await executeRecoveryAction({ discrepancyId: d.id, action: "record_resolution", resolution: "corrected_in_stripe", actorUserId: admin.id, note: "Reversed the transfer in the Dashboard" });
  assert.equal(r2.outcome, "succeeded");
  const after = await prisma.paymentDiscrepancy.findUniqueOrThrow({ where: { id: d.id } });
  assert.equal(after.status, "resolved");
  assert.equal(after.adminResolution, null, "resolved by Stripe evidence, not by an admin claim");
  assert.equal((await prisma.tipRefund.findUniqueOrThrow({ where: { stripeRefundId: refundId } })).transferReversalCheckStatus, "ok");
});

await check("R6 loss accepted: resolved by admin, evidence kept, never reopened by replays or reconciliation", async () => {
  const { pi, refundId, d } = await destinationRefund("loss");
  await rejectsWith("INVALID_RESOLUTION", () => executeRecoveryAction({ discrepancyId: d.id, action: "record_resolution", resolution: "whatever", actorUserId: admin.id, note: "not a valid code" }));
  await rejectsWith("REASON_REQUIRED", () => executeRecoveryAction({ discrepancyId: d.id, action: "record_resolution", resolution: "loss_accepted", actorUserId: admin.id }));
  const r = await executeRecoveryAction({ discrepancyId: d.id, action: "record_resolution", resolution: "loss_accepted", actorUserId: admin.id, note: "Goodwill refund; employee keeps the tip" });
  assert.equal(r.outcome, "succeeded");
  let row = await prisma.paymentDiscrepancy.findUniqueOrThrow({ where: { id: d.id } });
  assert.equal(row.status, "resolved");
  assert.equal(row.adminResolution, "loss_accepted");
  assert.equal(row.adminResolvedBy, admin.id);
  const evidence = await prisma.tipRefund.findUniqueOrThrow({ where: { stripeRefundId: refundId } });
  assert.equal(evidence.transferReversalCheckStatus, "admin_resolved");
  assert.equal(evidence.expectedTransferReversalCents, 1000, "original evidence preserved");
  // Webhook replay + hourly re-check + a direct sighting: none reopens it.
  await upsertStripeRefundEvent({ stripeRefundId: refundId, stripePaymentIntentId: pi, amountCents: 1000, currency: "eur", status: "succeeded", occurredAt: new Date() });
  await recordPaymentDiscrepancy({ workflow: "refund", kind: "refund_without_transfer_reversal", subjectKey: `refund:${refundId}`, alert: false });
  const { recheckPendingRefundTransferReversals } = await import("../src/services/finance/refundTransferReversal.service.js");
  await recheckPendingRefundTransferReversals({ refundIds: [refundId] });
  row = await prisma.paymentDiscrepancy.findUniqueOrThrow({ where: { id: d.id } });
  assert.equal(row.status, "resolved", "admin decision stands");
  assert.ok(row.occurrences >= 2, "sightings still counted");
  assert.equal(await prisma.paymentDiscrepancy.count({ where: { subjectKey: `refund:${refundId}`, kind: "refund_without_transfer_reversal" } }), 1);
});

await check("R7 an automatically resolved discrepancy that recurs IS reopened (only admin decisions stick)", async () => {
  const subjectKey = `tip:pi_rec_reopen_${sfx}`;
  await recordPaymentDiscrepancy({ workflow: "tip", kind: "tip_amount_mismatch", subjectKey, alert: false });
  await prisma.paymentDiscrepancy.updateMany({ where: { subjectKey }, data: { status: "resolved", resolvedAt: new Date() } });
  const reopened = await recordPaymentDiscrepancy({ workflow: "tip", kind: "tip_amount_mismatch", subjectKey, alert: false });
  assert.equal(reopened, true);
  assert.equal((await prisma.paymentDiscrepancy.findFirstOrThrow({ where: { subjectKey } })).status, "open");
});

await check("R8 aged discrepancies (older than the 72 h window) are re-verified by the hourly run and resolve when fixed", async () => {
  const pi = `pi_rec_aged_${sfx}`;
  const tip = await prisma.transaction.create({ data: { amount: 15, status: "success", businessId: business.id, employeeId: active.id, stripePaymentIntentId: pi } });
  sessions.set(`cs_${pi}`, tipSession(pi, 1500, active.id));
  await recordPaymentDiscrepancy({ workflow: "tip", kind: "tip_missing", subjectKey: `tip:${pi}`, stripeCheckoutSessionId: `cs_${pi}`, stripePaymentIntentId: pi, businessId: business.id, transactionId: tip.id, alert: false });
  await prisma.paymentDiscrepancy.updateMany({ where: { subjectKey: `tip:${pi}` }, data: { firstSeenAt: new Date(Date.now() - 10 * 86_400_000), lastSeenAt: new Date(Date.now() - 9 * 86_400_000) } });
  const summary = await runPaymentReconciliation({ repair: false });
  assert.ok((summary.agedDiscrepanciesRechecked ?? 0) >= 1, JSON.stringify(summary));
  const row = await discrepancy("tip_missing", `tip:${pi}`);
  assert.equal(row.status, "resolved", "the tip exists now, so the 10-day-old finding resolves");
});

await check("J1 job health from internal_job.run audit rows: ok / stale / failing / never_seen", async () => {
  const now = new Date("2031-01-10T12:00:00Z");
  // Test-owned synthetic window (far future): clear a previous run's rows so re-runs are deterministic.
  await deleteAuditLogsForTest(prisma, { where: { action: "internal_job.run", createdAt: { gte: new Date("2030-12-01T00:00:00Z") } } });
  await prisma.paymentOperationLease.deleteMany({ where: { key: { startsWith: "job_health_alert:", endsWith: ":2031-01-10" } } });
  const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000);
  const run = (path: string, status: number, minutesAgo: number) =>
    prisma.auditLog.create({ data: { action: "internal_job.run", metadata: JSON.stringify({ path: `/${path}`, status, durationMs: 5 }), createdAt: at(minutesAgo) } });
  await run("payment-refund-operations-tick", 200, 3); // ok (5 min interval)
  await run("payment-reconciliation", 200, 400); // stale (60 min interval → >180 min)
  await run("dispute-reconciliation-tick", 200, 90);
  await run("dispute-reconciliation-tick", 500, 30); // failing: error after the last success
  // connect-payout-reconciliation-tick: no rows → never_seen
  const health = await getInternalJobHealth(now);
  const status = (p: string) => health.jobs.find((j) => j.path === p)!.status;
  assert.equal(status("payment-refund-operations-tick"), "ok");
  assert.equal(status("payment-reconciliation"), "stale");
  assert.equal(status("dispute-reconciliation-tick"), "failing");
  assert.equal(status("connect-payout-reconciliation-tick"), "never_seen");
  assert.equal(status("trial-reminders"), "unmonitored");
  assert.equal(health.jobs.find((j) => j.path === "payment-reconciliation")!.managedBy, "dashboard");
  assert.equal(health.jobs.find((j) => j.path === "employee-tip-release-reconciliation-tick")!.managedBy, "blueprint");
  assert.equal(health.jobs.find((j) => j.path === "scheduled-bank-payout-tick")!.financial, false, "owner-controlled job never alerts");
});

await check("J2 watchdog alerts once per financial job per day, across repeated calls", async () => {
  const now = new Date("2031-01-10T12:00:00Z");
  const first = await alertOnUnhealthyFinancialJobs(now);
  assert.ok(first.includes("payment-reconciliation"));
  assert.ok(first.includes("dispute-reconciliation-tick"));
  assert.ok(first.includes("connect-payout-reconciliation-tick"));
  assert.ok(!first.includes("payment-refund-operations-tick"), "healthy job not alerted");
  assert.ok(!first.includes("scheduled-bank-payout-tick"), "owner-controlled job not alerted");
  const again = await alertOnUnhealthyFinancialJobs(now);
  assert.deepEqual(again, [], "same moment, second instance/call: nothing alerts twice");
  // An hour later the 5-minute refund job has also gone stale: it alerts for the first time, while
  // the jobs already alerted today stay quiet.
  const later = await alertOnUnhealthyFinancialJobs(new Date(now.getTime() + 60 * 60_000));
  assert.deepEqual(later, ["payment-refund-operations-tick"]);
  for (const p of first) assert.ok(!later.includes(p), `${p} alerted once per day`);
});

await check("J3 in-process jobs need no cron: judged by their own signals, never 'not running' for a missing cron", async () => {
  const now = new Date("2031-01-10T12:00:00Z");
  const workerOn = { ...process.env, NOTIFICATION_WORKER_ENABLED: "true" };
  const row = (h: Awaited<ReturnType<typeof getInternalJobHealth>>, p: string) => h.jobs.find((j) => j.path === p)!;

  // No cron audit rows for either job (J1 wrote none), yet neither is reported as missing.
  let health = await getInternalJobHealth(now, workerOn);
  const notif = row(health, "notification-delivery-tick");
  assert.equal(notif.managedBy, "in_process");
  assert.equal(notif.runs, 0, "no cron runs at all");
  assert.equal(notif.status, "ok", "worker on + nothing overdue in the queue = healthy without any cron");
  assert.equal(notif.detail?.kind, "notification_worker");

  // The incident sync follows the payout tick that drives it (here: no tick runs → never_seen).
  const incident = row(health, "scheduled-payout-incident-sync");
  assert.equal(incident.managedBy, "in_process");
  assert.deepEqual(incident.detail, { kind: "follows_job", job: "scheduled-bank-payout-tick" });
  assert.equal(incident.status, row(health, "scheduled-bank-payout-tick").status);
  await prisma.auditLog.create({
    data: { action: "internal_job.run", metadata: JSON.stringify({ path: "/scheduled-bank-payout-tick", status: 200, durationMs: 5 }), createdAt: new Date(now.getTime() - 2 * 60_000) },
  });
  health = await getInternalJobHealth(now, workerOn);
  assert.equal(row(health, "scheduled-bank-payout-tick").status, "ok");
  assert.equal(row(health, "scheduled-payout-incident-sync").status, "ok", "a healthy payout tick means the sync runs");

  // Genuine failures stay visible: worker switched off on the web service …
  health = await getInternalJobHealth(now, { ...process.env, NOTIFICATION_WORKER_ENABLED: "false" });
  assert.equal(row(health, "notification-delivery-tick").status, "failing");
  assert.equal((row(health, "notification-delivery-tick").detail as { workerEnabled: boolean }).workerEnabled, false);

  // … and an email overdue for more than 15 minutes means the queue is not draining.
  const { enqueueNotificationEmail } = await import("../src/services/notifications/notificationEmailQueue.service.js");
  const queued = await enqueueNotificationEmail({
    idempotencyKey: `job-health-j3-${sfx}`, userId: manager.id, kind: "test", to: "j3@runtime.invalid", subject: "s", html: "<p>h</p>", text: "t",
  });
  try {
    await prisma.$executeRaw`UPDATE "notification_email_deliveries" SET "next_attempt_at" = now() - interval '30 minutes' WHERE "id" = ${queued.id}`;
    health = await getInternalJobHealth(now, workerOn);
    const stale = row(health, "notification-delivery-tick");
    assert.equal(stale.status, "stale");
    const d = stale.detail as { dueBacklog: number; oldestDueAgeSeconds: number };
    assert.ok(d.dueBacklog >= 1 && d.oldestDueAgeSeconds >= 29 * 60, `backlog reported: ${JSON.stringify(d)}`);
  } finally {
    await prisma.$executeRaw`DELETE FROM "notification_email_deliveries" WHERE "id" = ${queued.id}`;
  }

  // Not financial, so the watchdog never alerts on them (unchanged behaviour).
  assert.equal(notif.financial, false);
  assert.equal(incident.financial, false);
});

await check("J4 distribution integrity report: live scan grouped per business, named, read-only", async () => {
  const { buildBusinessDistributionIntegrityReport, groupIntegrityIssues, INTEGRITY_REPORT_ISSUES_PER_BUSINESS } = await import(
    "../src/services/businessDistributionIntegrityReport.service.js"
  );
  // A successful tip for an employee with no payout record is a real finding of the scan.
  const tip = await prisma.transaction.create({ data: { amount: 7, status: "success", businessId: business.id, employeeId: active.id, stripePaymentIntentId: `pi_j4_${sfx}` } });
  const ledgerBefore = await prisma.employeeTipPayable.count();
  const report = await buildBusinessDistributionIntegrityReport();
  assert.equal(await prisma.employeeTipPayable.count(), ledgerBefore, "the report never writes ledger rows");
  const mine = report.businesses.find((b) => b.businessId === business.id);
  assert.ok(mine, "the business with a finding is listed");
  assert.equal(mine.businessName, business.name, "listed by name");
  assert.ok((mine.codes.success_transaction_missing_payable ?? 0) >= 1);
  assert.ok(mine.issues.some((i) => i.transactionId === tip.id), "the exact tip is identified");
  assert.equal(report.issueCount, report.businesses.reduce((n, b) => n + b.issueCount, 0), "totals add up");
  assert.ok(typeof report.coverage.complete === "boolean");

  // Grouping: worst business first, issue list capped while counts stay exact.
  const many = Array.from({ length: INTEGRITY_REPORT_ISSUES_PER_BUSINESS + 5 }, (_, i) => ({
    code: "aged_held_business" as const, businessId: "b1", employeeId: null, paymentIntentId: null, transactionId: `t${i}`, payableId: null, message: "m",
  }));
  const grouped = groupIntegrityIssues(
    [...many, { ...many[0], businessId: "b2", code: "employee_business_mismatch" as const }],
    { successWithoutPayableExamined: 0, successWithoutPayableTruncated: false, businessDistributionPayablesExamined: 0, businessDistributionPayablesTruncated: false, allocationAnomaliesTruncated: false, complete: true },
    new Map([["b1", "One"], ["b2", "Two"]]),
  );
  assert.deepEqual(grouped.businesses.map((b) => b.businessName), ["One", "Two"]);
  assert.equal(grouped.businesses[0].issueCount, INTEGRITY_REPORT_ISSUES_PER_BUSINESS + 5);
  assert.equal(grouped.businesses[0].issues.length, INTEGRITY_REPORT_ISSUES_PER_BUSINESS);
  assert.deepEqual(grouped.codes, { aged_held_business: INTEGRITY_REPORT_ISSUES_PER_BUSINESS + 5, employee_business_mismatch: 1 });
});

await check("J5 integrity alert: once per UTC day across calls; silent when clean; incomplete scans alert", async () => {
  const { alertOnBusinessDistributionIntegrity } = await import("../src/services/businessDistributionIntegrityReport.service.js");
  await prisma.paymentOperationLease.deleteMany({ where: { key: { startsWith: "distribution_integrity_alert:2031-" } } });
  const complete = { successWithoutPayableExamined: 1, successWithoutPayableTruncated: false, businessDistributionPayablesExamined: 1, businessDistributionPayablesTruncated: false, allocationAnomaliesTruncated: false, complete: true };
  const issue = { code: "aged_held_business" as const, businessId: business.id, employeeId: null, paymentIntentId: null, transactionId: null, payableId: null, message: "m" };
  const day1 = new Date("2031-02-01T04:45:00Z");
  assert.equal(await alertOnBusinessDistributionIntegrity([], complete, day1), false, "clean scan: no alert");
  assert.equal(await alertOnBusinessDistributionIntegrity([issue], complete, day1), true, "first finding of the day alerts");
  assert.equal(await alertOnBusinessDistributionIntegrity([issue], complete, new Date(day1.getTime() + 3_600_000)), false, "same day: no second alert");
  const day2 = new Date("2031-02-02T04:45:00Z");
  assert.equal(await alertOnBusinessDistributionIntegrity([], { ...complete, complete: false }, day2), true, "an incomplete scan alerts even with no findings");
});

__setReconciliationSessionRetrieveFnForTests(null);
__setReconciliationSessionsListFnForTests(null);
__setPaymentIntentsRetrieveFnForTests(null);
__setRefundsListFnForTests(null);
__setRefundsCreateFnForTests(null);
__setRefundsRetrieveFnForTests(null);
console.log(`payment-recovery: ${passed} passed, ${failures.length} failed`);
await prisma.$disconnect();
process.exit(failures.length ? 1 : 0);
