/**
 * Venue "connect Stripe" reminders (inbox + push): automatic every 3 days, admin button (24 h),
 * approval notice as first reminder, and the dashboard prompt staying up for unfinished setup.
 *
 *   CARETIP_ISOLATED_POSTGRES_URL=… node scripts/safe-test.mjs test:business-stripe-connect-reminders
 */
import "dotenv/config";
import "../src/loadEnv.js";
import assert from "node:assert/strict";
import { Role, StripeConnectStatus } from "@prisma/client";
import bcrypt from "bcrypt";
import { prisma } from "../src/prisma.js";
import {
  __setBusinessStripeReminderClockForTests,
  remindBusinessToConnectStripe,
  runBusinessStripeConnectReminderSweep,
} from "../src/services/notifications/businessStripeConnectReminder.service.js";
import { renderNotificationTemplate } from "../src/notifications/notificationI18n.js";
import { onBusinessVerificationStatusChanged } from "../src/services/push/notification.triggers.js";
import {
  actionSetupPrompt,
  dismissSetupPrompt,
  evaluateSetupPrompts,
  setupKeyForTests,
} from "../src/services/notifications/notificationIntelligence.service.js";

function pass(msg: string) {
  console.log(`  ✓ ${msg}`);
}

const DAY = 24 * 60 * 60_000;
const suffix = `bizremind_${Date.now()}`;
let passwordHash = "";
let t = Date.now();

type Connect = "none" | "started" | "ready";

async function makeBusiness(
  tag: string,
  opts: { connect: Connect; verification?: "pending" | "verified"; operational?: "active" | "suspended"; deleted?: boolean },
) {
  const manager = await prisma.user.create({
    data: { email: `${tag}-${suffix}@example.com`, passwordHash, role: Role.MANAGER, emailVerified: true },
  });
  const connectData =
    opts.connect === "ready"
      ? {
          stripeAccountId: `acct_${tag}_${suffix}`,
          stripeConnectStatus: StripeConnectStatus.ready,
          stripeChargesEnabled: true,
          stripePayoutsEnabled: true,
        }
      : opts.connect === "started"
        ? { stripeAccountId: `acct_${tag}_${suffix}`, stripeConnectStatus: StripeConnectStatus.onboarding_incomplete }
        : {};
  return prisma.business.create({
    data: {
      name: `Venue ${tag}`,
      slug: `venue-${tag}-${suffix}`,
      userId: manager.id,
      verificationStatus: opts.verification ?? "verified",
      operationalStatus: opts.operational ?? "active",
      deletedAt: opts.deleted ? new Date() : null,
      ...connectData,
    },
  });
}

const reminders = (userId: string) =>
  prisma.notification.findMany({
    where: { userId, dedupeKey: { startsWith: "business-stripe-connect-reminder:" } },
    orderBy: { createdAt: "asc" },
  });

function template(n: { metadata: unknown }) {
  const m = n.metadata as { templateId?: string; templateParams?: Record<string, unknown> };
  return { id: m.templateId, params: m.templateParams ?? {} };
}

async function testAutomaticCadence() {
  const notStarted = await makeBusiness("none", { connect: "none" });
  const started = await makeBusiness("started", { connect: "started" });
  const ready = await makeBusiness("ready", { connect: "ready" });
  const pending = await makeBusiness("pending", { connect: "none", verification: "pending" });
  const suspended = await makeBusiness("susp", { connect: "none", operational: "suspended" });
  const closed = await makeBusiness("closed", { connect: "none", deleted: true });

  // Two instances running the sweep at the same moment must not double-send.
  await Promise.all([runBusinessStripeConnectReminderSweep(), runBusinessStripeConnectReminderSweep()]);

  const a = await reminders(notStarted.userId);
  assert.equal(a.length, 1);
  assert.deepEqual(template(a[0]!), {
    id: "business_stripe_connect_reminder",
    params: { businessName: "Venue none", started: false },
  });
  assert.equal((a[0]!.metadata as { url?: string }).url, "/dashboard/stripe/connect");
  assert.deepEqual(a[0]!.channels.sort(), ["in_app", "push"]);
  pass("approved venue without Stripe: one inbox + push reminder, links to Stripe setup");

  const b = await reminders(started.userId);
  assert.equal(b.length, 1);
  assert.equal(template(b[0]!).params.started, true);
  assert.equal(b[0]!.title, "Finish your Stripe setup");
  pass("started but unfinished onboarding is reminded too (\"Finish your Stripe setup\")");

  for (const biz of [ready, pending, suspended, closed]) {
    assert.equal((await reminders(biz.userId)).length, 0, biz.name);
  }
  pass("no reminder for ready, unapproved, suspended or closed venues");

  t += 2 * DAY;
  await runBusinessStripeConnectReminderSweep();
  assert.equal((await reminders(notStarted.userId)).length, 1);
  pass("nothing more within 3 days");

  // Deleting the message from the inbox must not make the next reminder come sooner.
  await prisma.notification.deleteMany({ where: { userId: notStarted.userId } });
  t += DAY - 60_000;
  await runBusinessStripeConnectReminderSweep();
  assert.equal((await reminders(notStarted.userId)).length, 0);
  pass("deleting the inbox message does not reset the 3-day clock");

  t += 2 * 60_000;
  await runBusinessStripeConnectReminderSweep();
  assert.equal((await reminders(notStarted.userId)).length, 1);
  assert.equal((await reminders(started.userId)).length, 2);
  pass("reminded again after 3 days");

  await prisma.business.update({
    where: { id: started.id },
    data: {
      stripeConnectStatus: StripeConnectStatus.ready,
      stripeChargesEnabled: true,
      stripePayoutsEnabled: true,
    },
  });
  t += 3 * DAY + 60_000;
  await runBusinessStripeConnectReminderSweep();
  assert.equal((await reminders(started.userId)).length, 2);
  pass("stops once Stripe is ready");
}

async function testAdminButton() {
  const biz = await makeBusiness("admin", { connect: "started" });
  const ready = await makeBusiness("admin-ready", { connect: "ready" });
  const pending = await makeBusiness("admin-pending", { connect: "none", verification: "pending" });

  assert.deepEqual(await remindBusinessToConnectStripe(biz.id), { ok: true, sent: true, started: true });
  const [again1, again2] = await Promise.all([
    remindBusinessToConnectStripe(biz.id),
    remindBusinessToConnectStripe(biz.id),
  ]);
  assert.deepEqual(again1, { ok: false, reason: "recently_reminded" });
  assert.deepEqual(again2, { ok: false, reason: "recently_reminded" });
  assert.equal((await reminders(biz.userId)).length, 1);
  assert.equal((template((await reminders(biz.userId))[0]!).params as { started?: boolean }).started, true);
  pass("admin button sends once, then refuses for 24 h (also under double clicks)");

  // The admin reminder also restarts the automatic 3-day clock.
  t += DAY + 60_000;
  await runBusinessStripeConnectReminderSweep();
  assert.equal((await reminders(biz.userId)).length, 1);
  assert.deepEqual(await remindBusinessToConnectStripe(biz.id), { ok: true, sent: true, started: true });
  pass("after 24 h the admin can remind again; the automatic sweep waits its 3 days");

  assert.deepEqual(await remindBusinessToConnectStripe(ready.id), { ok: false, reason: "already_ready" });
  assert.deepEqual(await remindBusinessToConnectStripe(pending.id), { ok: false, reason: "not_eligible" });
  assert.deepEqual(await remindBusinessToConnectStripe("does-not-exist"), { ok: false, reason: "not_found" });
  pass("admin button refuses ready, unapproved and unknown venues");
}

async function waitFor<T>(fn: () => Promise<T | null | undefined>, label: string): Promise<T> {
  for (let i = 0; i < 50; i++) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timeout: ${label}`);
}

async function testApprovalNotice() {
  const en = (p: { businessName: string; stripeReady?: boolean }) =>
    renderNotificationTemplate("en", { id: "business_verification_approved", params: p }).body;
  assert.match(en({ businessName: "X", stripeReady: false }), /Connect Stripe next/);
  assert.match(en({ businessName: "X", stripeReady: true }), /guest tipping are now available/);
  assert.match(en({ businessName: "X" }), /guest tipping starts once Stripe is set up/);
  assert.doesNotMatch(en({ businessName: "X" }), /guest tipping are now available/);
  pass("approval text only promises live tipping when Stripe is ready (old rows: neutral)");

  const biz = await makeBusiness("approve", { connect: "none", verification: "pending" });
  await prisma.business.update({ where: { id: biz.id }, data: { verificationStatus: "verified" } });
  onBusinessVerificationStatusChanged({
    businessId: biz.id,
    businessName: biz.name,
    managerUserId: biz.userId,
    previousStatus: "pending",
    nextStatus: "verified",
  });
  const notice = await waitFor(
    () => prisma.notification.findFirst({ where: { userId: biz.userId, dedupeKey: `biz_verify:${biz.id}:approved` } }),
    "approval notice",
  );
  assert.deepEqual(template(notice), {
    id: "business_verification_approved",
    params: { businessName: biz.name, stripeReady: false },
  });
  assert.equal((notice.metadata as { url?: string }).url, "/dashboard/stripe/connect");
  await waitFor(
    async () => (await prisma.business.findUnique({ where: { id: biz.id } }))?.stripeConnectReminderSentAt,
    "clock started",
  );
  await runBusinessStripeConnectReminderSweep();
  assert.equal((await reminders(biz.userId)).length, 0);
  pass("approval notice says connect Stripe, links to it, and counts as the first reminder");
}

async function testDashboardPrompt() {
  const biz = await makeBusiness("prompt", { connect: "started" });
  const ctx = { userId: biz.userId, businessId: biz.id };
  const item = { kind: "stripe_connect" as const, conditionActive: true, conditionVersion: "onboarding_incomplete:direct" };

  const first = await evaluateSetupPrompts(ctx.userId, ctx.businessId, [item]);
  assert.equal(first[0]!.show, true);
  const acted = await actionSetupPrompt(ctx.userId, ctx.businessId, "stripe_connect", item.conditionVersion);
  assert.equal(acted.show, true);
  const afterAction = await evaluateSetupPrompts(ctx.userId, ctx.businessId, [item]);
  assert.equal(afterAction[0]!.show, true);
  pass("Stripe prompt stays up after the manager opens Stripe and comes back unfinished");

  // Rows actioned before this change carried a 7-day snooze: they must show again now.
  await prisma.setupNotificationState.update({
    where: {
      userId_notificationKey: { userId: ctx.userId, notificationKey: setupKeyForTests("stripe_connect", ctx) },
    },
    data: { status: "actioned", remindAt: new Date(Date.now() + 6 * DAY) },
  });
  assert.equal((await evaluateSetupPrompts(ctx.userId, ctx.businessId, [item]))[0]!.show, true);
  pass("prompts snoozed by an earlier button press are shown again");

  const dismissed = await dismissSetupPrompt(ctx.userId, ctx.businessId, "stripe_connect", item.conditionVersion);
  assert.equal(dismissed.show, false);
  const remindIn = new Date(dismissed.remindAt!).getTime() - Date.now();
  assert.ok(remindIn > 3 * DAY - 60_000 && remindIn <= 3 * DAY + 60_000, `snooze ${remindIn}`);
  assert.equal((await evaluateSetupPrompts(ctx.userId, ctx.businessId, [item]))[0]!.show, false);
  pass("closing the prompt hides it for 3 days");

  const qr = { kind: "missing_employee_qr" as const, conditionActive: true, conditionVersion: "employees_missing_qr" };
  await evaluateSetupPrompts(ctx.userId, ctx.businessId, [qr]);
  await actionSetupPrompt(ctx.userId, ctx.businessId, "missing_employee_qr", qr.conditionVersion);
  assert.equal((await evaluateSetupPrompts(ctx.userId, ctx.businessId, [qr]))[0]!.show, false);
  pass("other prompts keep their existing behaviour (action snoozes)");
}

async function main() {
  passwordHash = await bcrypt.hash("Testpass1!", 4);
  __setBusinessStripeReminderClockForTests(() => t);
  console.log("business stripe connect reminders");
  await testAutomaticCadence();
  await testAdminButton();
  await testApprovalNotice();
  await testDashboardPrompt();
  __setBusinessStripeReminderClockForTests(null);
  console.log("ALL PASS");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
