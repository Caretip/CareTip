/**
 * Remind a venue manager to finish Stripe Connect (inbox + push).
 *
 * Guests cannot tip a venue at all until its Connect account is ready
 * (assertBusinessReadyForConnectTipDestination), so this covers every unfinished state:
 * not started, onboarding started but incomplete, more information required, restricted.
 *
 * Sources:
 * - approval: the "verification approved" notice itself tells the manager to connect Stripe and
 *   counts as the first reminder (no second message at the same moment).
 * - auto: in-process sweep; one reminder every 3 days until the account is ready.
 * - admin: platform admin button; at most one per venue per 24 hours.
 *
 * `businesses.stripe_connect_reminder_sent_at` is the clock. It is claimed with a conditional
 * update before sending, so several API instances (or a double click) can never send twice, and
 * deleting the message from the inbox does not make the next reminder come sooner.
 */
import { Prisma, StripeConnectStatus } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { NotificationType } from "../push/notification.types.js";
import { deliverUserNotification } from "./notificationOrchestrator.service.js";
import { logServerError } from "../../utils/httpErrors.js";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** Automatic cadence (owner decision 2026-12-23). */
export const BUSINESS_STRIPE_REMINDER_INTERVAL_MS = 3 * DAY_MS;
/** Admin button: never more than one reminder per venue per day. */
export const BUSINESS_STRIPE_REMINDER_ADMIN_WINDOW_MS = DAY_MS;

export const BUSINESS_STRIPE_CONNECT_HREF = "/dashboard/stripe/connect";
const DEDUPE_PREFIX = "business-stripe-connect-reminder:";

const SWEEP_INTERVAL_MS = 6 * HOUR_MS;
const SWEEP_FIRST_RUN_DELAY_MS = 15 * 60_000;
const SWEEP_BATCH = 200;

let clockForTests: (() => number) | null = null;
export function __setBusinessStripeReminderClockForTests(fn: (() => number) | null): void {
  clockForTests = fn;
}
const nowMs = () => (clockForTests ? clockForTests() : Date.now());

type ConnectFields = {
  stripeAccountId: string | null;
  stripeConnectStatus: StripeConnectStatus;
  stripeChargesEnabled: boolean;
  stripePayoutsEnabled: boolean;
};

/** Same rule as the guest tip gate: ready, charges and payouts enabled, real acct_ id. */
export function isBusinessConnectReady(b: ConnectFields): boolean {
  const acct = b.stripeAccountId?.trim() ?? "";
  return (
    acct.startsWith("acct_") &&
    b.stripeConnectStatus === StripeConnectStatus.ready &&
    b.stripeChargesEnabled === true &&
    b.stripePayoutsEnabled === true
  );
}

/** True once the manager has opened Stripe onboarding (an account exists), even if unfinished. */
export function businessConnectSetupStarted(b: ConnectFields): boolean {
  return Boolean(b.stripeAccountId?.trim());
}

/**
 * Venues that should be reminded: approved (KYC verified), open, not on legal hold, manager
 * account active, Connect not ready.
 */
const eligibleWhere = (): Prisma.BusinessWhereInput => ({
  verificationStatus: "verified",
  deletedAt: null,
  legalHold: false,
  lifecycleStatus: "active",
  operationalStatus: "active",
  user: { isActive: true },
  NOT: {
    AND: [
      { stripeAccountId: { startsWith: "acct_" } },
      { stripeConnectStatus: StripeConnectStatus.ready },
      { stripeChargesEnabled: true },
      { stripePayoutsEnabled: true },
    ],
  },
});

const BUSINESS_SELECT = {
  id: true,
  name: true,
  userId: true,
  stripeAccountId: true,
  stripeConnectStatus: true,
  stripeChargesEnabled: true,
  stripePayoutsEnabled: true,
  stripeConnectReminderSentAt: true,
} satisfies Prisma.BusinessSelect;

/**
 * Atomically take the reminder slot: succeeds only when no reminder was sent since `cutoff`.
 * A failed delivery gives the slot back with releaseReminderSlot.
 */
async function claimReminderSlot(
  businessId: string,
  cutoff: Date,
  now: Date,
): Promise<boolean> {
  const res = await prisma.business.updateMany({
    where: {
      id: businessId,
      OR: [{ stripeConnectReminderSentAt: null }, { stripeConnectReminderSentAt: { lte: cutoff } }],
    },
    data: { stripeConnectReminderSentAt: now },
  });
  return res.count === 1;
}

async function releaseReminderSlot(businessId: string, claimedAt: Date, previous: Date | null) {
  await prisma.business
    .updateMany({
      where: { id: businessId, stripeConnectReminderSentAt: claimedAt },
      data: { stripeConnectReminderSentAt: previous },
    })
    .catch((err) => logServerError("businessStripeReminder.release", err, { businessId }));
}

async function deliverReminder(
  business: { id: string; name: string; userId: string } & ConnectFields,
  source: "auto" | "admin",
  now: Date,
): Promise<boolean> {
  const businessName = business.name?.trim() || "Your venue";
  const started = businessConnectSetupStarted(business);
  const result = await deliverUserNotification({
    userId: business.userId,
    payload: {
      type: NotificationType.SYSTEM_ALERT,
      title: started ? "Finish your Stripe setup" : "Connect Stripe to accept tips",
      body: started
        ? `Your Stripe setup for ${businessName} is not finished. Guests can tip once it is complete.`
        : `Connect Stripe so guests can start tipping at ${businessName}.`,
      localeTemplate: {
        id: "business_stripe_connect_reminder",
        params: { businessName, started },
      },
      url: BUSINESS_STRIPE_CONNECT_HREF,
      timestamp: now.toISOString(),
      metadata: { businessId: business.id, entityId: business.id, reminderSource: source },
    },
    channels: { in_app: true, push: true, email: false },
    dedupeKey: `${DEDUPE_PREFIX}${business.id}:${source}:${now.getTime()}`,
  });
  return !result.skipped;
}

export type BusinessStripeReminderResult =
  | { ok: true; sent: true; started: boolean }
  | { ok: false; reason: "not_found" | "not_eligible" | "already_ready" | "recently_reminded" | "delivery_failed" };

/** Platform admin button. */
export async function remindBusinessToConnectStripe(
  businessId: string,
): Promise<BusinessStripeReminderResult> {
  const business = await prisma.business.findUnique({ where: { id: businessId }, select: BUSINESS_SELECT });
  if (!business) return { ok: false, reason: "not_found" };
  if (isBusinessConnectReady(business)) return { ok: false, reason: "already_ready" };
  const eligible = await prisma.business.count({ where: { id: businessId, ...eligibleWhere() } });
  if (eligible === 0) return { ok: false, reason: "not_eligible" };

  const now = new Date(nowMs());
  const cutoff = new Date(now.getTime() - BUSINESS_STRIPE_REMINDER_ADMIN_WINDOW_MS);
  if (!(await claimReminderSlot(business.id, cutoff, now))) {
    return { ok: false, reason: "recently_reminded" };
  }
  try {
    if (!(await deliverReminder(business, "admin", now))) {
      await releaseReminderSlot(business.id, now, business.stripeConnectReminderSentAt);
      return { ok: false, reason: "delivery_failed" };
    }
  } catch (err) {
    await releaseReminderSlot(business.id, now, business.stripeConnectReminderSentAt);
    throw err;
  }
  return { ok: true, sent: true, started: businessConnectSetupStarted(business) };
}

/**
 * Verification approved: the approval notice carries the Stripe call to action, so start the
 * 3-day clock here instead of sending a separate reminder.
 */
export async function markBusinessStripeReminderSentNow(businessId: string): Promise<void> {
  await prisma.business.update({
    where: { id: businessId },
    data: { stripeConnectReminderSentAt: new Date(nowMs()) },
  });
}

export type BusinessStripeReminderSweepResult = { checked: number; sent: number };

/** One automatic pass over every venue that is due. Safe on several instances at once. */
export async function runBusinessStripeConnectReminderSweep(): Promise<BusinessStripeReminderSweepResult> {
  const now = new Date(nowMs());
  const cutoff = new Date(now.getTime() - BUSINESS_STRIPE_REMINDER_INTERVAL_MS);
  let checked = 0;
  let sent = 0;
  let cursor: string | undefined;

  for (;;) {
    const due = await prisma.business.findMany({
      where: {
        ...eligibleWhere(),
        OR: [{ stripeConnectReminderSentAt: null }, { stripeConnectReminderSentAt: { lte: cutoff } }],
      },
      select: BUSINESS_SELECT,
      orderBy: { id: "asc" },
      take: SWEEP_BATCH,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (due.length === 0) break;
    cursor = due[due.length - 1]!.id;

    for (const business of due) {
      checked += 1;
      if (isBusinessConnectReady(business)) continue;
      if (!(await claimReminderSlot(business.id, cutoff, now))) continue;
      try {
        if (await deliverReminder(business, "auto", now)) sent += 1;
        else await releaseReminderSlot(business.id, now, business.stripeConnectReminderSentAt);
      } catch (err) {
        await releaseReminderSlot(business.id, now, business.stripeConnectReminderSentAt);
        logServerError("businessStripeReminder.deliver", err, { businessId: business.id });
      }
    }
    if (due.length < SWEEP_BATCH) break;
  }

  return { checked, sent };
}

export function businessStripeReminderSweepEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.BUSINESS_STRIPE_REMINDERS_ENABLED?.trim().toLowerCase();
  if (flag === "false" || flag === "0") return false;
  if (flag === "true" || flag === "1") return true;
  return env.NODE_ENV === "production";
}

let timer: ReturnType<typeof setInterval> | null = null;
let firstRun: ReturnType<typeof setTimeout> | null = null;
let running = false;

/** One sweep. Never throws (logs instead). */
export async function runBusinessStripeReminderPass(): Promise<BusinessStripeReminderSweepResult | null> {
  if (running) return null;
  running = true;
  try {
    const result = await runBusinessStripeConnectReminderSweep();
    if (result.sent > 0) console.info("[businessStripeReminder] pass", result);
    return result;
  } catch (err) {
    logServerError("businessStripeReminder.pass", err);
    return null;
  } finally {
    running = false;
  }
}

/**
 * Production only by default (local development often points at a shared database);
 * BUSINESS_STRIPE_REMINDERS_ENABLED=true|false overrides. Checks every 6 hours, so a reminder
 * goes out at most ~6 hours after it becomes due.
 */
export function startBusinessStripeReminderSweep(env: NodeJS.ProcessEnv = process.env): boolean {
  if (timer || !businessStripeReminderSweepEnabled(env)) return false;
  firstRun = setTimeout(() => void runBusinessStripeReminderPass(), SWEEP_FIRST_RUN_DELAY_MS);
  firstRun.unref();
  timer = setInterval(() => void runBusinessStripeReminderPass(), SWEEP_INTERVAL_MS);
  timer.unref();
  console.info("[businessStripeReminder] started", { intervalMs: SWEEP_INTERVAL_MS });
  return true;
}

export function stopBusinessStripeReminderSweep(): void {
  if (timer) clearInterval(timer);
  if (firstRun) clearTimeout(firstRun);
  timer = null;
  firstRun = null;
}
