/**
 * Stripe connected-account payout history for the authenticated employee.
 * These are Stripe → bank/card payouts, not CareTip SCTs.
 *
 * R11: served from the webhook mirror (`employee_stripe_payouts`), which payout.* webhooks keep up to
 * date with idempotency and out-of-order protection. Stripe is read live instead when the mirror
 * cannot be trusted for this account:
 *   - the mirror has no rows for the connected account (first view, or webhooks never arrived);
 *   - a payout in the mirror is still pending / in transit well past its arrival date (a paid,
 *     failed or canceled event may have been missed);
 *   - recent payout webhooks failed or are stuck (webhook health).
 * After a mirror read, a throttled background live sync still runs as a safety net; it never
 * delays the response. Balances and payout eligibility are not served from here and stay live.
 */
import type Stripe from "stripe";
import { StripeConnectPayoutStatus } from "@prisma/client";
import { prisma } from "../prisma.js";
import { logServerError } from "../utils/httpErrors.js";
import { getStripeClient, isStripeConfigured } from "./stripe.service.js";
import { StripeConnectError } from "./stripeConnect.service.js";
import { resolveActiveEmployeeForConnect } from "./employeeStripeConnect.service.js";
import {
  PAYOUT_MIRROR_OVERDUE_GRACE_MS,
  hasRecentPayoutWebhookProblems,
  overdueInFlightPayoutWhere,
  sanitizePayoutFailureMessage,
} from "./stripeConnectPayout.service.js";
import { resolveEmployeePayoutInitiationKinds } from "./connectPayoutDisplayEnrichment.service.js";

export type EmployeeStripeBankPayoutItem = {
  /** Stripe payout id (`po_…`) when Stripe returns one. Never invented. */
  stripePayoutId: string | null;
  createdAt: string;
  /** Stripe `arrival_date` when present. Never invented. */
  arrivalDate: string | null;
  amountCents: number;
  currency: string;
  status: string;
  method: "instant" | "standard" | "unknown";
  /** Last four of the payout destination when Stripe expands it. Never a full account number. */
  destinationLast4: string | null;
  payoutType: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  initiationKind: "caretip_scheduled" | "caretip_instant" | null;
};

export type EmployeePayoutHistorySource = "mirror" | "stripe";

export type EmployeeStripeBankPayoutList = {
  items: EmployeeStripeBankPayoutItem[];
  stripeReadable: boolean;
  bankPayoutSchedule: string | null;
  /** Where the rows came from: the webhook mirror or a live Stripe read. */
  source?: EmployeePayoutHistorySource;
  /** Why the live read was used instead of the mirror (diagnostics; no identifiers). */
  fallbackReason?: EmployeePayoutMirrorFallbackReason | "live_failed_mirror_served";
  /** Most recent change to a listed mirror row (ISO), for a "last updated" hint. */
  mirrorUpdatedAt?: string | null;
};

export type EmployeePayoutMirrorFallbackReason = "mirror_empty" | "overdue_in_flight" | "webhook_health";

/** Background live re-sync after a mirror read: at most once per employee in this window. */
export const EMPLOYEE_PAYOUT_MIRROR_RESYNC_TTL_MS = 10 * 60_000;

type ListPayoutsFn = (stripeAccountId: string, limit: number) => Promise<Stripe.ApiList<Stripe.Payout>>;

let listPayoutsFn: ListPayoutsFn | null = null;
const lastBackgroundResyncAt = new Map<string, number>();
const backgroundResyncs = new Set<Promise<void>>();

export function __setEmployeeStripePayoutListFnForTests(fn: ListPayoutsFn | null): void {
  listPayoutsFn = fn;
}

export function __clearEmployeePayoutMirrorResyncThrottleForTests(): void {
  lastBackgroundResyncAt.clear();
}

/** Tests: wait until background re-syncs (and their writes) have finished. */
export async function __waitForEmployeePayoutBackgroundResyncsForTests(): Promise<void> {
  while (backgroundResyncs.size > 0) {
    await Promise.allSettled([...backgroundResyncs]);
  }
}

function methodOf(raw: string | null | undefined): EmployeeStripeBankPayoutItem["method"] {
  const m = String(raw ?? "").toLowerCase();
  if (m === "instant") return "instant";
  if (m === "standard") return "standard";
  return "unknown";
}

function stripePayoutIdOf(payout: Stripe.Payout): string | null {
  const id = typeof payout.id === "string" ? payout.id.trim() : "";
  return id.startsWith("po_") ? id : null;
}

export function destinationLast4Of(payout: Stripe.Payout): string | null {
  const dest = payout.destination;
  if (!dest || typeof dest === "string") return null;
  if ("deleted" in dest && dest.deleted) return null;
  const last4 = "last4" in dest ? dest.last4 : null;
  return typeof last4 === "string" && /^\d{2,4}$/.test(last4) ? last4.slice(-4) : null;
}

function arrivalDateOf(payout: Stripe.Payout): string | null {
  const arrival = payout.arrival_date;
  if (typeof arrival !== "number" || !Number.isFinite(arrival) || arrival <= 0) return null;
  return new Date(arrival * 1000).toISOString();
}

async function listLivePayouts(stripeAccountId: string, take: number): Promise<Stripe.Payout[]> {
  const list = listPayoutsFn
    ? await listPayoutsFn(stripeAccountId, take)
    : await getStripeClient().payouts.list(
        { limit: take, expand: ["data.destination"] },
        { stripeAccount: stripeAccountId },
      );
  return list.data ?? [];
}

/**
 * Why the mirror cannot be trusted for this connected account right now, or null when it can.
 * Scoped to this employee and account; the webhook-health signal is global because the event
 * store does not record accounts.
 */
export async function employeePayoutMirrorFallbackReason(
  employeeId: string,
  stripeAccountId: string,
  now: Date = new Date(),
): Promise<EmployeePayoutMirrorFallbackReason | null> {
  const overdueCutoff = new Date(now.getTime() - PAYOUT_MIRROR_OVERDUE_GRACE_MS);
  const [rows, overdue, unhealthy] = await Promise.all([
    prisma.employeeStripePayout.count({ where: { employeeId, stripeAccountId } }),
    prisma.employeeStripePayout.count({
      where: { employeeId, stripeAccountId, ...overdueInFlightPayoutWhere(overdueCutoff) },
    }),
    hasRecentPayoutWebhookProblems(now),
  ]);
  if (rows === 0) return "mirror_empty";
  if (overdue > 0) return "overdue_in_flight";
  if (unhealthy) return "webhook_health";
  return null;
}

async function readMirror(
  employeeId: string,
  stripeAccountId: string,
  take: number,
): Promise<{ items: EmployeeStripeBankPayoutItem[]; mirrorUpdatedAt: string | null }> {
  const rows = await prisma.employeeStripePayout.findMany({
    where: { employeeId, stripeAccountId },
    orderBy: { stripeCreatedAt: "desc" },
    take,
    select: {
      id: true,
      stripePayoutId: true,
      stripeCreatedAt: true,
      arrivalDate: true,
      amountCents: true,
      currency: true,
      status: true,
      method: true,
      destinationLast4: true,
      payoutType: true,
      failureCode: true,
      failureMessage: true,
      updatedAt: true,
    },
  });
  const [{ payoutReturnsByRowId }, initiationByPo] = await Promise.all([
    import("./payoutReturns.service.js"),
    resolveEmployeePayoutInitiationKinds(
      employeeId,
      rows.map((r) => r.stripePayoutId),
    ),
  ]);
  const returns = await payoutReturnsByRowId("employee", rows.map((r) => r.id));
  let mirrorUpdatedAt: Date | null = null;
  const items = rows.map((row): EmployeeStripeBankPayoutItem => {
    if (!mirrorUpdatedAt || row.updatedAt > mirrorUpdatedAt) mirrorUpdatedAt = row.updatedAt;
    // A bank return keeps `paid` on the stored row for history; Stripe itself reports the payout as
    // failed, and that is what the live list showed. Never present a returned payout as paid.
    const ret = returns.get(row.id);
    const poId = row.stripePayoutId.startsWith("po_") ? row.stripePayoutId : null;
    return {
      stripePayoutId: poId,
      createdAt: row.stripeCreatedAt.toISOString(),
      arrivalDate: row.arrivalDate ? row.arrivalDate.toISOString() : null,
      amountCents: row.amountCents,
      currency: row.currency.toLowerCase(),
      status: ret ? StripeConnectPayoutStatus.failed : row.status,
      method: methodOf(row.method),
      destinationLast4: row.destinationLast4 && /^\d{4}$/.test(row.destinationLast4) ? row.destinationLast4 : null,
      payoutType: row.payoutType,
      failureCode: ret ? (ret.failureCode ?? row.failureCode) : row.failureCode,
      failureMessage: sanitizePayoutFailureMessage(row.failureMessage),
      initiationKind: poId ? (initiationByPo.get(poId) ?? null) : null,
    };
  });
  return { items, mirrorUpdatedAt: mirrorUpdatedAt ? (mirrorUpdatedAt as Date).toISOString() : null };
}

async function liveItems(employeeId: string, payouts: Stripe.Payout[]): Promise<EmployeeStripeBankPayoutItem[]> {
  const initiationByPo = await resolveEmployeePayoutInitiationKinds(
    employeeId,
    payouts.map((p) => stripePayoutIdOf(p) ?? ""),
  );
  return payouts.map((payout) => {
    const poId = stripePayoutIdOf(payout);
    return {
      stripePayoutId: poId,
      createdAt: new Date((payout.created ?? 0) * 1000).toISOString(),
      arrivalDate: arrivalDateOf(payout),
      amountCents: Number.isInteger(payout.amount) ? payout.amount : 0,
      currency: String(payout.currency ?? "eur").toLowerCase(),
      status: String(payout.status ?? "unknown"),
      method: methodOf(payout.method),
      destinationLast4: destinationLast4Of(payout),
      payoutType: typeof payout.type === "string" ? payout.type : null,
      failureCode: typeof payout.failure_code === "string" ? payout.failure_code : null,
      failureMessage: sanitizePayoutFailureMessage(payout.failure_message),
      initiationKind: poId ? (initiationByPo.get(poId) ?? null) : null,
    };
  });
}

export async function listEmployeeStripeBankPayoutsForUser(
  userId: string,
  opts?: { take?: number },
): Promise<EmployeeStripeBankPayoutList> {
  const actor = await resolveActiveEmployeeForConnect(userId);
  const account = await prisma.employeeStripeAccount.findUnique({
    where: { employeeId: actor.employeeId },
    select: { stripeAccountId: true, bankPayoutSchedule: true },
  });
  const stripeAccountId = account?.stripeAccountId?.trim() ?? "";
  if (!stripeAccountId.startsWith("acct_")) {
    return { items: [], stripeReadable: false, bankPayoutSchedule: null };
  }
  const bankPayoutSchedule = account?.bankPayoutSchedule ?? null;
  const take = Number.isInteger(opts?.take) ? Math.min(50, Math.max(1, opts!.take!)) : 20;
  const stripeAvailable = isStripeConfigured() || Boolean(listPayoutsFn);

  const fallbackReason = await employeePayoutMirrorFallbackReason(actor.employeeId, stripeAccountId);
  if (fallbackReason === null) {
    const mirror = await readMirror(actor.employeeId, stripeAccountId, take);
    if (stripeAvailable) scheduleBackgroundResync(actor.employeeId, stripeAccountId, take);
    return { items: mirror.items, stripeReadable: true, bankPayoutSchedule, source: "mirror", mirrorUpdatedAt: mirror.mirrorUpdatedAt };
  }

  if (!stripeAvailable) {
    return { items: [], stripeReadable: false, bankPayoutSchedule };
  }

  try {
    const payouts = await listLivePayouts(stripeAccountId, take);
    const items = await liveItems(actor.employeeId, payouts);
    lastBackgroundResyncAt.set(actor.employeeId, Date.now());
    trackBackground(persistObservedEmployeePayouts(actor.employeeId, stripeAccountId, payouts));
    return { items, stripeReadable: true, bankPayoutSchedule, source: "stripe", fallbackReason };
  } catch (err) {
    logServerError("employeeStripeBankPayouts.list", err, { userId, fallbackReason });
    if (fallbackReason !== "mirror_empty") {
      // Stripe unreachable but the mirror has rows: show them rather than nothing.
      const mirror = await readMirror(actor.employeeId, stripeAccountId, take);
      return {
        items: mirror.items,
        stripeReadable: true,
        bankPayoutSchedule,
        source: "mirror",
        fallbackReason: "live_failed_mirror_served",
        mirrorUpdatedAt: mirror.mirrorUpdatedAt,
      };
    }
    throw new StripeConnectError(
      "Could not load Stripe bank payout history.",
      "EMPLOYEE_STRIPE_PAYOUT_LIST_FAILED",
      502,
    );
  }
}

function trackBackground(p: Promise<void>): void {
  backgroundResyncs.add(p);
  void p.finally(() => backgroundResyncs.delete(p));
}

/** Live safety net after a mirror read; throttled, never awaited by the request. */
function scheduleBackgroundResync(employeeId: string, stripeAccountId: string, take: number): void {
  const now = Date.now();
  const last = lastBackgroundResyncAt.get(employeeId) ?? 0;
  if (now - last < EMPLOYEE_PAYOUT_MIRROR_RESYNC_TTL_MS) return;
  lastBackgroundResyncAt.set(employeeId, now);
  trackBackground(
    (async () => {
      try {
        const payouts = await listLivePayouts(stripeAccountId, take);
        await persistObservedEmployeePayouts(employeeId, stripeAccountId, payouts);
      } catch (err) {
        logServerError("employeeStripeBankPayouts.background_resync", err, { employeeId });
      }
    })(),
  );
}

async function persistObservedEmployeePayouts(
  employeeId: string,
  stripeAccountId: string,
  payouts: Stripe.Payout[],
): Promise<void> {
  const { persistEmployeePayoutFromStripeObject } = await import("./employeeStripePayout.service.js");
  for (const payout of payouts) {
    try {
      await persistEmployeePayoutFromStripeObject({
        employeeId,
        stripeAccountId,
        payout,
        destinationLast4: destinationLast4Of(payout),
      });
    } catch (err) {
      logServerError("employeeStripeBankPayouts.observe", err, { employeeId });
    }
  }
}
