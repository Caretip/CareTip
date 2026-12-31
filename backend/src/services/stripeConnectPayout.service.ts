/**
 * Stripe Connect payout observation (Phase 3).
 *
 * OBSERVE → VERIFY → ATTRIBUTE (event.account → Business.stripeAccountId)
 * → PERSIST → RECONCILE (paginated, resumable balance transactions) → DISPLAY.
 *
 * Observation only. CareTip does not initiate Stripe payouts.
 * Webhooks are primary; list APIs may run a throttled connected-account sync
 * so historical/missed payouts still appear (never platform payouts).
 */
import type Stripe from "stripe";
import {
  Prisma,
  StripeConnectPayoutReconciliationStatus,
  StripeConnectPayoutStatus,
  StripeWebhookEventProcessingResult,
} from "@prisma/client";
import { prisma } from "../prisma.js";
import { logServerError } from "../utils/httpErrors.js";
import { runSerializedByKey } from "../utils/serializedByKey.js";
import { getStripeClient } from "./stripe.service.js";
import { attributeStripeConnectAccount } from "./connectAccountOwnership.service.js";
import {
  RECON_MAX_PAGES_TICK,
  RECON_MAX_PAGES_WEBHOOK,
  reconcileConnectPayoutBalanceLines,
  reconStatusEligibleWhere,
  tickConnectPayoutReconciliation,
} from "./stripeConnectPayoutReconciliation.service.js";

export {
  __setListPayoutBalanceTransactionsFnForTests,
  __setListPayoutBalanceTransactionPageFnForTests,
  __setRetrievePayoutForReconFnForTests,
} from "./stripeConnectPayoutReconciliation.service.js";

/** Throttle opportunistic Stripe → DB sync on manager payout list (not continuous polling). */
export const CONNECT_PAYOUT_LIST_SYNC_TTL_MS = 60_000;
/** Resume incomplete balance-line recon when a manager opens payout history. */
export const CONNECT_PAYOUT_RECON_LIST_TTL_MS = 60_000;
const CONNECT_PAYOUT_SYNC_PAGE_SIZE = 50;
const CONNECT_PAYOUT_SYNC_MAX_PAGES = 2;
const CONNECT_PAYOUT_RECON_LIST_LIMIT = 8;

export type ConnectPayoutListPage = {
  data: Stripe.Payout[];
  hasMore: boolean;
};

type ListConnectPayoutsFn = (
  stripeAccountId: string,
  opts: { startingAfter?: string; limit: number },
) => Promise<ConnectPayoutListPage | null>;

let listConnectPayoutsFn: ListConnectPayoutsFn | null = null;
const lastConnectPayoutSyncAtByBusiness = new Map<string, number>();
const lastConnectPayoutReconAtByBusiness = new Map<string, number>();

export function __setListConnectPayoutsFnForTests(fn: ListConnectPayoutsFn | null): void {
  listConnectPayoutsFn = fn;
}

export function __clearConnectPayoutSyncThrottleForTests(): void {
  lastConnectPayoutSyncAtByBusiness.clear();
  lastConnectPayoutReconAtByBusiness.clear();
}

async function listConnectPayoutsFromStripe(
  stripeAccountId: string,
  opts: { startingAfter?: string; limit: number },
): Promise<ConnectPayoutListPage | null> {
  if (listConnectPayoutsFn) {
    return listConnectPayoutsFn(stripeAccountId, opts);
  }
  const stripe = getStripeClient();
  const page = await stripe.payouts.list(
    {
      limit: opts.limit,
      ...(opts.startingAfter ? { starting_after: opts.startingAfter } : {}),
    },
    { stripeAccount: stripeAccountId },
  );
  return { data: page.data, hasMore: page.has_more };
}

export const CONNECT_PAYOUT_EVENT_TYPES = new Set([
  "payout.created",
  "payout.updated",
  "payout.paid",
  "payout.failed",
  "payout.canceled",
  "payout.reconciliation_completed",
]);

export function isConnectPayoutEventType(eventType: string): boolean {
  return CONNECT_PAYOUT_EVENT_TYPES.has(eventType);
}

const STATUS_RANK: Record<StripeConnectPayoutStatus, number> = {
  unknown: 0,
  pending: 10,
  in_transit: 20,
  paid: 40,
  failed: 40,
  canceled: 40,
};

const TERMINAL_STATUSES = new Set<StripeConnectPayoutStatus>([
  StripeConnectPayoutStatus.paid,
  StripeConnectPayoutStatus.failed,
  StripeConnectPayoutStatus.canceled,
]);

export type PayoutApplyDecision = { apply: boolean; reason: string };

/**
 * Out-of-order protection:
 * 1. Older Stripe event.created never overwrites a newer accepted snapshot.
 * 2. paid / failed / canceled never regress to pending / in_transit.
 * 3. Terminal statuses do not switch to a different terminal on the same payout id.
 */
export function shouldApplyPayoutEvent(args: {
  storedStatus: StripeConnectPayoutStatus;
  storedEventCreated: number;
  incomingStatus: StripeConnectPayoutStatus;
  incomingEventCreated: number;
}): PayoutApplyDecision {
  const { storedStatus, storedEventCreated, incomingStatus, incomingEventCreated } = args;

  if (incomingEventCreated < storedEventCreated) {
    return { apply: false, reason: "stale_event" };
  }

  if (TERMINAL_STATUSES.has(storedStatus) && STATUS_RANK[incomingStatus] < STATUS_RANK[storedStatus]) {
    return { apply: false, reason: "terminal_regression" };
  }

  if (
    TERMINAL_STATUSES.has(storedStatus) &&
    TERMINAL_STATUSES.has(incomingStatus) &&
    storedStatus !== incomingStatus
  ) {
    return { apply: false, reason: "terminal_conflict" };
  }

  if (
    incomingEventCreated === storedEventCreated &&
    STATUS_RANK[incomingStatus] < STATUS_RANK[storedStatus]
  ) {
    return { apply: false, reason: "same_time_regression" };
  }

  return { apply: true, reason: "apply" };
}

/**
 * Live Stripe reads recorded under their own event type (F8): scheduled bank payout create and
 * reconcile, and platform admin reconcile. Like payout.api_*, they carry the server clock, not a
 * Stripe event time, and must never be mistaken for webhook events.
 */
export const PAYOUT_LIVE_READ_EVENT_TYPES: ReadonlySet<string> = new Set([
  "payout.scheduled_create",
  "payout.scheduled_reconcile",
  "payout.admin_reconcile",
]);

/**
 * Event types CareTip records for live Stripe reads (list sync, create and reconcile responses).
 * They are not webhook events and carry no Stripe event time. Stripe's own payout event types
 * (payout.created, payout.paid, …) never match.
 */
export function isPayoutApiObservation(eventType: string): boolean {
  return eventType.startsWith("payout.api_") || PAYOUT_LIVE_READ_EVENT_TYPES.has(eventType);
}

/** Allowance for the server clock running ahead of Stripe's when comparing with a live read. */
export const PAYOUT_API_READ_CLOCK_SKEW_SEC = 300;

export type StoredPayoutTimes = {
  /** Stripe event.created of the last genuine webhook applied; 0 when none was. */
  webhookCreated: number;
  /** Unix seconds of the last live Stripe read that confirmed the row; 0 when none. */
  apiObservedAt: number;
};

/**
 * Separates genuine webhook time from live-read time (F4). Rows last written by a live read before
 * R11 hold the server clock in last_stripe_event_created under a `payout.api_*` type; that value is
 * not a Stripe event time, so it counts as a live-read time and never makes a webhook look stale.
 */
export function storedPayoutTimes(row: {
  lastStripeEventType: string;
  lastStripeEventCreated: number;
  lastApiSyncAt: Date | null;
}): StoredPayoutTimes {
  const legacyApiRow = isPayoutApiObservation(row.lastStripeEventType);
  const fromColumn = row.lastApiSyncAt ? Math.floor(row.lastApiSyncAt.getTime() / 1000) : 0;
  return {
    webhookCreated: legacyApiRow ? 0 : row.lastStripeEventCreated,
    apiObservedAt: Math.max(fromColumn, legacyApiRow ? row.lastStripeEventCreated : 0),
  };
}

/**
 * One write rule for webhook events and live reads.
 * - Webhook: the existing out-of-order rules against the last genuine webhook time only. A live
 *   read no longer makes an older webhook look stale; the event still may not move the status back
 *   behind what a newer live read confirmed.
 * - Live read: no Stripe event time, so it may advance the status or refresh the same status, but
 *   never move it back, and a terminal status never switches to another terminal status.
 */
export function decidePayoutWrite(args: {
  source: "webhook" | "api";
  storedStatus: StripeConnectPayoutStatus;
  stored: StoredPayoutTimes;
  incomingStatus: StripeConnectPayoutStatus;
  incomingEventCreated: number;
}): PayoutApplyDecision {
  const { source, storedStatus, stored, incomingStatus, incomingEventCreated } = args;
  if (source === "api") {
    return shouldApplyPayoutEvent({ storedStatus, storedEventCreated: 0, incomingStatus, incomingEventCreated: 0 });
  }
  const base = shouldApplyPayoutEvent({
    storedStatus,
    storedEventCreated: stored.webhookCreated,
    incomingStatus,
    incomingEventCreated,
  });
  if (!base.apply) return base;
  if (
    stored.apiObservedAt > 0 &&
    STATUS_RANK[incomingStatus] < STATUS_RANK[storedStatus] &&
    incomingEventCreated < stored.apiObservedAt + PAYOUT_API_READ_CLOCK_SKEW_SEC
  ) {
    return { apply: false, reason: "older_than_live_read" };
  }
  return base;
}

/**
 * R11 mirror trust. A pending / in-transit payout this long past its arrival date means a paid,
 * failed or canceled event may have been missed, so payout history reads Stripe live instead.
 */
export const PAYOUT_MIRROR_OVERDUE_GRACE_MS = 36 * 60 * 60_000;
/** Payout webhooks that failed this recently mean the mirror may be behind. */
export const PAYOUT_WEBHOOK_HEALTH_WINDOW_MS = 72 * 60 * 60_000;

/** Mirror rows (either table) still in flight well past their arrival date. */
export function overdueInFlightPayoutWhere(cutoff: Date): {
  status: { in: StripeConnectPayoutStatus[] };
  OR: ({ arrivalDate: { lt: Date } } | { arrivalDate: null; stripeCreatedAt: { lt: Date } })[];
} {
  return {
    status: {
      in: [StripeConnectPayoutStatus.pending, StripeConnectPayoutStatus.in_transit, StripeConnectPayoutStatus.unknown],
    },
    OR: [{ arrivalDate: { lt: cutoff } }, { arrivalDate: null, stripeCreatedAt: { lt: cutoff } }],
  };
}

/**
 * True when recent payout.* webhooks failed or are stuck mid-processing. Global: the event store
 * does not record the connected account. Uses the processed_at and claim-expiry indexes.
 */
export async function hasRecentPayoutWebhookProblems(now: Date = new Date()): Promise<boolean> {
  const since = new Date(now.getTime() - PAYOUT_WEBHOOK_HEALTH_WINDOW_MS);
  const n = await prisma.stripeWebhookEvent.count({
    where: {
      eventType: { startsWith: "payout." },
      OR: [
        { processingResult: StripeWebhookEventProcessingResult.failed, processedAt: { gte: since } },
        { processingResult: StripeWebhookEventProcessingResult.processing, processingClaimExpiresAt: { lt: now } },
      ],
    },
  });
  return n > 0;
}

/** Time to compare with for bank-return detection: whichever source last confirmed the row. */
export function payoutReturnReferenceTime(stored: StoredPayoutTimes): number {
  return Math.max(stored.webhookCreated, stored.apiObservedAt);
}

/**
 * L2: clock allowance for "stored paid, newer failed" bank-return detection. Applies only when a
 * webhook is compared with a live-read time (the server clock), never between two Stripe event
 * times. Safe because Stripe never moves a failed payout to paid: a stored paid that a live read
 * confirmed plus a payout.failed event can only be a bank return.
 */
export function payoutReturnClockAllowanceSec(source: "webhook" | "api", stored: StoredPayoutTimes): number {
  return source === "webhook" && stored.apiObservedAt > stored.webhookCreated ? PAYOUT_API_READ_CLOCK_SKEW_SEC : 0;
}

export function mapStripePayoutStatus(raw: string | null | undefined): StripeConnectPayoutStatus {
  switch (String(raw ?? "").toLowerCase()) {
    case "pending":
      return StripeConnectPayoutStatus.pending;
    case "in_transit":
      return StripeConnectPayoutStatus.in_transit;
    case "paid":
      return StripeConnectPayoutStatus.paid;
    case "failed":
      return StripeConnectPayoutStatus.failed;
    case "canceled":
    case "cancelled":
      return StripeConnectPayoutStatus.canceled;
    default:
      return StripeConnectPayoutStatus.unknown;
  }
}

/** Display conversion only — integer cents remain the financial authority. */
export function payoutCentsToEur(cents: number): number {
  if (!Number.isInteger(cents)) {
    throw new Error("Payout amount must be integer cents");
  }
  return Number((cents / 100).toFixed(2));
}

export function sanitizePayoutFailureMessage(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = String(raw).trim().slice(0, 255);
  if (!s) return null;
  s = s.replace(/\b[A-Z]{2}\d{2}[A-Z0-9]{10,30}\b/gi, "[redacted]");
  s = s.replace(/\b\d{8,17}\b/g, "[redacted]");
  return s.slice(0, 255);
}

function logPayoutOps(event: string, fields: Record<string, unknown>): void {
  console.info(`[stripe.connectPayout] ${event}`, fields);
}

function accountSuffix(accountId: string): string {
  return accountId.length <= 8 ? accountId : accountId.slice(-8);
}

function unixToDate(unix: number | null | undefined): Date | null {
  if (typeof unix !== "number" || !Number.isFinite(unix) || unix <= 0) return null;
  return new Date(unix * 1000);
}

function stripeDashboardUrls(accountId: string, payoutId: string): {
  stripeDashboardAccountUrl: string;
  stripeDashboardPayoutUrl: string;
} {
  const secret = process.env.STRIPE_SECRET_KEY?.trim() ?? "";
  const test = secret.startsWith("sk_test_");
  const base = test ? "https://dashboard.stripe.com/test" : "https://dashboard.stripe.com";
  return {
    stripeDashboardAccountUrl: `${base}/connect/accounts/${accountId}`,
    stripeDashboardPayoutUrl: `${base}/connect/accounts/${accountId}/payouts/${payoutId}`,
  };
}

function applicationFeeIdFromPayout(obj: Stripe.Payout): string | null {
  const fee = obj.application_fee;
  if (typeof fee === "string" && fee.startsWith("fee_")) return fee.slice(0, 128);
  if (fee && typeof fee === "object" && "id" in fee && typeof fee.id === "string") {
    return fee.id.slice(0, 128);
  }
  return null;
}

export type ConnectPayoutBalanceLineDto = {
  reportingCategory: string | null;
  type: string;
  amountCents: number;
  feeCents: number;
  netCents: number;
  amountEur: number;
  netEur: number;
  currency: string;
};

export type ConnectPayoutDto = {
  id: string;
  /** Set when the bank returned this paid payout (stripe_payout_returns). Status stays paid for history. */
  returnedAt?: string | null;
  returnFailureCode?: string | null;
  stripePayoutId: string;
  amountCents: number;
  amountEur: number;
  currency: string;
  status: StripeConnectPayoutStatus;
  arrivalDate: string | null;
  method: string | null;
  payoutType: string | null;
  description: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  createdAt: string;
  stripeCreatedAt: string;
  paidAt: string | null;
  failedAt: string | null;
  canceledAt: string | null;
  reconciliationStatus: StripeConnectPayoutReconciliationStatus;
  reconciliationLastError: string | null;
  balanceLineCount: number;
  balanceLines?: ConnectPayoutBalanceLineDto[];
  applicationFeeAmountCents: number | null;
  stripeApplicationFeeId: string | null;
  instantRequestAmountCents: number | null;
  /** Detail enrichment — last four of payout destination when Stripe returns it. */
  destinationLast4?: string | null;
  initiationKind?: "caretip_scheduled" | "caretip_instant" | null;
  bankPayoutSchedule?: string | null;
};

export type PlatformConnectPayoutDto = ConnectPayoutDto & {
  businessId: string;
  businessName: string;
  stripeAccountSuffix: string;
  stripeDashboardAccountUrl: string | null;
  stripeDashboardPayoutUrl: string | null;
};

type PayoutRow = {
  id: string;
  stripePayoutId: string;
  businessId: string;
  stripeAccountId: string;
  amountCents: number;
  currency: string;
  status: StripeConnectPayoutStatus;
  arrivalDate: Date | null;
  method: string | null;
  payoutType: string | null;
  description: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  stripeCreatedAt: Date;
  createdAt: Date;
  paidAt: Date | null;
  failedAt: Date | null;
  canceledAt: Date | null;
  reconciliationStatus?: StripeConnectPayoutReconciliationStatus;
  reconciliationLastError?: string | null;
  applicationFeeAmountCents?: number | null;
  stripeApplicationFeeId?: string | null;
  instantRequestAmountCents?: number | null;
  business?: { name: string };
  balanceLines?: Array<{
    reportingCategory: string | null;
    type: string;
    amountCents: number;
    feeCents: number;
    netCents: number;
    currency: string;
  }>;
  _count?: { balanceLines: number };
};

function mapBalanceLine(line: {
  reportingCategory: string | null;
  type: string;
  amountCents: number;
  feeCents: number;
  netCents: number;
  currency: string;
}): ConnectPayoutBalanceLineDto {
  return {
    reportingCategory: line.reportingCategory,
    type: line.type,
    amountCents: line.amountCents,
    feeCents: line.feeCents,
    netCents: line.netCents,
    amountEur: payoutCentsToEur(line.amountCents),
    netEur: payoutCentsToEur(line.netCents),
    currency: line.currency,
  };
}

function toPayoutDto(row: PayoutRow, includeLines: boolean): ConnectPayoutDto {
  const lineCount = row._count?.balanceLines ?? row.balanceLines?.length ?? 0;
  return {
    id: row.id,
    stripePayoutId: row.stripePayoutId,
    amountCents: row.amountCents,
    amountEur: payoutCentsToEur(row.amountCents),
    currency: row.currency,
    status: row.status,
    arrivalDate: row.arrivalDate?.toISOString() ?? null,
    method: row.method,
    payoutType: row.payoutType,
    description: row.description,
    failureCode: row.failureCode,
    failureMessage: row.failureMessage,
    createdAt: row.createdAt.toISOString(),
    stripeCreatedAt: row.stripeCreatedAt.toISOString(),
    paidAt: row.paidAt?.toISOString() ?? null,
    failedAt: row.failedAt?.toISOString() ?? null,
    canceledAt: row.canceledAt?.toISOString() ?? null,
    reconciliationStatus: row.reconciliationStatus ?? StripeConnectPayoutReconciliationStatus.pending,
    reconciliationLastError: row.reconciliationLastError ?? null,
    applicationFeeAmountCents: row.applicationFeeAmountCents ?? null,
    stripeApplicationFeeId: row.stripeApplicationFeeId ?? null,
    instantRequestAmountCents: row.instantRequestAmountCents ?? null,
    balanceLineCount: lineCount,
    ...(includeLines && row.balanceLines
      ? { balanceLines: row.balanceLines.map(mapBalanceLine) }
      : {}),
  };
}

function assertSafeDto(dto: ConnectPayoutDto | PlatformConnectPayoutDto): void {
  const raw = JSON.stringify(dto);
  if (
    /"iban"|routing|account_number|bank_account_number|sk_live|sk_test|whsec_/i.test(raw) ||
    /"destination":/.test(raw)
  ) {
    throw new Error("Payout DTO contained forbidden fields");
  }
}

let afterUpsertHook: (() => Promise<void>) | null = null;

export function __setPayoutHandlerAfterUpsertHookForTests(fn: (() => Promise<void>) | null): void {
  afterUpsertHook = fn;
}

async function maybeResetReconForStripeCompleted(payoutRowId: string, eventType: string): Promise<void> {
  if (eventType !== "payout.reconciliation_completed") return;
  await prisma.stripeConnectPayout.update({
    where: { id: payoutRowId },
    data: {
      reconciliationStatus: StripeConnectPayoutReconciliationStatus.pending,
      reconciliationCursor: null,
      reconciliationHasMore: true,
      reconciliationCompletedAt: null,
    },
  });
}

async function reconcileAfterPersist(payoutRowId: string, eventType: string): Promise<void> {
  try {
    await maybeResetReconForStripeCompleted(payoutRowId, eventType);
    await reconcileConnectPayoutBalanceLines(payoutRowId, { maxPages: RECON_MAX_PAGES_WEBHOOK });
  } catch (err) {
    logServerError("stripe.connectPayout.reconciliation", err, { payoutRowId });
  }
}

export function parsePayoutObject(obj: Stripe.Payout): {
  stripePayoutId: string;
  amountCents: number;
  currency: string;
  status: StripeConnectPayoutStatus;
  arrivalDate: Date | null;
  method: string | null;
  payoutType: string | null;
  description: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  stripeCreatedAt: Date;
  applicationFeeAmountCents: number | null;
  stripeApplicationFeeId: string | null;
  /** Set by Stripe when a failed payout's funds go back to the account balance. */
  failureBalanceTransactionId: string | null;
} | null {
  const stripePayoutId = obj.id?.trim();
  if (!stripePayoutId || !stripePayoutId.startsWith("po_")) return null;
  if (!Number.isInteger(obj.amount)) return null;
  const currency = String(obj.currency ?? "").toLowerCase().trim();
  if (!currency) return null;

  return {
    stripePayoutId,
    amountCents: obj.amount,
    currency: currency.slice(0, 8),
    status: mapStripePayoutStatus(obj.status),
    arrivalDate: unixToDate(obj.arrival_date),
    method: typeof obj.method === "string" ? obj.method.slice(0, 32) : null,
    payoutType: typeof obj.type === "string" ? obj.type.slice(0, 32) : null,
    description: typeof obj.description === "string" ? obj.description.slice(0, 255) : null,
    failureCode: typeof obj.failure_code === "string" ? obj.failure_code.slice(0, 64) : null,
    failureMessage: sanitizePayoutFailureMessage(obj.failure_message),
    stripeCreatedAt: unixToDate(obj.created) ?? new Date(),
    applicationFeeAmountCents: Number.isInteger(obj.application_fee_amount) ? obj.application_fee_amount : null,
    stripeApplicationFeeId: applicationFeeIdFromPayout(obj),
    failureBalanceTransactionId: balanceTransactionIdOf(obj.failure_balance_transaction),
  };
}

function balanceTransactionIdOf(raw: unknown): string | null {
  if (typeof raw === "string") return raw.startsWith("txn_") ? raw.slice(0, 128) : null;
  if (raw && typeof raw === "object" && typeof (raw as { id?: unknown }).id === "string") {
    const id = (raw as { id: string }).id;
    return id.startsWith("txn_") ? id.slice(0, 128) : null;
  }
  return null;
}

export type PayoutReturnDetection = { originalPaidAt: Date | null } | null;

/**
 * A payout that Stripe reported as paid and later as failed was returned by the bank. Stripe only
 * sends payout.paid after the payout reached that status, so both delivery orders mean a return:
 * - stored paid, newer failed (the usual order)
 * - stored failed, older paid arriving late
 * The stored payout row keeps its first terminal status; the return is recorded separately.
 */
export function detectPayoutReturn(args: {
  storedStatus: StripeConnectPayoutStatus;
  storedEventCreated: number;
  storedPaidAt: Date | null;
  incomingStatus: StripeConnectPayoutStatus;
  incomingEventCreated: number;
  /** Seconds a paid → failed event may precede the stored time (live-read reference only, L2). */
  clockAllowanceSec?: number;
}): PayoutReturnDetection {
  const { storedStatus, storedEventCreated, storedPaidAt, incomingStatus, incomingEventCreated } = args;
  const allowance = Math.max(0, args.clockAllowanceSec ?? 0);
  if (
    storedStatus === StripeConnectPayoutStatus.paid &&
    incomingStatus === StripeConnectPayoutStatus.failed &&
    incomingEventCreated + allowance >= storedEventCreated
  ) {
    return { originalPaidAt: storedPaidAt };
  }
  if (
    storedStatus === StripeConnectPayoutStatus.failed &&
    incomingStatus === StripeConnectPayoutStatus.paid &&
    incomingEventCreated > 0 &&
    incomingEventCreated < storedEventCreated
  ) {
    return { originalPaidAt: new Date(incomingEventCreated * 1000) };
  }
  return null;
}

export type HandleConnectPayoutResult = {
  matched: boolean;
  skippedStale?: boolean;
  payoutRowId?: string | null;
  businessId?: string | null;
  employeeId?: string | null;
  reason?: string;
  /** This event recorded a new bank return for the payout (see stripe_payout_returns). */
  returnRecorded?: boolean;
};

type ParsedConnectPayout = NonNullable<ReturnType<typeof parsePayoutObject>>;

/**
 * Provenance written with an applied update (F4). A webhook records itself as the last genuine
 * event. A live read leaves the webhook fields alone and stamps last_api_sync_at instead. A row a
 * live read wrote before R11 keeps that read's time in last_api_sync_at when a webhook replaces it.
 */
export function provenanceOnUpdate(args: {
  source: "webhook" | "api";
  existing: { lastStripeEventId: string | null; lastApiSyncAt: Date | null };
  stored: StoredPayoutTimes;
  eventCreated: number;
  eventType: string;
  eventId: string | null;
  now: Date;
}): {
  lastStripeEventCreated?: number;
  lastStripeEventType?: string;
  lastStripeEventId?: string | null;
  lastApiSyncAt: Date | null;
} {
  const { source, existing, stored, eventCreated, eventType, eventId, now } = args;
  if (source === "api") return { lastApiSyncAt: now };
  return {
    lastStripeEventCreated: eventCreated,
    lastStripeEventType: eventType.slice(0, 64),
    lastStripeEventId: eventId ? eventId.slice(0, 128) : existing.lastStripeEventId,
    lastApiSyncAt: stored.apiObservedAt > 0 ? new Date(stored.apiObservedAt * 1000) : existing.lastApiSyncAt,
  };
}

/** Provenance for a new row. A live read records no webhook time (0), so any genuine event applies. */
export function provenanceOnCreate(args: {
  source: "webhook" | "api";
  eventCreated: number;
  eventType: string;
  eventId: string | null;
  now?: Date;
}): { lastStripeEventCreated: number; lastStripeEventType: string; lastStripeEventId: string | null; lastApiSyncAt: Date | null } {
  const { source, eventCreated, eventType, eventId } = args;
  if (source === "api") {
    return {
      lastStripeEventCreated: 0,
      lastStripeEventType: eventType.slice(0, 64),
      lastStripeEventId: null,
      lastApiSyncAt: args.now ?? new Date(),
    };
  }
  return {
    lastStripeEventCreated: eventCreated,
    lastStripeEventType: eventType.slice(0, 64),
    lastStripeEventId: eventId ? eventId.slice(0, 128) : null,
    lastApiSyncAt: null,
  };
}

/**
 * Persist an attributed Connect payout snapshot (webhook or throttled API sync).
 * Caller must already resolve businessId ↔ stripeAccountId server-side.
 */
async function persistAttributedConnectPayout(args: {
  businessId: string;
  stripeAccountId: string;
  parsed: ParsedConnectPayout;
  eventCreated: number;
  eventType: string;
  eventId: string | null;
  runReconciliation: boolean;
}): Promise<HandleConnectPayoutResult> {
  const {
    businessId,
    stripeAccountId: accountId,
    parsed,
    eventCreated,
    eventType,
    eventId,
    runReconciliation,
  } = args;
  const source = isPayoutApiObservation(eventType) ? "api" : "webhook";

  const persistOnce = async (): Promise<HandleConnectPayoutResult | null> => {
    const now = new Date();
    const existing = await prisma.stripeConnectPayout.findUnique({
      where: { stripePayoutId: parsed.stripePayoutId },
    });

    if (existing) {
      if (eventId && existing.lastStripeEventId === eventId) {
        logPayoutOps("payout_duplicate", {
          payoutSuffix: parsed.stripePayoutId.slice(-8),
          eventType,
        });
      }
      if (existing.businessId !== businessId || existing.stripeAccountId !== accountId) {
        logPayoutOps("payout_attribution_conflict", {
          payoutSuffix: parsed.stripePayoutId.slice(-8),
          accountSuffix: accountSuffix(accountId),
        });
        return { matched: false, reason: "attribution_conflict", payoutRowId: existing.id };
      }

      const stored = storedPayoutTimes(existing);
      const decision = decidePayoutWrite({
        source,
        storedStatus: existing.status,
        stored,
        incomingStatus: parsed.status,
        incomingEventCreated: eventCreated,
      });
      if (!decision.apply) {
        logPayoutOps("payout_stale_event", {
          reason: decision.reason,
          payoutSuffix: parsed.stripePayoutId.slice(-8),
          eventType,
        });
        if (runReconciliation) {
          if (existing.reconciliationStatus !== StripeConnectPayoutReconciliationStatus.complete) {
            await reconcileAfterPersist(existing.id, eventType);
          } else if (eventType === "payout.reconciliation_completed") {
            await reconcileAfterPersist(existing.id, eventType);
          }
        }
        // paid then failed (either delivery order) is a bank return: the row keeps its paid
        // history and the return is recorded separately.
        const returned = detectPayoutReturn({
          storedStatus: existing.status,
          storedEventCreated: payoutReturnReferenceTime(stored),
          storedPaidAt: existing.paidAt,
          incomingStatus: parsed.status,
          incomingEventCreated: eventCreated,
          clockAllowanceSec: payoutReturnClockAllowanceSec(source, stored),
        });
        let returnRecorded = false;
        if (returned) {
          const failed = parsed.status === StripeConnectPayoutStatus.failed ? parsed : null;
          const { recordPayoutReturn } = await import("./payoutReturns.service.js");
          const rec = await recordPayoutReturn({
            payoutKind: "business",
            payoutRowId: existing.id,
            stripePayoutId: existing.stripePayoutId,
            stripeAccountId: existing.stripeAccountId,
            businessId,
            amountCents: existing.amountCents,
            currency: existing.currency,
            originalPaidAt: returned.originalPaidAt,
            returnedAt: failed ? new Date(Math.max(eventCreated, 1) * 1000) : (existing.failedAt ?? now),
            failureCode: failed?.failureCode ?? existing.failureCode,
            failureMessage: failed?.failureMessage ?? existing.failureMessage,
            failureBalanceTransactionId: failed?.failureBalanceTransactionId ?? null,
            stripeEventId: eventId,
            detectedVia: source === "api" ? "api_sync" : "webhook",
          });
          returnRecorded = rec.created;
        }
        return {
          matched: true,
          skippedStale: true,
          payoutRowId: existing.id,
          businessId,
          reason: returned ? "payout_returned" : decision.reason,
          ...(returnRecorded ? { returnRecorded: true } : {}),
        };
      }

      const paidAt =
        parsed.status === StripeConnectPayoutStatus.paid ? (existing.paidAt ?? now) : existing.paidAt;
      const failedAt =
        parsed.status === StripeConnectPayoutStatus.failed ? (existing.failedAt ?? now) : existing.failedAt;
      const canceledAt =
        parsed.status === StripeConnectPayoutStatus.canceled
          ? (existing.canceledAt ?? now)
          : existing.canceledAt;

      const applied = await prisma.stripeConnectPayout.updateMany({
        where: {
          id: existing.id,
          status: existing.status,
          lastStripeEventCreated: existing.lastStripeEventCreated,
          lastApiSyncAt: existing.lastApiSyncAt,
        },
        data: {
          amountCents: parsed.amountCents,
          currency: parsed.currency,
          status: parsed.status,
          arrivalDate: parsed.arrivalDate,
          method: parsed.method,
          payoutType: parsed.payoutType,
          description: parsed.description,
          applicationFeeAmountCents: parsed.applicationFeeAmountCents,
          stripeApplicationFeeId: parsed.stripeApplicationFeeId,
          failureCode:
            parsed.status === StripeConnectPayoutStatus.failed
              ? parsed.failureCode
              : existing.failureCode,
          failureMessage:
            parsed.status === StripeConnectPayoutStatus.failed
              ? parsed.failureMessage
              : existing.failureMessage,
          stripeCreatedAt: parsed.stripeCreatedAt,
          ...provenanceOnUpdate({ source, existing, stored, eventCreated, eventType, eventId, now }),
          paidAt,
          failedAt,
          canceledAt,
        },
      });
      if (applied.count === 0) return null;

      if (afterUpsertHook) await afterUpsertHook();

      logPayoutOps("payout_persisted", {
        businessId,
        payoutSuffix: parsed.stripePayoutId.slice(-8),
        reason: "updated",
        status: parsed.status,
      });
      if (parsed.status === StripeConnectPayoutStatus.failed) {
        logPayoutOps("payout_failed", {
          businessId,
          payoutSuffix: parsed.stripePayoutId.slice(-8),
          failureCode: parsed.failureCode,
        });
      }
      if (parsed.status === StripeConnectPayoutStatus.canceled) {
        logPayoutOps("payout_canceled", {
          businessId,
          payoutSuffix: parsed.stripePayoutId.slice(-8),
        });
      }

      if (runReconciliation) {
        await reconcileAfterPersist(existing.id, eventType);
      }

      return { matched: true, payoutRowId: existing.id, businessId, reason: "updated" };
    }

    const created = await prisma.stripeConnectPayout.create({
      data: {
        businessId,
        stripeAccountId: accountId,
        stripePayoutId: parsed.stripePayoutId,
        amountCents: parsed.amountCents,
        currency: parsed.currency,
        status: parsed.status,
        arrivalDate: parsed.arrivalDate,
        method: parsed.method,
        payoutType: parsed.payoutType,
        description: parsed.description,
        applicationFeeAmountCents: parsed.applicationFeeAmountCents,
        stripeApplicationFeeId: parsed.stripeApplicationFeeId,
        failureCode: parsed.status === StripeConnectPayoutStatus.failed ? parsed.failureCode : null,
        failureMessage: parsed.status === StripeConnectPayoutStatus.failed ? parsed.failureMessage : null,
        stripeCreatedAt: parsed.stripeCreatedAt,
        ...provenanceOnCreate({ source, eventCreated, eventType, eventId, now }),
        paidAt: parsed.status === StripeConnectPayoutStatus.paid ? now : null,
        failedAt: parsed.status === StripeConnectPayoutStatus.failed ? now : null,
        canceledAt: parsed.status === StripeConnectPayoutStatus.canceled ? now : null,
      },
    }).catch((err: unknown) => {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return null;
      throw err;
    });
    if (!created) return null;

    if (afterUpsertHook) await afterUpsertHook();

    logPayoutOps("payout_persisted", {
      businessId,
      payoutSuffix: parsed.stripePayoutId.slice(-8),
      reason: "created",
      status: parsed.status,
    });
    if (parsed.status === StripeConnectPayoutStatus.failed) {
      logPayoutOps("payout_failed", {
        businessId,
        payoutSuffix: parsed.stripePayoutId.slice(-8),
        failureCode: parsed.failureCode,
      });
    }
    if (parsed.status === StripeConnectPayoutStatus.canceled) {
      logPayoutOps("payout_canceled", {
        businessId,
        payoutSuffix: parsed.stripePayoutId.slice(-8),
      });
    }

    if (runReconciliation) {
      await reconcileAfterPersist(created.id, eventType);
    }

    return { matched: true, payoutRowId: created.id, businessId, reason: "created" };
  };

  const result = await runSerializedByKey(`connect-payout:${parsed.stripePayoutId}`, () =>
    retryPayoutWriteOnConflict(persistOnce, parsed.stripePayoutId),
  );
  // Notify only after a write was applied (never for stale or rejected events). Deduplicated
  // per payout and status, so webhook retries and sync reruns cannot notify twice.
  if (result.matched && result.payoutRowId && (!result.skippedStale || result.returnRecorded)) {
    const rowId = result.payoutRowId;
    const returned = result.returnRecorded === true;
    void import("./notifications/payoutNotifications.service.js")
      .then(({ notifyBusinessPayoutChange, notifyBusinessPayoutReturn }) =>
        returned ? notifyBusinessPayoutReturn(rowId) : notifyBusinessPayoutChange(rowId),
      )
      .catch((err) => logServerError("connectPayout.notify", err));
  }
  return result;
}

const PAYOUT_WRITE_CONFLICT_ATTEMPTS = 5;

/**
 * Another instance changed (or created) the payout row between our read and write; re-read and
 * re-decide so an older event can never overwrite a newer snapshot.
 */
export async function retryPayoutWriteOnConflict<T>(
  persistOnce: () => Promise<T | null>,
  stripePayoutId: string,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const result = await persistOnce();
    if (result !== null) return result;
    if (attempt >= PAYOUT_WRITE_CONFLICT_ATTEMPTS) {
      throw new Error(`payout write conflict persisted for payout ...${stripePayoutId.slice(-8)}`);
    }
  }
}

/** Persist a Stripe payout object after Instant create (same table as webhooks). */
export async function ingestStripePayoutObjectForBusiness(args: {
  businessId: string;
  stripeAccountId: string;
  payout: Stripe.Payout;
  eventType?: string;
  eventId?: string | null;
}): Promise<HandleConnectPayoutResult> {
  const parsed = parsePayoutObject(args.payout);
  if (!parsed) {
    return { matched: false, reason: "invalid_payout_object" };
  }
  return persistAttributedConnectPayout({
    businessId: args.businessId,
    stripeAccountId: args.stripeAccountId,
    parsed,
    eventCreated: Math.floor(Date.now() / 1000),
    eventType: args.eventType ?? "payout.api_create",
    eventId: args.eventId ?? null,
    runReconciliation: false,
  });
}

export function invalidateConnectPayoutListSyncThrottle(businessId: string): void {
  lastConnectPayoutSyncAtByBusiness.delete(businessId);
}

/**
 * Persist a verified Stripe payout event. Attribution is event.account only.
 */
export async function handleConnectPayoutEvent(event: Stripe.Event): Promise<HandleConnectPayoutResult> {
  if (!isConnectPayoutEventType(event.type)) {
    return { matched: false, reason: "ignored_type" };
  }

  const accountId =
    typeof event.account === "string" && event.account.trim().startsWith("acct_")
      ? event.account.trim()
      : null;
  if (!accountId) {
    logPayoutOps("payout_received", { eventType: event.type, reason: "missing_event_account" });
    console.info("[stripe.connectPayout] unmatched_missing_account", {
      eventType: event.type,
      eventId: event.id,
    });
    return { matched: false, reason: "missing_event_account" };
  }

  const parsed = parsePayoutObject(event.data.object as Stripe.Payout);
  if (!parsed) {
    console.warn("[stripe.connectPayout] invalid_payout_object", {
      eventType: event.type,
      eventId: event.id,
      accountSuffix: accountSuffix(accountId),
    });
    return { matched: false, reason: "invalid_payout_object" };
  }

  logPayoutOps("payout_received", {
    eventType: event.type,
    payoutSuffix: parsed.stripePayoutId.slice(-8),
    accountSuffix: accountSuffix(accountId),
    status: parsed.status,
  });

  const businesses = await prisma.business.findMany({
    where: { stripeAccountId: accountId },
    select: { id: true, stripeAccountId: true },
  });

  if (businesses.length > 1) {
    console.error("[stripe.connectPayout] account_id_collision", {
      accountSuffix: accountSuffix(accountId),
      eventType: event.type,
      matchCount: businesses.length,
    });
    return { matched: false, reason: "ambiguous_account" };
  }

  const attribution = await attributeStripeConnectAccount(accountId);
  if (attribution.kind === "collision") {
    console.error("[stripe.connectPayout] account_id_collision", {
      accountSuffix: accountSuffix(accountId),
      eventType: event.type,
    });
    return { matched: false, reason: "ambiguous_account" };
  }

  if (attribution.kind === "employee") {
    const { persistEmployeeConnectPayout } = await import("./employeeStripePayout.service.js");
    const persisted = await persistEmployeeConnectPayout({
      employeeId: attribution.employeeId,
      stripeAccountId: accountId,
      parsed,
      eventCreated: typeof event.created === "number" && event.created > 0 ? event.created : 0,
      eventType: event.type,
      eventId: event.id,
    });
    return {
      ...persisted,
      reason: persisted.reason ?? "employee_payout",
    };
  }

  if (businesses.length !== 1 || attribution.kind !== "business") {
    console.info("[stripe.connectPayout] unmatched_account", {
      accountSuffix: accountSuffix(accountId),
      matchCount: businesses.length,
      eventType: event.type,
    });
    return { matched: false, reason: businesses.length === 0 ? "unknown_account" : "ambiguous_account" };
  }

  const business = businesses[0]!;
  const eventCreated = typeof event.created === "number" && event.created > 0 ? event.created : 0;

  return persistAttributedConnectPayout({
    businessId: business.id,
    stripeAccountId: accountId,
    parsed,
    eventCreated,
    eventType: event.type,
    eventId: event.id,
    runReconciliation: true,
  });
}

export type SyncConnectPayoutsResult = {
  synced: number;
  skipped: boolean;
  reason?: string;
};

/**
 * Pull recent payouts from the business's connected Stripe account and upsert
 * observation rows. Uses Business.stripeAccountId only (never client-supplied).
 * Does not initiate payouts. Balance-line recon remains webhook/tick driven.
 */
export async function syncConnectPayoutsFromStripeForBusiness(
  businessId: string,
  opts?: { force?: boolean },
): Promise<SyncConnectPayoutsResult> {
  return runSerializedByKey(`connect-payout-sync:${businessId}`, async () => {
    const now = Date.now();
    const last = lastConnectPayoutSyncAtByBusiness.get(businessId) ?? 0;
    if (!opts?.force && now - last < CONNECT_PAYOUT_LIST_SYNC_TTL_MS) {
      return { synced: 0, skipped: true, reason: "throttled" };
    }

    const biz = await prisma.business.findUnique({
      where: { id: businessId },
      select: { stripeAccountId: true },
    });
    const accountId = biz?.stripeAccountId?.trim() ?? "";
    if (!accountId.startsWith("acct_")) {
      return { synced: 0, skipped: true, reason: "no_connect_account" };
    }

    lastConnectPayoutSyncAtByBusiness.set(businessId, now);

    let startingAfter: string | undefined;
    let synced = 0;
    const eventCreated = Math.floor(Date.now() / 1000);

    try {
      for (let page = 0; page < CONNECT_PAYOUT_SYNC_MAX_PAGES; page++) {
        const result = await listConnectPayoutsFromStripe(accountId, {
          startingAfter,
          limit: CONNECT_PAYOUT_SYNC_PAGE_SIZE,
        });
        if (!result) {
          logPayoutOps("payout_api_sync_failed", {
            businessId,
            accountSuffix: accountSuffix(accountId),
            reason: "list_returned_null",
          });
          return { synced, skipped: false, reason: "stripe_error" };
        }

        for (const payout of result.data) {
          const parsed = parsePayoutObject(payout);
          if (!parsed) continue;
          const persist = await persistAttributedConnectPayout({
            businessId,
            stripeAccountId: accountId,
            parsed,
            eventCreated,
            eventType: "payout.api_sync",
            eventId: `api_sync:${parsed.stripePayoutId}:${parsed.status}`,
            runReconciliation: false,
          });
          if (persist.matched && !persist.skippedStale) synced += 1;
          else if (persist.matched) synced += 1;
        }

        if (!result.hasMore || result.data.length === 0) break;
        startingAfter = result.data[result.data.length - 1]!.id;
      }
    } catch (err) {
      logServerError("stripe.connectPayout.api_sync", err, { businessId });
      return { synced, skipped: false, reason: "stripe_error" };
    }

    logPayoutOps("payout_api_sync", {
      businessId,
      accountSuffix: accountSuffix(accountId),
      synced,
    });
    return { synced, skipped: false, reason: "ok" };
  });
}

/**
 * Resume pending/partial/failed balance-line recon for this business only.
 * Does not list Stripe payouts. Does not initiate payouts. Throttled like API sync.
 */
async function maybeTickPayoutReconciliationForBusiness(businessId: string): Promise<void> {
  const now = Date.now();
  const last = lastConnectPayoutReconAtByBusiness.get(businessId) ?? 0;
  if (now - last < CONNECT_PAYOUT_RECON_LIST_TTL_MS) return;
  lastConnectPayoutReconAtByBusiness.set(businessId, now);
  try {
    await tickConnectPayoutReconciliation({
      businessId,
      limit: CONNECT_PAYOUT_RECON_LIST_LIMIT,
      maxPages: RECON_MAX_PAGES_WEBHOOK,
    });
  } catch (err) {
    logServerError("stripe.connectPayout.list_recon_tick", err, { businessId });
  }
}

const payoutListSelect = {
  id: true,
  stripePayoutId: true,
  businessId: true,
  stripeAccountId: true,
  amountCents: true,
  currency: true,
  status: true,
  arrivalDate: true,
  method: true,
  payoutType: true,
  description: true,
  failureCode: true,
  failureMessage: true,
  stripeCreatedAt: true,
  createdAt: true,
  paidAt: true,
  failedAt: true,
  canceledAt: true,
  reconciliationStatus: true,
  reconciliationLastError: true,
  applicationFeeAmountCents: true,
  stripeApplicationFeeId: true,
  _count: { select: { balanceLines: true } },
} as const;

export type BusinessPayoutListFilters = {
  take?: number;
  skip?: number;
  q?: string;
  status?: string;
  method?: string;
};

function businessPayoutListWhere(
  businessId: string,
  opts?: Pick<BusinessPayoutListFilters, "q" | "status" | "method">,
): Prisma.StripeConnectPayoutWhereInput {
  const and: Prisma.StripeConnectPayoutWhereInput[] = [{ businessId }];
  const statusRaw = opts?.status?.trim().toLowerCase();
  if (statusRaw && statusRaw !== "all") {
    const mapped = mapStripePayoutStatus(statusRaw);
    if (mapped !== StripeConnectPayoutStatus.unknown || statusRaw === "unknown") {
      and.push({ status: mapped });
    }
  }
  const methodRaw = opts?.method?.trim().toLowerCase();
  if (methodRaw === "instant" || methodRaw === "standard") {
    and.push({ method: methodRaw });
  }
  const q = opts?.q?.trim().slice(0, 64);
  if (q) {
    and.push({
      OR: [
        { id: { contains: q, mode: "insensitive" } },
        { stripePayoutId: { contains: q, mode: "insensitive" } },
        { description: { contains: q, mode: "insensitive" } },
      ],
    });
  }
  return { AND: and };
}

const businessBackgroundSyncs = new Set<Promise<void>>();

/** Tests: wait until background payout syncs started by list/summary reads have finished. */
export async function __waitForBusinessPayoutBackgroundSyncsForTests(): Promise<void> {
  while (businessBackgroundSyncs.size > 0) {
    await Promise.allSettled([...businessBackgroundSyncs]);
  }
}

/**
 * R11: business payout history and summary are read from the webhook mirror. The live Stripe sync
 * runs before the read only when the mirror cannot be trusted for this business: it is empty, a
 * payout is still in flight well past its arrival date, or recent payout webhooks failed. Otherwise
 * the same throttled sync runs in the background as a safety net and never delays the response.
 */
export async function syncBusinessPayoutMirrorForRead(
  businessId: string,
  now: Date = new Date(),
): Promise<{ existingCount: number; inline: boolean; sync: SyncConnectPayoutsResult | null }> {
  const [existingCount, overdue, unhealthy] = await Promise.all([
    prisma.stripeConnectPayout.count({ where: { businessId } }),
    prisma.stripeConnectPayout.count({
      where: { businessId, ...overdueInFlightPayoutWhere(new Date(now.getTime() - PAYOUT_MIRROR_OVERDUE_GRACE_MS)) },
    }),
    hasRecentPayoutWebhookProblems(now),
  ]);
  if (existingCount === 0 || overdue > 0 || unhealthy) {
    const sync = await syncConnectPayoutsFromStripeForBusiness(businessId, { force: existingCount === 0 });
    return { existingCount, inline: true, sync };
  }
  const p = syncConnectPayoutsFromStripeForBusiness(businessId).then(
    () => undefined,
    (err) => logServerError("stripe.connectPayout.background_sync", err, { businessId }),
  );
  businessBackgroundSyncs.add(p);
  void p.finally(() => businessBackgroundSyncs.delete(p));
  return { existingCount, inline: false, sync: null };
}

export type BusinessPayoutSummaryDto = {
  currency: string;
  mixedCurrency: boolean;
  totalCount: number;
  pendingCount: number;
  pendingAmountCents: number;
  inTransitCount: number;
  completedCount: number;
  completedAmountCents: number;
  failedCount: number;
  failedAmountCents: number;
  canceledCount: number;
  /** Everything Stripe sent to the bank, including payouts the bank later returned. */
  totalAmountSentCents: number;
  /** Paid payouts the bank returned (excluded from completed). */
  returnedCount: number;
  returnedAmountCents: number;
};

/**
 * Stripe-synced StripeConnectPayout aggregates for this business only.
 * Totals are server-side sums of stored Stripe payout amounts (integer cents).
 * Does not convert FX. Does not include CareTip transfers or employee bank payouts.
 */
export async function summarizePayoutsForBusiness(businessId: string): Promise<BusinessPayoutSummaryDto> {
  await syncBusinessPayoutMirrorForRead(businessId);

  const groups = await prisma.stripeConnectPayout.groupBy({
    by: ["status", "currency"],
    where: { businessId },
    _sum: { amountCents: true },
    _count: { _all: true },
  });

  const currencies = [...new Set(groups.map((g) => g.currency.toLowerCase()))];
  const currency = currencies.includes("eur") ? "eur" : (currencies[0] ?? "eur");
  const mixedCurrency = currencies.length > 1;
  const inCurrency = groups.filter((g) => g.currency.toLowerCase() === currency);

  const empty: BusinessPayoutSummaryDto = {
    currency,
    mixedCurrency,
    totalCount: 0,
    pendingCount: 0,
    pendingAmountCents: 0,
    inTransitCount: 0,
    completedCount: 0,
    completedAmountCents: 0,
    failedCount: 0,
    failedAmountCents: 0,
    canceledCount: 0,
    totalAmountSentCents: 0,
    returnedCount: 0,
    returnedAmountCents: 0,
  };

  const summary = inCurrency.reduce((acc, g) => {
    const count = g._count._all;
    const amount = g._sum.amountCents ?? 0;
    acc.totalCount += count;
    if (g.status === StripeConnectPayoutStatus.pending) {
      acc.pendingCount += count;
      acc.pendingAmountCents += amount;
    } else if (g.status === StripeConnectPayoutStatus.in_transit) {
      acc.inTransitCount += count;
      acc.pendingCount += count;
      acc.pendingAmountCents += amount;
    } else if (g.status === StripeConnectPayoutStatus.paid) {
      acc.completedCount += count;
      acc.completedAmountCents += amount;
      acc.totalAmountSentCents += amount;
    } else if (g.status === StripeConnectPayoutStatus.failed) {
      acc.failedCount += count;
      acc.failedAmountCents += amount;
    } else if (g.status === StripeConnectPayoutStatus.canceled) {
      acc.canceledCount += count;
    }
    return acc;
  }, empty);

  // A payout the bank returned keeps status `paid` for history but is not money the business has
  // received. Same rule as platform payout analytics: completed = paid and not returned.
  const { returnedPaidBusinessPayoutTotals } = await import("./payoutReturns.service.js");
  const returned = (await returnedPaidBusinessPayoutTotals(businessId)).get(currency);
  if (returned) {
    summary.returnedCount = returned.count;
    summary.returnedAmountCents = returned.amountCents;
    summary.completedCount = Math.max(0, summary.completedCount - returned.count);
    summary.completedAmountCents = Math.max(0, summary.completedAmountCents - returned.amountCents);
  }
  return summary;
}

export async function listPayoutsForBusiness(
  businessId: string,
  opts?: BusinessPayoutListFilters,
): Promise<{ items: ConnectPayoutDto[]; total: number }> {
  const take = Math.min(Math.max(opts?.take ?? 50, 1), 100);
  const skip = Math.max(opts?.skip ?? 0, 0);
  const where = businessPayoutListWhere(businessId, opts);

  const { existingCount, sync } = await syncBusinessPayoutMirrorForRead(businessId);
  if (existingCount === 0 && sync?.reason === "stripe_error") {
    throw new Error("Unable to synchronize payouts from Stripe. Please try again.");
  }

  await maybeTickPayoutReconciliationForBusiness(businessId);

  const [total, rows] = await Promise.all([
    prisma.stripeConnectPayout.count({ where }),
    prisma.stripeConnectPayout.findMany({
      where,
      orderBy: { stripeCreatedAt: "desc" },
      take,
      skip,
      select: payoutListSelect,
    }),
  ]);

  const items = rows.map((row) => {
    const dto = toPayoutDto(row, false);
    assertSafeDto(dto);
    return dto;
  });
  return { items: await withPayoutReturns(items), total };
}

/** Mark payouts the bank returned, without changing their stored paid status. */
async function withPayoutReturns<T extends ConnectPayoutDto>(dtos: T[]): Promise<T[]> {
  const { payoutReturnsByRowId } = await import("./payoutReturns.service.js");
  const returns = await payoutReturnsByRowId("business", dtos.map((d) => d.id));
  return dtos.map((d) => {
    const r = returns.get(d.id);
    return { ...d, returnedAt: r?.returnedAt ?? null, returnFailureCode: r?.failureCode ?? null };
  });
}

export async function getPayoutForBusiness(
  businessId: string,
  payoutId: string,
): Promise<ConnectPayoutDto | null> {
  const existing = await prisma.stripeConnectPayout.findFirst({
    where: { id: payoutId, businessId },
    select: { id: true, reconciliationStatus: true },
  });
  if (!existing) return null;

  if (existing.reconciliationStatus !== StripeConnectPayoutReconciliationStatus.complete) {
    try {
      await reconcileConnectPayoutBalanceLines(existing.id, { maxPages: 10 });
    } catch (err) {
      logServerError("stripe.connectPayout.detail_recon", err, { businessId, payoutId });
    }
  }

  const row = await prisma.stripeConnectPayout.findFirst({
    where: { id: payoutId, businessId },
    include: { balanceLines: { orderBy: { createdAtStripe: "desc" } } },
  });
  if (!row) return null;
  const dto = toPayoutDto(
    {
      ...row,
      _count: { balanceLines: row.balanceLines.length },
    },
    true,
  );
  assertSafeDto(dto);
  const { enrichBusinessConnectPayoutDto } = await import("./connectPayoutDisplayEnrichment.service.js");
  const [withReturn] = await withPayoutReturns([dto]);
  return enrichBusinessConnectPayoutDto(withReturn, {
    businessId: row.businessId,
    stripeAccountId: row.stripeAccountId,
    stripePayoutId: row.stripePayoutId,
  });
}

export type PlatformConnectPayoutListQuery = {
  businessId?: string;
  status?: string;
  reconciliationStatus?: string;
  currency?: string;
  method?: string;
  createdFrom?: string;
  createdTo?: string;
  q?: string;
};

export function buildPlatformConnectPayoutListWhere(
  opts?: PlatformConnectPayoutListQuery,
): Prisma.StripeConnectPayoutWhereInput {
  const and: Prisma.StripeConnectPayoutWhereInput[] = [];
  if (opts?.businessId?.trim()) {
    and.push({ businessId: opts.businessId.trim() });
  }
  const statusRaw = opts?.status?.trim().toLowerCase();
  if (statusRaw && statusRaw !== "all") {
    const mapped = mapStripePayoutStatus(statusRaw);
    if (mapped !== StripeConnectPayoutStatus.unknown || statusRaw === "unknown") {
      and.push({ status: mapped });
    }
  }
  const reconWhere = reconStatusEligibleWhere(opts?.reconciliationStatus);
  if (reconWhere) and.push(reconWhere);
  const methodRaw = opts?.method?.trim().toLowerCase();
  if (methodRaw === "instant" || methodRaw === "standard") {
    and.push({ method: methodRaw });
  } else if (methodRaw === "unknown") {
    and.push({ OR: [{ method: null }, { method: "" }] });
  } else if (methodRaw === "not_instant") {
    and.push({ OR: [{ method: null }, { method: "" }, { method: { not: "instant" } }] });
  }
  const currency = opts?.currency?.trim().toLowerCase();
  if (currency) {
    and.push({ currency });
  }
  const from = opts?.createdFrom?.trim();
  if (from) {
    const d = new Date(from);
    if (!Number.isNaN(d.getTime())) and.push({ stripeCreatedAt: { gte: d } });
  }
  const to = opts?.createdTo?.trim();
  if (to) {
    const d = new Date(to);
    if (!Number.isNaN(d.getTime())) and.push({ stripeCreatedAt: { lte: d } });
  }
  const q = opts?.q?.trim();
  if (q) {
    const idOr: Prisma.StripeConnectPayoutWhereInput[] = [
      { business: { name: { contains: q, mode: "insensitive" } } },
      { id: { contains: q, mode: "insensitive" } },
      { stripePayoutId: { contains: q, mode: "insensitive" } },
    ];
    if (q.length >= 4) {
      idOr.push({ stripeAccountId: { endsWith: q } });
    }
    and.push({ OR: idOr });
  }

  return and.length ? { AND: and } : {};
}

export async function listPlatformConnectPayouts(opts?: PlatformConnectPayoutListQuery & {
  take?: number;
  skip?: number;
}): Promise<{ items: PlatformConnectPayoutDto[]; total: number }> {
  const take = Math.min(Math.max(opts?.take ?? 50, 1), 100);
  const skip = Math.max(opts?.skip ?? 0, 0);

  const where = buildPlatformConnectPayoutListWhere(opts);

  const [total, rows] = await Promise.all([
    prisma.stripeConnectPayout.count({ where }),
    prisma.stripeConnectPayout.findMany({
      where,
      orderBy: { stripeCreatedAt: "desc" },
      take,
      skip,
      select: {
        ...payoutListSelect,
        business: { select: { name: true } },
      },
    }),
  ]);

  const items = rows.map((row) => {
    const dto: PlatformConnectPayoutDto = {
      ...toPayoutDto(row, false),
      businessId: row.businessId,
      businessName: row.business.name,
      stripeAccountSuffix: accountSuffix(row.stripeAccountId),
      stripeDashboardAccountUrl: null,
      stripeDashboardPayoutUrl: null,
    };
    assertSafeDto(dto);
    return dto;
  });
  return { items: await withPayoutReturns(items), total };
}

export async function getPlatformConnectPayout(payoutId: string): Promise<PlatformConnectPayoutDto | null> {
  const existing = await prisma.stripeConnectPayout.findFirst({
    where: { id: payoutId },
    select: { id: true, reconciliationStatus: true },
  });
  if (!existing) return null;

  if (existing.reconciliationStatus !== StripeConnectPayoutReconciliationStatus.complete) {
    try {
      await reconcileConnectPayoutBalanceLines(existing.id, { maxPages: 10 });
    } catch (err) {
      logServerError("stripe.connectPayout.platform_detail_recon", err, { payoutId });
    }
  }

  const row = await prisma.stripeConnectPayout.findFirst({
    where: { id: payoutId },
    include: {
      business: { select: { name: true } },
      balanceLines: { orderBy: { createdAtStripe: "desc" } },
    },
  });
  if (!row) return null;

  const instantReq = row.stripePayoutId
    ? await prisma.stripeConnectInstantPayoutRequest.findFirst({
        where: { stripePayoutId: row.stripePayoutId, businessId: row.businessId, status: "submitted" },
        select: { amountCents: true },
      })
    : null;

  const dash = stripeDashboardUrls(row.stripeAccountId, row.stripePayoutId);
  const dto: PlatformConnectPayoutDto = {
    ...toPayoutDto(
      {
        ...row,
        instantRequestAmountCents: instantReq?.amountCents ?? null,
        _count: { balanceLines: row.balanceLines.length },
      },
      true,
    ),
    businessId: row.businessId,
    businessName: row.business.name,
    stripeAccountSuffix: accountSuffix(row.stripeAccountId),
    stripeDashboardAccountUrl: dash.stripeDashboardAccountUrl,
    stripeDashboardPayoutUrl: dash.stripeDashboardPayoutUrl,
  };
  assertSafeDto(dto);
  const [withReturn] = await withPayoutReturns([dto]);
  return withReturn;
}

export async function retryPlatformConnectPayoutReconciliation(
  payoutId: string,
): Promise<{ ok: boolean; status: StripeConnectPayoutReconciliationStatus; reason: string } | null> {
  const existing = await prisma.stripeConnectPayout.findFirst({
    where: { id: payoutId },
    select: { id: true },
  });
  if (!existing) return null;
  const recon = await reconcileConnectPayoutBalanceLines(existing.id, { maxPages: RECON_MAX_PAGES_TICK });
  return { ok: recon.status === StripeConnectPayoutReconciliationStatus.complete, status: recon.status, reason: recon.reason };
}

export const __test = {
  shouldApplyPayoutEvent,
  mapStripePayoutStatus,
  sanitizePayoutFailureMessage,
  payoutCentsToEur,
};
