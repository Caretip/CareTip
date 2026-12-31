/**
 * Guest tip Checkout and PaymentIntent success handlers.
 *
 * Venue Connect gate: assertBusinessReadyForConnectTipDestination
 * Destination ownership: assertPaymentIntentDestinationMatchesBusiness
 * (both applied through resolveTipCheckoutRouting / assertPaidTipConnectInvariants).
 */
import Stripe from "stripe";
import { createHash } from "node:crypto";
import { recordStripeResponse } from "../lib/requestTiming.js";
import { emitNewTip } from "../socket/emitTip.js";
import { prisma } from "../prisma.js";
import { businessUtcRangeForTimeframe, sanitizeIanaTimezone } from "../utils/businessTime.js";
import { assertTipAmountInRangeEur } from "../constants/tipAmountLimits.js";
import { captureServerException } from "../instrument/sentry.js";
import { logServerError } from "../utils/httpErrors.js";
import { calculateTipPlatformFeeCents } from "../config/fees.js";
import { resolveCheckoutFrontendBaseUrl } from "../config/frontendUrl.js";
import {
  assertEmployeeEligibleForTipPayment,
  logTipPaymentEligibilityBlocked,
  TipPaymentEligibilityError,
} from "./tipPaymentEligibility.service.js";
import {
  CONNECT_LIVE_ACCOUNT_NOT_CAPABLE_CODE,
  CONNECT_PAYMENT_INVARIANT_CODE,
  CONNECT_TIP_UNAVAILABLE_MSG,
  destinationAccountIdFromPaymentIntent,
} from "./connectTipDestination.service.js";
import {
  isConnectCapabilityReady,
  retrieveConnectCapabilitySnapshot,
} from "./stripeConnect.service.js";
import {
  assertPaidTipConnectInvariants,
  destinationTransferIdFromPaymentIntent,
  resolveTipCheckoutRouting,
  stripeChargeIdFromPaymentIntent,
  type PaidTipConnectSnapshot,
} from "./employeeTipRouting.service.js";
import { createEmployeeTipPayableForSuccessfulTip } from "./employeeTipPayable.service.js";
import { recordCheckoutFunnelEvent } from "./checkoutFunnelMetrics.service.js";
import { QR_FUNNEL_EVENT_TYPES, recordQrFunnelEvent } from "./qr/qrFunnelEvent.service.js";
import { allocateTipReceiptNumber } from "./tipReceipt.service.js";
import {
  normalizeGuestEmail,
  scheduleTipGuestConfirmationEmailForCheckoutSession,
  scheduleTipGuestConfirmationEmailForPaymentIntent,
} from "./tipGuestConfirmationEmail.service.js";
import {
  schedulePaymentFailedAfterPendingUpdate,
  schedulePaymentRefundedProjection,
} from "./activity/paymentActivity.projection.js";

let stripeSingleton: Stripe | null = null;

/** True when server has a secret key — safe to call at runtime; does not construct Stripe. */
export function isStripeConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY?.trim());
}

/** Lazy init — never `new Stripe("")` at module load (crashes on Render if env missing). */
export function getStripeClient(): Stripe {
  return getStripe();
}

function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key) {
    throw new Error("Stripe payment processing is not configured (set STRIPE_SECRET_KEY on the server)");
  }
  // A test process must never hold a live key, however one reached it.
  if (key.startsWith("sk_live_") && (process.env.NODE_ENV === "test" || process.env.CARETIP_TEST_ISOLATION === "1")) {
    throw new Error("Refusing a live Stripe key in a test environment");
  }
  if (!stripeSingleton) {
    stripeSingleton = new Stripe(key);
    // Per-call duration for timed requests (no-op outside them). See lib/requestTiming.ts.
    stripeSingleton.on("response", recordStripeResponse);
  }
  return stripeSingleton;
}

type CheckoutSessionsCreateFn = (
  params: Stripe.Checkout.SessionCreateParams,
  options?: Stripe.RequestOptions,
) => Promise<Stripe.Checkout.Session>;

let checkoutSessionsCreateFnForTests: CheckoutSessionsCreateFn | null = null;

/** Test seam — mocked Checkout create. Production always uses Stripe. */
export function __setCheckoutSessionsCreateFnForTests(fn: CheckoutSessionsCreateFn | null): void {
  checkoutSessionsCreateFnForTests = fn;
}

type RefundsCreateFn = (
  params: Stripe.RefundCreateParams,
  options?: Stripe.RequestOptions,
) => Promise<Stripe.Refund>;

let refundsCreateFnForTests: RefundsCreateFn | null = null;

/** Test seam — mocked eligibility refunds. Production always uses Stripe. */
export function __setRefundsCreateFnForTests(fn: RefundsCreateFn | null): void {
  refundsCreateFnForTests = fn;
}

type PaymentIntentsRetrieveFn = (id: string) => Promise<Stripe.PaymentIntent>;
let paymentIntentsRetrieveFnForTests: PaymentIntentsRetrieveFn | null = null;

/** Test seam — mocked PaymentIntent retrieve for webhook destination/amount asserts. */
export function __setPaymentIntentsRetrieveFnForTests(fn: PaymentIntentsRetrieveFn | null): void {
  paymentIntentsRetrieveFnForTests = fn;
}

type ConnectedAccountRetrieveFn = (id: string) => Promise<{
  id: string;
  charges_enabled?: boolean | null;
  payouts_enabled?: boolean | null;
  requirements?: { disabled_reason?: string | null } | null;
}>;
let connectedAccountRetrieveFnForTests: ConnectedAccountRetrieveFn | null = null;

/** Test seam — mocked Connect accounts.retrieve on the Checkout success webhook only. */
export function __setConnectedAccountRetrieveFnForTests(fn: ConnectedAccountRetrieveFn | null): void {
  connectedAccountRetrieveFnForTests = fn;
}

async function createCheckoutSession(
  params: Stripe.Checkout.SessionCreateParams,
  options?: Stripe.RequestOptions,
): Promise<Stripe.Checkout.Session> {
  if (checkoutSessionsCreateFnForTests) {
    return checkoutSessionsCreateFnForTests(params, options);
  }
  return getStripe().checkout.sessions.create(params, options);
}

/** Platform billing checkout — honors __setCheckoutSessionsCreateFnForTests in integration tests. */
export async function createStripeBillingCheckoutSession(
  params: Stripe.Checkout.SessionCreateParams,
  options?: Stripe.RequestOptions,
): Promise<Stripe.Checkout.Session> {
  return createCheckoutSession(params, options);
}

async function retrievePaymentIntentForWebhook(
  paymentIntentId: string,
  expanded: Stripe.PaymentIntent | null,
): Promise<Stripe.PaymentIntent> {
  if (expanded && expanded.id === paymentIntentId) {
    return expanded;
  }
  if (paymentIntentsRetrieveFnForTests) {
    return paymentIntentsRetrieveFnForTests(paymentIntentId);
  }
  return getStripe().paymentIntents.retrieve(paymentIntentId, {
    expand: ["latest_charge"],
  });
}

/** Authoritative PaymentIntent (latest_charge expanded). Honors the PaymentIntent test seam. */
export async function retrievePaymentIntentAuthoritative(paymentIntentId: string): Promise<Stripe.PaymentIntent> {
  return retrievePaymentIntentForWebhook(paymentIntentId, null);
}

/**
 * Refund flags for a tip PaymentIntent. Destination charges transfer the full amount then take
 * application_fee_amount on that transfer; Stripe requires reverse_transfer when refunding that fee.
 */
export function tipRefundDestinationFlags(
  pi: Stripe.PaymentIntent,
): Pick<Stripe.RefundCreateParams, "refund_application_fee" | "reverse_transfer"> {
  return destinationAccountIdFromPaymentIntent(pi)
    ? { refund_application_fee: true, reverse_transfer: true }
    : {};
}

/** Refund create used by durable refund operations. Honors the refunds test seam. */
export async function createStripeRefund(
  params: Stripe.RefundCreateParams,
  options: Stripe.RequestOptions,
): Promise<Stripe.Refund> {
  return refundsCreateFnForTests
    ? refundsCreateFnForTests(params, options)
    : getStripe().refunds.create(params, options);
}

type RefundsListFn = (paymentIntentId: string) => Promise<Stripe.Refund[]>;
let refundsListFnForTests: RefundsListFn | null = null;

/** Test seam — mocked refunds.list for refund-operation recovery. */
export function __setRefundsListFnForTests(fn: RefundsListFn | null): void {
  refundsListFnForTests = fn;
}

export async function listStripeRefundsForPaymentIntent(paymentIntentId: string): Promise<Stripe.Refund[]> {
  if (refundsListFnForTests) return refundsListFnForTests(paymentIntentId);
  const page = await getStripe().refunds.list({ payment_intent: paymentIntentId, limit: 100 });
  return page.data;
}

export type ApplicationFeeEvidence =
  | {
      kind: "stripe";
      applicationFeeId: string;
      /** ApplicationFee.amount — the fee Stripe collected. */
      feeAmountCents: number;
      /** ApplicationFee.amount_refunded — cumulative, authoritative, all refunds of this fee. */
      feeRefundedCents: number;
      currency: string;
    }
  /** Stripe was read and the charge has no application fee (nothing of CareTip's to refund). */
  | { kind: "no_application_fee" }
  /** Stripe could not be read; never treated as zero. */
  | { kind: "unavailable"; reason: string; transient: boolean };

type ApplicationFeeEvidenceFn = (args: { chargeId: string | null; paymentIntentId: string }) => Promise<ApplicationFeeEvidence>;
let applicationFeeEvidenceFnForTests: ApplicationFeeEvidenceFn | null = null;

/** Test seam — mocked application-fee evidence for partial-refund allocation. */
export function __setApplicationFeeEvidenceFnForTests(fn: ApplicationFeeEvidenceFn | null): void {
  applicationFeeEvidenceFnForTests = fn;
}

/**
 * Authoritative application-fee refund state for a destination-charge tip (partial-refund policy).
 * Reads the Charge (from the payable's charge id, else the PaymentIntent's latest charge) with its
 * ApplicationFee expanded. `amount_refunded` is cumulative, so no list pagination is needed and the
 * result does not depend on the order refunds arrive in. A FeeRefund does not reference the guest
 * Refund it belongs to (Stripe API 2025-02-24.acacia), so per-refund attribution is not attempted.
 * Never throws: failures come back as `unavailable` and the caller keeps the previous allocation.
 */
export async function retrieveApplicationFeeEvidence(args: {
  chargeId: string | null;
  paymentIntentId: string;
}): Promise<ApplicationFeeEvidence> {
  if (applicationFeeEvidenceFnForTests) return applicationFeeEvidenceFnForTests(args);
  const opts = { timeout: 10_000, maxNetworkRetries: 1 } as const;
  try {
    const stripe = getStripe();
    let chargeId = args.chargeId?.startsWith("ch_") ? args.chargeId : null;
    if (!chargeId) {
      const pi = await stripe.paymentIntents.retrieve(args.paymentIntentId, {}, opts);
      const lc = pi.latest_charge;
      chargeId = typeof lc === "string" ? lc : lc?.id ?? null;
      if (!chargeId) return { kind: "unavailable", reason: "no_charge_on_payment_intent", transient: false };
    }
    const charge = await stripe.charges.retrieve(chargeId, { expand: ["application_fee"] }, opts);
    const fee = charge.application_fee;
    if (!fee) {
      return charge.application_fee_amount ? { kind: "unavailable", reason: "application_fee_not_expanded", transient: true } : { kind: "no_application_fee" };
    }
    const feeObj = typeof fee === "string" ? await stripe.applicationFees.retrieve(fee, {}, opts) : fee;
    if (!Number.isInteger(feeObj.amount) || !Number.isInteger(feeObj.amount_refunded)) {
      return { kind: "unavailable", reason: "application_fee_amounts_missing", transient: false };
    }
    return {
      kind: "stripe",
      applicationFeeId: feeObj.id,
      feeAmountCents: feeObj.amount,
      feeRefundedCents: feeObj.amount_refunded,
      currency: String(feeObj.currency ?? "").toLowerCase(),
    };
  } catch (err) {
    const e = err as { type?: string; statusCode?: number; message?: string };
    const transient = e?.type === "StripeConnectionError" || e?.type === "StripeAPIError" || e?.type === "StripeRateLimitError" || (typeof e?.statusCode === "number" && e.statusCode >= 500) || !e?.type;
    return { kind: "unavailable", reason: (e?.message ?? "stripe_read_failed").slice(0, 120), transient };
  }
}

type RefundsRetrieveFn = (refundId: string) => Promise<Stripe.Refund>;
let refundsRetrieveFnForTests: RefundsRetrieveFn | null = null;

/** Test seam — mocked refunds.retrieve for the transfer-reversal check. */
export function __setRefundsRetrieveFnForTests(fn: RefundsRetrieveFn | null): void {
  refundsRetrieveFnForTests = fn;
}

/**
 * Authoritative Refund with its transfer reversal expanded (read-only). Used to verify what Stripe
 * actually did to the connected account; a webhook payload is never trusted for that on its own.
 */
export async function retrieveStripeRefundAuthoritative(refundId: string): Promise<Stripe.Refund> {
  if (refundsRetrieveFnForTests) return refundsRetrieveFnForTests(refundId);
  // Runs inside refund webhooks: bounded so a slow Stripe cannot hold the delivery open. A failed
  // read leaves the refund `unverified` and the hourly reconciliation re-checks it.
  return getStripe().refunds.retrieve(
    refundId,
    { expand: ["transfer_reversal"] },
    { timeout: 10_000, maxNetworkRetries: 1 },
  );
}

async function retrieveConnectedAccountForWebhook(stripeAccountId: string): Promise<{
  id: string;
  charges_enabled?: boolean | null;
  payouts_enabled?: boolean | null;
  requirements?: { disabled_reason?: string | null } | null;
}> {
  if (connectedAccountRetrieveFnForTests) {
    return connectedAccountRetrieveFnForTests(stripeAccountId);
  }
  const v1 = await getStripe().accounts.retrieve(stripeAccountId);
  if (
    v1.charges_enabled === true &&
    v1.payouts_enabled === true &&
    !v1.requirements?.disabled_reason
  ) {
    return v1;
  }
  try {
    const live = await retrieveConnectCapabilitySnapshot(stripeAccountId);
    if (live && isConnectCapabilityReady(live)) {
      return {
        id: v1.id,
        charges_enabled: live.chargesEnabled,
        payouts_enabled: live.payoutsEnabled,
        requirements: { disabled_reason: live.disabledReason },
      };
    }
  } catch {
    // Fall through to the V1 object — fail-closed assert below.
  }
  return v1;
}

async function retrieveConnectedRecipientForWebhook(stripeAccountId: string): Promise<{
  id: string;
  payouts_enabled?: boolean | null;
  requirements?: { disabled_reason?: string | null } | null;
}> {
  if (connectedAccountRetrieveFnForTests) {
    return connectedAccountRetrieveFnForTests(stripeAccountId);
  }
  const v1 = await getStripe().accounts.retrieve(stripeAccountId);
  if (v1.payouts_enabled === true && !v1.requirements?.disabled_reason) {
    return v1;
  }
  try {
    const live = await retrieveConnectCapabilitySnapshot(stripeAccountId);
    if (live?.payoutsEnabled) {
      return {
        id: v1.id,
        payouts_enabled: true,
        requirements: { disabled_reason: live.disabledReason },
      };
    }
  } catch {
    // Fail closed in assertLiveRecipientAccountCapable.
  }
  return v1;
}

async function assertCapturedTipConnect(params: {
  paymentIntent: Stripe.PaymentIntent;
  employeeId: string;
  businessId: string;
}): Promise<PaidTipConnectSnapshot> {
  return assertPaidTipConnectInvariants({
    ...params,
    retrieveMerchantAccount: retrieveConnectedAccountForWebhook,
    retrieveRecipientAccount: retrieveConnectedRecipientForWebhook,
    assertMerchantCapable: assertLiveConnectedAccountCapable,
  });
}

function assertLiveConnectedAccountCapable(account: {
  id: string;
  charges_enabled?: boolean | null;
  payouts_enabled?: boolean | null;
  requirements?: { disabled_reason?: string | null } | null;
}, expectedAccountId: string): void {
  if (account.id !== expectedAccountId) {
    console.warn("[stripe.connect.live_retrieve]", {
      reason: "ACCOUNT_ID_MISMATCH",
      expectedSuffix: expectedAccountId.slice(-8),
      actualSuffix: account.id.slice(-8),
    });
    throw new TipPaymentEligibilityError(CONNECT_TIP_UNAVAILABLE_MSG, CONNECT_LIVE_ACCOUNT_NOT_CAPABLE_CODE);
  }
  if (account.charges_enabled !== true || account.payouts_enabled !== true) {
    console.warn("[stripe.connect.live_retrieve]", {
      reason: "NOT_CAPABLE",
      charges: account.charges_enabled === true,
      payouts: account.payouts_enabled === true,
    });
    throw new TipPaymentEligibilityError(CONNECT_TIP_UNAVAILABLE_MSG, CONNECT_LIVE_ACCOUNT_NOT_CAPABLE_CODE);
  }
  if (account.requirements?.disabled_reason) {
    console.warn("[stripe.connect.live_retrieve]", { reason: "DISABLED" });
    throw new TipPaymentEligibilityError(CONNECT_TIP_UNAVAILABLE_MSG, CONNECT_LIVE_ACCOUNT_NOT_CAPABLE_CODE);
  }
}

/**
 * Verify Stripe webhook signature (raw body required — do not JSON-parse before this).
 */
export function verifyWebhookSignature(
  rawBody: Buffer,
  signature: string | string[] | undefined,
  /** The signing secret of the endpoint that received the request (defaults to the platform endpoint). */
  endpointSecret?: string,
): Stripe.Event {
  const webhookSecret = endpointSecret ?? process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    throw new Error("STRIPE_WEBHOOK_SECRET not configured");
  }
  const sig = Array.isArray(signature) ? signature[0] : signature;
  if (!sig || typeof sig !== "string") {
    throw new Error("Missing stripe-signature header");
  }
  return getStripe().webhooks.constructEvent(rawBody, sig, webhookSecret);
}

function frontendBaseUrl(): string {
  return resolveCheckoutFrontendBaseUrl();
}

const AMOUNT_EPSILON_EUR = 0.001;

/**
 * When the guest actually paid: the charge's creation time (card payments are captured immediately),
 * else the PaymentIntent's. A missing value or one in the future (clock skew > 5 min) falls back to
 * `now`, so a tip can never be dated after it was recorded.
 */
export function stripePaymentTimestamp(
  pi: Pick<Stripe.PaymentIntent, "created" | "latest_charge">,
  now: Date,
): Date {
  const charge = pi.latest_charge && typeof pi.latest_charge === "object" ? pi.latest_charge : null;
  const seconds = charge?.created ?? pi.created;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return now;
  const at = new Date(seconds * 1000);
  return at.getTime() > now.getTime() + 5 * 60_000 ? now : at;
}

/** Stripe amounts are integer cents — convert to EUR for ledger storage. */
export function stripeCentsToEur(cents: number | null | undefined): number | null {
  if (cents == null || !Number.isFinite(cents) || cents <= 0) return null;
  return cents / 100;
}

function amountsMatchEur(a: number, b: number): boolean {
  return Math.abs(a - b) <= AMOUNT_EPSILON_EUR;
}

function logStripeAmountMismatch(context: string, details: Record<string, unknown>): void {
  console.warn(`[stripe.amount_mismatch] ${context}`, details);
}

/** Defense-in-depth: reject non-EUR Stripe objects before ledger writes. */
export function assertStripeCurrencyEur(
  currency: string | null | undefined,
  context: Record<string, unknown>,
): void {
  const normalized = String(currency ?? "")
    .trim()
    .toLowerCase();
  if (normalized === "eur") return;
  console.error("[stripe.currency_violation]", { currency, ...context });
  captureServerException(new Error("Unexpected Stripe currency"), { currency, ...context });
  throw new Error("Unexpected currency");
}

function logStripeCurrencyViolationRepeat(context: Record<string, unknown>): void {
  console.warn("[stripe.currency_violation.repeat]", context);
}

/** Set STRIPE_WEBHOOK_DEBUG=true to log checkout webhook skip/create details (no secrets). */
function stripeWebhookDebug(context: string, details: Record<string, unknown>): void {
  if (process.env.STRIPE_WEBHOOK_DEBUG !== "true") return;
  console.info(`[stripe.webhook.debug] ${context}`, details);
}

/**
 * Canonical paid EUR from a Checkout Session — never trust client metadata amounts.
 */
function confirmedEurFromCheckoutSession(session: Stripe.Checkout.Session): number | null {
  const fromTotal = stripeCentsToEur(session.amount_total);
  if (fromTotal != null) return fromTotal;

  const pi = session.payment_intent;
  if (pi && typeof pi === "object" && "amount_received" in pi) {
    const received = (pi as Stripe.PaymentIntent).amount_received;
    const fromPi = stripeCentsToEur(received ?? (pi as Stripe.PaymentIntent).amount);
    if (fromPi != null) return fromPi;
  }
  return null;
}

async function confirmedEurFromPaymentIntentId(paymentIntentId: string): Promise<number | null> {
  const pi = await retrievePaymentIntentForWebhook(paymentIntentId, null);
  return stripeCentsToEur(pi.amount_received ?? pi.amount);
}

export type TipCheckoutContext = {
  sessionId: string;
  paymentIntentId: string | null;
  checkoutStatus: Stripe.Checkout.Session.Status | null;
  paymentStatus: Stripe.Checkout.Session.PaymentStatus | null;
  employeeId: string | null;
  businessId: string | null;
  locationId: string | null;
  tableId: string | null;
  customerName: string | null;
};

/**
 * Public feedback pages need to resolve a Stripe Checkout session id into
 * business/employee/venue context and (eventually) a Transaction row.
 */
export async function getTipCheckoutContext(
  sessionId: string,
): Promise<TipCheckoutContext> {
  const stripe = getStripe();
  const s = await stripe.checkout.sessions.retrieve(sessionId, {
    expand: ["payment_intent"],
  });
  const md = s.metadata ?? {};
  const pi = s.payment_intent;
  const paymentIntentId =
    typeof pi === "string" ? pi : pi?.id ?? null;

  return {
    sessionId: s.id,
    paymentIntentId,
    checkoutStatus: s.status ?? null,
    paymentStatus: s.payment_status ?? null,
    employeeId: typeof md.employeeId === "string" ? md.employeeId : null,
    businessId: typeof md.businessId === "string" ? md.businessId : null,
    locationId: typeof md.locationId === "string" ? md.locationId : null,
    tableId: typeof md.tableId === "string" ? md.tableId : null,
    customerName: typeof md.customerName === "string" ? md.customerName : null,
  };
}

export interface CreateTipCheckoutSessionInput {
  /** Total EUR charged in Stripe (bill + tip when both apply). */
  amount: number;
  employeeId: string;
  businessId: string;
  /** Tip portion stored on `tips.amount` and in metadata; defaults to `amount`. */
  tipAmount?: number;
  locationId?: string | null;
  tableId?: string | null;
  customerName?: string | null;
  feedback?: string | null;
  /** Guest email for confirmation receipt (Stripe customer_email + PI receipt_email). */
  guestEmail?: string | null;
  /** Guest scan session from QR flow — links funnel to qr_scan_events. */
  qrScanSessionId?: string | null;
  /** Customer-selected UI locale for Stripe Checkout + confirmation email (`en` | `de`). */
  locale?: "en" | "de" | null;
  /**
   * Guest-generated key for one tip attempt. A retry of the same attempt (timeout, dropped
   * connection) returns the same Checkout Session instead of creating another one.
   */
  idempotencyKey?: string | null;
}

export interface CreateTipCheckoutSessionResult {
  sessionId: string;
  url: string | null;
  /** Server-side stage durations for latency diagnostics (no identifiers or amounts). */
  timings?: { checksMs: number; stripeMs: number };
}

/** Stripe cancel returns to tip amount. Never accepts a client-supplied URL. */
export function guestTipCheckoutCancelUrl(
  frontendBase: string,
  employeeId: string,
  locationId?: string | null,
  tableId?: string | null,
): string {
  const origin = frontendBase.replace(/\/+$/, "");
  const url = new URL("/tip-amount", `${origin}/`);
  url.searchParams.set("employeeId", employeeId);
  url.searchParams.set("canceled", "1");
  const loc = locationId?.trim();
  const tbl = tableId?.trim();
  if (loc) url.searchParams.set("locationId", loc);
  if (tbl) url.searchParams.set("tableId", tbl);
  return url.toString();
}

async function resolveLocationTable(
  businessId: string,
  locationId?: string | null,
  tableId?: string | null,
): Promise<{ locationId: string | null; tableId: string | null }> {
  const trimmedLoc = typeof locationId === "string" && locationId.trim() ? locationId.trim() : null;
  const trimmedTbl = typeof tableId === "string" && tableId.trim() ? tableId.trim() : null;
  let resolvedLocationId: string | null = trimmedLoc;
  let resolvedTableId: string | null = trimmedTbl;

  if (resolvedTableId) {
    const table = await prisma.table.findUnique({
      where: { id: resolvedTableId },
      select: {
        id: true,
        locationId: true,
        location: { select: { businessId: true } },
      },
    });
    if (!table || table.location.businessId !== businessId) {
      throw new Error("Table not found");
    }
    resolvedLocationId = table.locationId;
    resolvedTableId = table.id;
  } else if (resolvedLocationId) {
    const loc = await prisma.location.findFirst({
      where: { id: resolvedLocationId, businessId },
      select: { id: true },
    });
    if (!loc) {
      throw new Error("Location not found");
    }
  }
  return { locationId: resolvedLocationId, tableId: resolvedTableId };
}

/**
 * Venue on a tip:
 * 1. Explicit table QR (table.locationId)
 * 2. Explicit location QR / checkout locationId
 * 3. Else the employee's assigned Location (Employee.locationId) — employee/staff QR
 *
 * Never invent the business's first/only Location when the employee has no assignment.
 */
export async function resolveTipVenueIds(
  businessId: string,
  employeeId?: string | null,
  locationId?: string | null,
  tableId?: string | null,
): Promise<{ locationId: string | null; tableId: string | null }> {
  const fromQr = await resolveLocationTable(businessId, locationId, tableId);
  if (fromQr.tableId || fromQr.locationId) return fromQr;

  const empId = typeof employeeId === "string" && employeeId.trim() ? employeeId.trim() : null;
  if (!empId) return fromQr;

  const emp = await prisma.employee.findFirst({
    where: { id: empId, businessId, isDeleted: false },
    select: { locationId: true },
  });
  const assigned = emp?.locationId?.trim() || null;
  if (!assigned) return fromQr;

  const loc = await prisma.location.findFirst({
    where: { id: assigned, businessId },
    select: { id: true },
  });
  return { locationId: loc?.id ?? null, tableId: null };
}

async function loadTipEmitSnapshot(
  employeeId: string | null,
  businessId: string,
): Promise<{
  employeeName: string;
  employeeUserId: string | undefined;
  monthlyGoal: number | null;
  businessTimezone: string;
  businessManagerUserId: string;
} | null> {
  if (!employeeId) {
    const business = await prisma.business.findUnique({
      where: { id: businessId },
      select: { timezone: true, userId: true },
    });
    if (!business) return null;
    return {
      employeeName: "Former staff",
      employeeUserId: undefined,
      monthlyGoal: null,
      businessTimezone: business.timezone,
      businessManagerUserId: business.userId,
    };
  }
  const row = await prisma.employee.findFirst({
    where: { id: employeeId, businessId },
    select: {
      name: true,
      monthlyGoal: true,
      userId: true,
      business: { select: { timezone: true, userId: true } },
    },
  });
  if (!row) return null;
  return {
    employeeName: row.name,
    employeeUserId: row.userId ?? undefined,
    monthlyGoal: row.monthlyGoal != null ? Number(row.monthlyGoal) : null,
    businessTimezone: row.business.timezone,
    businessManagerUserId: row.business.userId,
  };
}

async function emitTipSocketWithSnapshot(
  tip: {
    id: string;
    amount: unknown;
    status: string;
    createdAt: Date;
    employeeId: string | null;
    businessId: string;
    customerName?: string | null;
  },
  snapshot: NonNullable<Awaited<ReturnType<typeof loadTipEmitSnapshot>>>,
): Promise<void> {
  const tz = sanitizeIanaTimezone(snapshot.businessTimezone);
  const monthRange = businessUtcRangeForTimeframe("month", tz);
  const currentMonthTotalAgg = tip.employeeId
    ? await prisma.transaction.aggregate({
        where: {
          employeeId: tip.employeeId,
          status: "success",
          ...(monthRange != null
            ? { createdAt: { gte: monthRange.startUtc, lte: monthRange.endUtc } }
            : { createdAt: { gte: new Date(0) } }),
        },
        _sum: { amount: true },
      })
    : { _sum: { amount: null as number | null } };
  const currentMonthTotal = Number(currentMonthTotalAgg._sum.amount ?? 0);

  emitNewTip({
    tip: {
      id: tip.id,
      amount: Number(tip.amount),
      status: tip.status,
      createdAt: tip.createdAt.toISOString(),
    },
    employeeId: tip.employeeId,
    employeeName: snapshot.employeeName,
    customerName: tip.customerName ?? null,
    employeeUserId: snapshot.employeeUserId,
    businessId: tip.businessId,
    businessManagerUserId: snapshot.businessManagerUserId,
    currentMonthTotal,
    monthlyGoal: snapshot.monthlyGoal,
  });
}

/**
 * Stripe Checkout — Apple Pay / Google Pay / card on Stripe-hosted page (EUR).
 * Destination charge when the Connect recipient is known at Checkout:
 * application fee retained by CareTip; remainder to Business or Employee Express.
 * Unconnected Direct-to-Employee tips charge the platform (no transfer_data) and
 * are released later. Business-distribution tips destination-charge the Business
 * Express account. Destination is never taken from the client.
 */
const TIP_CHECKOUT_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * Stripe idempotency for guest tip Checkout. The final key binds the guest's attempt key to every
 * parameter that shapes the session, so a reused key with different parameters can never return
 * (or collide with) another session; Stripe replays the original session for 24 hours otherwise.
 * No key, or a malformed one, keeps the previous behaviour (a new session per request).
 */
export function tipCheckoutIdempotencyOptions(
  clientKey: string | null | undefined,
  params: {
    employeeId: string;
    businessId: string;
    totalCents: number;
    locId: string | null | undefined;
    tblId: string | null | undefined;
    guestEmail: string | null | undefined;
    guestLocale: string | null | undefined;
  },
): Stripe.RequestOptions | undefined {
  const key = clientKey?.trim() ?? "";
  if (!TIP_CHECKOUT_IDEMPOTENCY_KEY_RE.test(key)) return undefined;
  const fingerprint = [
    "tip-checkout-v1",
    key,
    params.businessId,
    params.employeeId,
    String(params.totalCents),
    params.locId ?? "",
    params.tblId ?? "",
    params.guestEmail ?? "",
    params.guestLocale ?? "",
  ].join("|");
  return { idempotencyKey: `caretip-tip-${createHash("sha256").update(fingerprint).digest("hex").slice(0, 48)}` };
}

export type GuestTipAvailability =
  | { acceptingTips: true }
  | { acceptingTips: false; reason: "staff" | "venue" };

/**
 * Venue answers only, keyed by venue: the venue gate is the one that may call Stripe (one Connect
 * refresh for a venue whose account is stored but not ready), so it must not be re-run per staff id.
 * Bounded; when full the oldest entry goes (Map keeps insertion order) — a flood of new keys can
 * never wipe the answers that protect real venues all at once.
 */
const tipAvailabilityVenueCache = new Map<string, { at: number; accepting: boolean }>();
const TIP_AVAILABILITY_CACHE_MS = 30_000;
const TIP_AVAILABILITY_CACHE_MAX = 2_000;

/**
 * Read-only: would a tip Checkout for this staff member start right now? Runs the same staff and
 * venue gates as {@link createTipCheckoutSession} (so the guest is told before choosing an amount,
 * not after tapping pay). Guest-safe: only yes/no and "staff" | "venue", never internal status.
 *
 * Order matters for abuse resistance: the staff gate (database only) runs first and must pass —
 * i.e. the staff member really works at this venue — before the venue gate (which may reach
 * Stripe) runs. Made-up or mismatched ids therefore never cause Stripe traffic.
 * Unexpected errors are thrown (the caller treats them as "unknown", never as unavailable).
 */
export async function checkGuestTipAvailability(
  employeeId: string,
  businessId: string,
): Promise<GuestTipAvailability> {
  try {
    await assertEmployeeEligibleForTipPayment(employeeId, businessId);
  } catch (err) {
    if (err instanceof TipPaymentEligibilityError) return { acceptingTips: false, reason: "staff" };
    throw err;
  }

  const now = Date.now();
  const cached = tipAvailabilityVenueCache.get(businessId);
  let accepting: boolean;
  if (cached && now - cached.at < TIP_AVAILABILITY_CACHE_MS) {
    accepting = cached.accepting;
  } else {
    try {
      await resolveTipCheckoutRouting(businessId, employeeId);
      accepting = true;
    } catch (err) {
      if (!(err instanceof TipPaymentEligibilityError)) throw err;
      accepting = false;
    }
    tipAvailabilityVenueCache.delete(businessId);
    if (tipAvailabilityVenueCache.size >= TIP_AVAILABILITY_CACHE_MAX) {
      const oldest = tipAvailabilityVenueCache.keys().next().value;
      if (oldest !== undefined) tipAvailabilityVenueCache.delete(oldest);
    }
    tipAvailabilityVenueCache.set(businessId, { at: now, accepting });
  }
  return accepting ? { acceptingTips: true } : { acceptingTips: false, reason: "venue" };
}

/** Isolated tests only. */
export function __resetGuestTipAvailabilityCacheForTests(): void {
  tipAvailabilityVenueCache.clear();
}

export async function createTipCheckoutSession(
  input: CreateTipCheckoutSessionInput,
): Promise<CreateTipCheckoutSessionResult> {
  const { employeeId, businessId } = input;
  const total = Number(input.amount);
  const tipRaw = input.tipAmount != null ? Number(input.tipAmount) : total;

  if (!employeeId || !businessId || !Number.isFinite(total) || total <= 0) {
    throw new Error("Invalid amount or business context");
  }
  if (!Number.isFinite(tipRaw) || tipRaw <= 0) {
    throw new Error("Invalid tip amount");
  }
  if (!amountsMatchEur(total, tipRaw)) {
    logStripeAmountMismatch("createTipCheckoutSession", {
      employeeId,
      businessId,
      amount: total,
      tipAmount: tipRaw,
    });
    throw new Error("Tip amount must match the checkout total");
  }
  const tipForRecord = total;

  /*
   * The three pre-checks are independent reads, so they run together: each is several sequential
   * database round trips, and running them one after another kept guests on the checkout loader.
   * Failures surface in the original order (eligibility, then routing, then venue), so the error a
   * guest sees is the same as before.
   */
  const checksStartedAt = performance.now();
  const [eligibility, routingResult, venueResult] = await Promise.allSettled([
    assertEmployeeEligibleForTipPayment(employeeId, businessId),
    resolveTipCheckoutRouting(businessId, employeeId),
    resolveTipVenueIds(businessId, employeeId, input.locationId, input.tableId),
  ]);
  if (eligibility.status === "rejected") throw eligibility.reason;
  if (routingResult.status === "rejected") throw routingResult.reason;
  if (venueResult.status === "rejected") throw venueResult.reason;
  const routing = routingResult.value;
  const { locationId: locId, tableId: tblId } = venueResult.value;
  const checksMs = Math.round(performance.now() - checksStartedAt);

  assertTipAmountInRangeEur(total);

  const totalCents = Math.round(total * 100);
  if (!Number.isInteger(totalCents) || totalCents <= 0) {
    throw new Error("Invalid amount or business context");
  }
  const platformFeeCents = calculateTipPlatformFeeCents(totalCents);

  const base = frontendBaseUrl();
  const guestEmail = normalizeGuestEmail(input.guestEmail ?? null);
  const guestLocale = input.locale === "en" || input.locale === "de" ? input.locale : null;
  const metadata: Record<string, string> = {
    employeeId,
    businessId,
    source: "checkout_session",
    // Attribution only — never the authority for destination or fee.
    connectAccountId: routing.destinationAccountId ?? "platform",
    caretipChargeModel: routing.chargeModel,
    caretipRoutingMode: routing.routingMode,
  };
  if (locId) metadata.locationId = locId;
  if (tblId) metadata.tableId = tblId;
  const scanSession = input.qrScanSessionId?.trim();
  if (scanSession) metadata.qrScanSessionId = scanSession.slice(0, 64);
  if (guestLocale) metadata.locale = guestLocale;
  const name = input.customerName?.trim();
  if (name) metadata.customerName = name.slice(0, 500);
  const fb = input.feedback?.trim();
  // Stripe rejects metadata values over 500 characters; the controller validates first.
  if (fb) metadata.feedback = fb.slice(0, 500);

  let session: Stripe.Checkout.Session;
  const stripeStartedAt = performance.now();
  try {
    session = await createCheckoutSession({
      mode: "payment",
      payment_method_types: ["card"],
      ...(guestLocale ? { locale: guestLocale } : {}),
      ...(guestEmail ? { customer_email: guestEmail } : {}),
      line_items: [
        {
          price_data: {
            currency: "eur",
            unit_amount: totalCents,
            product_data: {
              name: "CareTip payment",
              description: `Tip €${tipForRecord.toFixed(2)}`,
            },
          },
          quantity: 1,
        },
      ],
      payment_intent_data: {
        metadata: {
          employeeId,
          businessId,
          caretipChargeModel: routing.chargeModel,
          caretipRoutingMode: routing.routingMode,
          ...(locId ? { locationId: locId } : {}),
          ...(tblId ? { tableId: tblId } : {}),
          ...(guestLocale ? { locale: guestLocale } : {}),
        },
        ...(guestEmail ? { receipt_email: guestEmail } : {}),
        ...(routing.destinationAccountId
          ? {
              application_fee_amount: platformFeeCents,
              transfer_data: {
                destination: routing.destinationAccountId,
              },
            }
          : {}),
      },
      // Post-checkout: go directly to optional feedback page (no extra success screen).
      success_url: `${base}/rating?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: guestTipCheckoutCancelUrl(base, employeeId, locId, tblId),
      metadata,
    }, tipCheckoutIdempotencyOptions(input.idempotencyKey, {
      employeeId,
      businessId,
      totalCents,
      locId,
      tblId,
      guestEmail,
      guestLocale,
    }));
  } catch (e) {
    if (e instanceof Stripe.errors.StripeError) {
      console.error("[Stripe checkout.sessions.create]", e.code, e.message);
      throw new Error("Payment provider could not start checkout");
    }
    throw e;
  }
  const stripeMs = Math.round(performance.now() - stripeStartedAt);

  recordCheckoutFunnelEvent("started", {
    sessionId: session.id,
    employeeId,
    businessId,
  });

  return {
    sessionId: session.id,
    url: session.url,
    timings: { checksMs, stripeMs },
  };
}

/**
 * Refund a captured tip when post-payment eligibility checks fail (employee deactivated, venue unverified, etc.).
 * Durable: the refund is persisted as a refund operation and retried until Stripe confirms it or it
 * fails permanently (then alerted + recorded as a discrepancy). Ledger/activity follow-up runs when
 * Stripe confirms, so callers must not project payment.refunded themselves.
 * Returns the Stripe refund id when it already succeeded; null while it is pending or failed.
 */
async function refundTipPaymentForEligibilityFailure(
  paymentIntentId: string,
  context: Record<string, unknown> & {
    transactionId?: string | null;
    businessId?: string | null;
    employeeId?: string | null;
    amountEur?: number;
  },
  eligibilityErr: unknown,
): Promise<string | null> {
  const source = typeof context.source === "string" ? context.source : "stripe.eligibility_refund";
  logTipPaymentEligibilityBlocked(source, { paymentIntentId, ...context }, eligibilityErr);

  const employeeName = context.employeeId
    ? (
        await prisma.employee.findUnique({
          where: { id: context.employeeId },
          select: { name: true },
        })
      )?.name ?? null
    : null;

  const { requestRefundOperation } = await import("./payments/refundOperations.service.js");
  const result = await requestRefundOperation({
    // Same string as the historical Stripe idempotency key, so earlier attempts stay deduplicated.
    operationKey: `eligibility_refund:${paymentIntentId}`,
    purpose: "tip_eligibility",
    paymentIntentId,
    businessId: context.businessId ?? null,
    transactionId: context.transactionId ?? null,
    context: {
      source,
      employeeId: context.employeeId ?? null,
      employeeName,
      amountEur: typeof context.amountEur === "number" ? context.amountEur : null,
    },
  });
  if (result.status === "succeeded") {
    captureServerException(new Error("Tip payment refunded: post-payment eligibility failure"), {
      paymentIntentId,
      refundId: result.stripeRefundId,
      source,
    });
    return result.stripeRefundId;
  }
  console.warn("[stripe.refund.eligibility_failure] refund not yet confirmed", {
    paymentIntentId,
    operationId: result.operationId,
    status: result.status,
  });
  return null;
}

async function failClosedCapturedTipPayment(params: {
  paymentIntentId: string;
  sessionId: string;
  employeeId: string | null;
  businessId: string | null;
  amountEur: number;
  err: unknown;
}): Promise<void> {
  const { paymentIntentId, sessionId, employeeId, businessId, amountEur, err } = params;
  let transactionId: string | null = null;
  let ledgerAmount = amountEur;

  if (businessId) {
    try {
      const failedTip = await prisma.transaction.create({
        data: {
          amount: amountEur,
          status: "failed",
          stripePaymentIntentId: paymentIntentId,
          employeeId,
          businessId,
        },
      });
      transactionId = failedTip.id;
      ledgerAmount = Number(failedTip.amount);
    } catch (ledgerErr) {
      const code = (ledgerErr as { code?: string })?.code;
      if (code !== "P2002") {
        console.error("[stripe.handleSuccessfulTipPayment] failed ledger insert", ledgerErr);
      } else {
        const existing = await prisma.transaction.findUnique({
          where: { stripePaymentIntentId: paymentIntentId },
          select: { id: true, amount: true, status: true },
        });
        if (existing) {
          transactionId = existing.id;
          ledgerAmount = Number(existing.amount);
          if (existing.status !== "failed") {
            await prisma.transaction.update({
              where: { id: existing.id },
              data: { status: "failed" },
            });
          }
        }
      }
    }
  }

  // Business-less payments still get refunded; the ledger follow-up needs a tip row and runs
  // inside the refund operation once Stripe confirms.
  await refundTipPaymentForEligibilityFailure(paymentIntentId, {
    source: "handleSuccessfulTipPayment",
    sessionId,
    employeeId: employeeId ?? null,
    businessId: businessId && transactionId ? businessId : null,
    amountEur: ledgerAmount,
    transactionId,
  }, err);

  console.log("SKIP REASON: employee or venue not eligible for tips (refund attempted)");
}

export async function handlePaymentSuccess(paymentIntentId: string): Promise<void> {
  let confirmedEur: number | null = null;
  let customerNameFromPi: string | null = null;
  try {
    const pi = await retrievePaymentIntentForWebhook(paymentIntentId, null);
    try {
      assertStripeCurrencyEur(pi.currency, {
        paymentIntentId,
        phase: "payment_intent.succeeded",
      });
    } catch (err) {
      logStripeCurrencyViolationRepeat({
        paymentIntentId,
        currency: pi.currency,
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    const mdName =
      typeof pi.metadata?.customerName === "string" ? pi.metadata.customerName.trim() : "";
    customerNameFromPi = mdName || null;
    confirmedEur = stripeCentsToEur(pi.amount_received ?? pi.amount);
  } catch (err) {
    console.error("[stripe.handlePaymentSuccess] retrieve PI", paymentIntentId, err);
  }

  const pending = await prisma.transaction.findFirst({
    where: { stripePaymentIntentId: paymentIntentId, status: "pending" },
  });
  if (!pending) {
    return;
  }

  let connectSnapshot: PaidTipConnectSnapshot | null = null;
  let piForPayable: Stripe.PaymentIntent | null = null;
  try {
    if (!pending.employeeId) {
      throw new Error("Tip has no linked employee");
    }
    await assertEmployeeEligibleForTipPayment(pending.employeeId, pending.businessId);
    const piForAssert = await retrievePaymentIntentForWebhook(paymentIntentId, null);
    piForPayable = piForAssert;
    connectSnapshot = await assertCapturedTipConnect({
      paymentIntent: piForAssert,
      employeeId: pending.employeeId,
      businessId: pending.businessId,
    });
    const expectedFee = calculateTipPlatformFeeCents(piForAssert.amount_received ?? piForAssert.amount);
    if (
      connectSnapshot.destinationAccountId &&
      piForAssert.application_fee_amount !== expectedFee
    ) {
      throw new TipPaymentEligibilityError(CONNECT_TIP_UNAVAILABLE_MSG, CONNECT_PAYMENT_INVARIANT_CODE);
    }
  } catch (err) {
    if (!(err instanceof TipPaymentEligibilityError) && !(err instanceof Error && err.message === "Tip has no linked employee")) {
      throw err;
    }
    await prisma.transaction.updateMany({
      where: { id: pending.id, status: "pending" },
      data: { status: "failed" },
    });
    await refundTipPaymentForEligibilityFailure(paymentIntentId, {
      source: "handlePaymentSuccess",
      employeeId: pending.employeeId ?? null,
      businessId: pending.businessId,
      transactionId: pending.id,
      amountEur: Number(pending.amount),
    }, err);
    return;
  }

  if (confirmedEur != null && !amountsMatchEur(Number(pending.amount), confirmedEur)) {
    logStripeAmountMismatch("handlePaymentSuccess", {
      paymentIntentId,
      ledgerAmount: Number(pending.amount),
      stripeAmount: confirmedEur,
    });
  }

  const data: { status: "success"; amount?: number } = { status: "success" };
  if (confirmedEur != null) {
    data.amount = confirmedEur;
  }

  await prisma.$transaction(async (tx) => {
    const receiptNumber = await allocateTipReceiptNumber(tx, pending.createdAt);
    await tx.transaction.update({
      where: { id: pending.id },
      data: { ...data, receiptNumber },
    });
    if (connectSnapshot && pending.employeeId) {
        const grossCents = piForPayable
          ? (piForPayable.amount_received ?? piForPayable.amount)
          : Math.round(Number(pending.amount) * 100);
        await createEmployeeTipPayableForSuccessfulTip({
          tx,
          transactionId: pending.id,
          employeeId: pending.employeeId,
          businessId: pending.businessId,
          paymentIntentId,
          grossCents,
          snapshot: connectSnapshot,
          stripeChargeId: piForPayable ? stripeChargeIdFromPaymentIntent(piForPayable) : null,
          destinationTransferId: piForPayable
            ? destinationTransferIdFromPaymentIntent(piForPayable)
            : null,
        });
    }
  });

  if (piForPayable) {
    try {
      const { applyExistingStripeDisputeAfterSuccessfulTip } = await import(
        "./finance/tipRefunds.service.js"
      );
      await applyExistingStripeDisputeAfterSuccessfulTip({
        paymentIntentId,
        stripeChargeId: stripeChargeIdFromPaymentIntent(piForPayable),
      });
    } catch (err) {
      logServerError("stripe.handlePaymentSuccess.existingDispute", err, { paymentIntentId });
    }
  }

  let emitSnapshot = await loadTipEmitSnapshot(pending.employeeId, pending.businessId);
  if (!emitSnapshot) {
    emitSnapshot = await loadTipEmitSnapshot(null, pending.businessId);
  }
  if (!emitSnapshot) {
    console.info("[realtime] tip.emit_skipped_no_snapshot", {
      paymentIntentId,
      businessId: pending.businessId,
    });
    return;
  }

  const tip = await prisma.transaction.findFirst({
    where: { stripePaymentIntentId: paymentIntentId },
    select: {
      id: true,
      amount: true,
      status: true,
      createdAt: true,
      employeeId: true,
      businessId: true,
    },
  });

  if (!tip) {
    return;
  }

  await emitTipSocketWithSnapshot({ ...tip, customerName: customerNameFromPi }, emitSnapshot);

  if (piForPayable) {
    void scheduleTipGuestConfirmationEmailForPaymentIntent(tip.id, piForPayable);
  }
}

export async function handlePaymentFailed(paymentIntentId: string): Promise<void> {
  const result = await prisma.transaction.updateMany({
    where: { stripePaymentIntentId: paymentIntentId, status: "pending" },
    data: { status: "failed" },
  });
  schedulePaymentFailedAfterPendingUpdate(paymentIntentId, result.count, "payment_intent_failed");
}

/**
 * Persist tip from Stripe Checkout (idempotent on payment_intent id).
 * Alias for integrations that prefer an explicit name.
 */
export async function handleSuccessfulTipPayment(session: Stripe.Checkout.Session): Promise<void> {
  const md = session.metadata ?? {};
  const employeeIdEarly = md.employeeId ?? null;
  const businessIdEarly = md.businessId ?? null;
  const piEarly = session.payment_intent;
  const paymentIntentIdEarly =
    typeof piEarly === "string" ? piEarly : piEarly?.id ?? null;

  console.log("WEBHOOK START");
  console.log({
    sessionId: session.id,
    paymentIntentId: paymentIntentIdEarly,
    employeeId: employeeIdEarly,
    businessId: businessIdEarly,
    amount: session.amount_total != null ? session.amount_total / 100 : null,
    paymentStatus: session.payment_status ?? null,
  });

  if (session.payment_status && session.payment_status !== "paid") {
    console.log("SKIP REASON: payment_status not paid");
    return;
  }

  try {
    assertStripeCurrencyEur(session.currency, {
      sessionId: session.id,
      phase: "checkout.session.completed",
    });
  } catch (err) {
    logStripeCurrencyViolationRepeat({
      sessionId: session.id,
      message: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  const pi = session.payment_intent;
  const piId = typeof pi === "string" ? pi : pi?.id ?? null;
  if (!piId) {
    console.log("SKIP REASON: missing paymentIntentId");
    return;
  }

  const dup = await prisma.transaction.findFirst({
    where: { stripePaymentIntentId: piId },
  });
  if (dup) {
    console.log("SKIP REASON: duplicate payment intent", { existingTipId: dup.id, paymentIntentId: piId });
    if (dup.status === "failed" && session.payment_status === "paid") {
      // A captured payment whose ledger row was written as failed must have a refund operation.
      // A webhook retry after a crash between the two writes lands here; the request is idempotent.
      const { requestRefundOperation } = await import("./payments/refundOperations.service.js");
      const existingOp = await prisma.stripeRefundOperation.findUnique({
        where: { operationKey: `eligibility_refund:${piId}` },
        select: { id: true },
      });
      if (!existingOp) {
        await requestRefundOperation({
          operationKey: `eligibility_refund:${piId}`,
          purpose: "tip_eligibility",
          paymentIntentId: piId,
          businessId: dup.businessId,
          transactionId: dup.id,
          context: { source: "handleSuccessfulTipPayment.retry", employeeId: dup.employeeId, amountEur: Number(dup.amount) },
        });
      }
    }
    return;
  }

  const expandedPi = pi && typeof pi === "object" ? (pi as Stripe.PaymentIntent) : null;
  let paymentIntent: Stripe.PaymentIntent;
  try {
    paymentIntent = await retrievePaymentIntentForWebhook(piId, expandedPi);
  } catch (err) {
    console.error("[stripe.handleSuccessfulTipPayment] retrieve PI", piId, err);
    throw err;
  }

  try {
    assertStripeCurrencyEur(paymentIntent.currency, {
      sessionId: session.id,
      paymentIntentId: piId,
      phase: "checkout.session.completed.payment_intent",
    });
  } catch (err) {
    logStripeCurrencyViolationRepeat({
      sessionId: session.id,
      paymentIntentId: piId,
      message: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  const piCents = paymentIntent.amount_received ?? paymentIntent.amount;
  if (session.amount_total != null && session.amount_total !== piCents) {
    const amountErr = new TipPaymentEligibilityError(
      CONNECT_TIP_UNAVAILABLE_MSG,
      CONNECT_PAYMENT_INVARIANT_CODE,
    );
    const confirmed = stripeCentsToEur(session.amount_total) ?? stripeCentsToEur(piCents) ?? 0;
    await failClosedCapturedTipPayment({
      paymentIntentId: piId,
      sessionId: session.id,
      employeeId: typeof md.employeeId === "string" ? md.employeeId : null,
      businessId: typeof md.businessId === "string" ? md.businessId : null,
      amountEur: confirmed,
      err: amountErr,
    });
    return;
  }

  const confirmedEur = stripeCentsToEur(piCents) ?? confirmedEurFromCheckoutSession(session);
  if (confirmedEur == null || confirmedEur <= 0) {
    console.error("[stripe.handleSuccessfulTipPayment] missing Stripe amount", {
      sessionId: session.id,
      paymentIntentId: piId,
      amountTotal: session.amount_total ?? null,
      confirmedEur,
    });
    throw new Error("Stripe-confirmed amount missing");
  }

  const employeeId = md.employeeId;
  const businessId = md.businessId;

  const metadataTip = md.tipAmount ?? md.amount ?? md.totalAmount;
  if (metadataTip != null && metadataTip !== "") {
    const parsedMeta = parseFloat(metadataTip);
    if (!Number.isNaN(parsedMeta) && !amountsMatchEur(parsedMeta, confirmedEur)) {
      logStripeAmountMismatch("handleSuccessfulTipPayment", {
        sessionId: session.id,
        paymentIntentId: piId,
        metadataAmount: parsedMeta,
        stripeAmount: confirmedEur,
      });
    }
  }

  if (!employeeId) {
    console.log("SKIP REASON: missing employeeId");
    await failClosedCapturedTipPayment({
      paymentIntentId: piId,
      sessionId: session.id,
      employeeId: null,
      businessId: typeof businessId === "string" ? businessId : null,
      amountEur: confirmedEur,
      err: new TipPaymentEligibilityError(CONNECT_TIP_UNAVAILABLE_MSG, CONNECT_PAYMENT_INVARIANT_CODE),
    });
    return;
  }
  if (!businessId) {
    console.log("SKIP REASON: missing businessId");
    await failClosedCapturedTipPayment({
      paymentIntentId: piId,
      sessionId: session.id,
      employeeId,
      businessId: null,
      amountEur: confirmedEur,
      err: new TipPaymentEligibilityError(CONNECT_TIP_UNAVAILABLE_MSG, CONNECT_PAYMENT_INVARIANT_CODE),
    });
    return;
  }

  let paidConnectSnapshot: PaidTipConnectSnapshot;
  try {
    await assertEmployeeEligibleForTipPayment(employeeId, businessId);
    paidConnectSnapshot = await assertCapturedTipConnect({
      paymentIntent,
      employeeId,
      businessId,
    });
    const expectedFee = calculateTipPlatformFeeCents(piCents);
    if (paidConnectSnapshot.destinationAccountId && paymentIntent.application_fee_amount !== expectedFee) {
      console.warn("[stripe.connect.fee_mismatch]", {
        businessId,
        expectedFee,
        actualFee: paymentIntent.application_fee_amount ?? null,
      });
      throw new TipPaymentEligibilityError(CONNECT_TIP_UNAVAILABLE_MSG, CONNECT_PAYMENT_INVARIANT_CODE);
    }
  } catch (err) {
    if (!(err instanceof TipPaymentEligibilityError)) {
      throw err;
    }
    await failClosedCapturedTipPayment({
      paymentIntentId: piId,
      sessionId: session.id,
      employeeId,
      businessId,
      amountEur: confirmedEur,
      err,
    });
    return;
  }

  const emitSnapshot = await loadTipEmitSnapshot(employeeId, businessId);

  let locId: string | null = null;
  let tblId: string | null = null;
  try {
    // Checkout session metadata is the originating venue snapshot. Do not re-read
    // Employee.locationId here — the staff member may have moved after Checkout started.
    const r = await resolveTipVenueIds(
      businessId,
      null,
      typeof md.locationId === "string" ? md.locationId : null,
      typeof md.tableId === "string" ? md.tableId : null,
    );
    locId = r.locationId;
    tblId = r.tableId;
  } catch {
    // invalid locationId/tableId — non-fatal; insert proceeds without venue ids
  }

  const customerNameRaw =
    typeof md.customerName === "string" ? md.customerName.trim() : "";

  // Payment time comes from Stripe, not from when this webhook happened to arrive (retries, outages
  // and verified repairs can be hours or days late). recordedAt keeps the arrival time.
  const recordedAt = new Date();
  const paidAt = stripePaymentTimestamp(paymentIntent, recordedAt);

  const payload = {
    createdAt: paidAt,
    recordedAt,
    amount: confirmedEur,
    status: "success" as const,
    stripePaymentIntentId: piId,
    employeeId,
    businessId,
    locationId: locId,
    tableId: tblId,
  };

  console.log("ATTEMPTING TIP INSERT", payload);

  try {
    const tip = await prisma.$transaction(async (tx) => {
      const receiptNumber = await allocateTipReceiptNumber(tx, paidAt);
      const created = await tx.transaction.create({
        data: { ...payload, receiptNumber },
      });
      await createEmployeeTipPayableForSuccessfulTip({
        tx,
        transactionId: created.id,
        employeeId,
        businessId,
        paymentIntentId: piId,
        grossCents: piCents,
        snapshot: paidConnectSnapshot,
        stripeChargeId: stripeChargeIdFromPaymentIntent(paymentIntent),
        destinationTransferId: destinationTransferIdFromPaymentIntent(paymentIntent),
      });
      return created;
    });

    console.log("TIP CREATED", tip.id);

    void scheduleTipGuestConfirmationEmailForCheckoutSession(tip.id, session, paymentIntent);

    try {
      const { applyExistingStripeDisputeAfterSuccessfulTip } = await import(
        "./finance/tipRefunds.service.js"
      );
      await applyExistingStripeDisputeAfterSuccessfulTip({
        paymentIntentId: piId,
        stripeChargeId: stripeChargeIdFromPaymentIntent(paymentIntent),
      });
    } catch (err) {
      logServerError("stripe.handleSuccessfulTipPayment.existingDispute", err, {
        paymentIntentId: piId,
        sessionId: session.id,
      });
    }

    try {
      // A refund event can beat the tip here. It was skipped then, so it is picked up now.
      const { applyExistingStripeRefundsAfterSuccessfulTip } = await import(
        "./finance/tipRefunds.service.js"
      );
      await applyExistingStripeRefundsAfterSuccessfulTip({
        paymentIntentId: piId,
        listRefunds: () => listStripeRefundsForPaymentIntent(piId),
      });
    } catch (err) {
      logServerError("stripe.handleSuccessfulTipPayment.existingRefunds", err, {
        paymentIntentId: piId,
        sessionId: session.id,
      });
    }

    console.info("[tip-reconcile] webhook_tip_created", {
      checkoutSessionId: session.id,
      paymentIntentId: piId,
      tipId: tip.id,
      tipCreatedAt: tip.createdAt?.toISOString?.() ?? new Date().toISOString(),
      businessId,
      employeeId,
      amountEur: confirmedEur,
    });

    recordCheckoutFunnelEvent("completed", {
      sessionId: session.id,
      paymentIntentId: piId,
      employeeId,
      businessId,
      amountEur: confirmedEur,
      paymentStatus: session.payment_status ?? null,
    });

    const qrScanSessionId = typeof md.qrScanSessionId === "string" ? md.qrScanSessionId.trim() : "";
    if (qrScanSessionId) {
      recordQrFunnelEvent({
        businessId,
        sessionId: qrScanSessionId,
        eventType: QR_FUNNEL_EVENT_TYPES.PAYMENT_COMPLETED,
        employeeId,
        locationId: locId,
        tableId: tblId,
        transactionId: tip.id,
      });
      void import("./qr/qrGuestVisit.service.js").then(({ completeGuestVisit }) =>
        completeGuestVisit(businessId, qrScanSessionId),
      );
    }

    if (emitSnapshot) {
      await emitTipSocketWithSnapshot(
        { ...tip, customerName: customerNameRaw || null },
        emitSnapshot,
      );
    } else {
      const fallback =
        (await loadTipEmitSnapshot(tip.employeeId, tip.businessId)) ??
        (await loadTipEmitSnapshot(null, tip.businessId));
      if (fallback) {
        await emitTipSocketWithSnapshot(
          { ...tip, customerName: customerNameRaw || null },
          fallback,
        );
      } else {
        console.info("[realtime] tip.emit_skipped_no_snapshot", {
          tipId: tip.id,
          businessId: tip.businessId,
        });
      }
    }
  } catch (err) {
    const code = (err as { code?: string })?.code;
    console.error("TIP INSERT FAILED", err);
    if (code === "P2002") {
      console.log("SKIP REASON: duplicate payment intent (unique constraint on insert)");
      return;
    }
    throw err;
  }
}

/** @deprecated Use handleSuccessfulTipPayment */
export const handleCheckoutSessionCompleted = handleSuccessfulTipPayment;
