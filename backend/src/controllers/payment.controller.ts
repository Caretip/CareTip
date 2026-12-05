import type { Request, Response } from "express";
import { isPlausibleCheckoutSessionId } from "../lib/stripeCheckoutSessionId.js";
import {
  checkGuestTipAvailability,
  createTipCheckoutSession,
  getTipCheckoutContext,
  isStripeConfigured,
} from "../services/stripe.service.js";
import { prisma } from "../prisma.js";
import { logServerError, clientSafeMessage, CLIENT_FALLBACK } from "../utils/httpErrors.js";
import { TipPaymentEligibilityError } from "../services/tipPaymentEligibility.service.js";
import { absolutizePublicMediaPath } from "../utils/publicMediaUrl.js";
import { resolveScanSessionId } from "../services/qr/qrScanRequestContext.js";
import { QR_FUNNEL_EVENT_TYPES, recordQrFunnelEvent } from "../services/qr/qrFunnelEvent.service.js";
import { ensureTransactionReceiptNumber } from "../services/tipReceipt.service.js";
import { normalizeGuestEmail } from "../services/tipGuestConfirmationEmail.service.js";
import { parseTipGuestPresentationLocale } from "../emails/i18nEmail.js";
import { toPublicGuestExternalReviews } from "../lib/externalReviewLinks.js";

/** Client must never steer Connect destination or platform fee. */
export const TIP_CONNECT_CLIENT_FORBIDDEN_KEYS = [
  "destination",
  "stripeAccountId",
  "accountId",
  "connectAccountId",
  "application_fee_amount",
  "applicationFee",
  "applicationFeeAmount",
  "platformFee",
  "platformFeeCents",
  "feePercentage",
  "feePercent",
  "transfer_data",
  "transferData",
  "payment_intent_data",
  "paymentIntentData",
  "on_behalf_of",
  "onBehalfOf",
] as const;

const FORBIDDEN_CONNECT_KEY_SET = new Set<string>(TIP_CONNECT_CLIENT_FORBIDDEN_KEYS);

/** Stripe metadata value limit (characters). */
const STRIPE_METADATA_VALUE_MAX = 500;

const FORBIDDEN_CONNECT_HEADERS = ["stripe-account", "x-stripe-account", "destination"] as const;

function findForbiddenConnectKeyInValue(value: unknown, path: string, depth: number): string | null {
  if (value == null || depth > 8) return null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findForbiddenConnectKeyInValue(value[i], `${path}[${i}]`, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_CONNECT_KEY_SET.has(key) && obj[key] != null) {
      return `${path}.${key}`;
    }
  }
  for (const key of Object.keys(obj)) {
    const hit = findForbiddenConnectKeyInValue(obj[key], `${path}.${key}`, depth + 1);
    if (hit) return hit;
  }
  return null;
}

/**
 * Reject client-controlled Connect destination / fee fields from body, query, or headers.
 * Nested JSON is scanned (defense in depth — Stripe params are still built server-side).
 * Exported for Phase 2 / 2.5 regression.
 */
export function findClientControlledConnectPaymentField(req: {
  body?: unknown;
  query?: unknown;
  headers?: unknown;
}): string | null {
  const fromBody = findForbiddenConnectKeyInValue(req.body ?? {}, "body", 0);
  if (fromBody) return fromBody;
  const fromQuery = findForbiddenConnectKeyInValue(req.query ?? {}, "query", 0);
  if (fromQuery) return fromQuery;

  const headers = (req.headers ?? {}) as Record<string, unknown>;
  for (const h of FORBIDDEN_CONNECT_HEADERS) {
    const val = headers[h];
    if (val != null && val !== "") return `header.${h}`;
  }
  return null;
}

/**
 * POST /api/payments/create-tip-session
 * Public — guest tipping (no auth).
 */
export async function createTipSession(req: Request, res: Response) {
  const handlerStartedAt = performance.now();
  try {
    const forbidden = findClientControlledConnectPaymentField(req);
    if (forbidden) {
      return res.status(400).json({
        message: "Invalid request.",
        code: "CONNECT_CLIENT_DESTINATION_FORBIDDEN",
      });
    }

    const body = req.body as Record<string, unknown>;
    if (Array.isArray(body.amount) || (body.amount != null && typeof body.amount === "object")) {
      return res.status(400).json({ message: "amount must be a positive number" });
    }
    if (body.tipAmount != null && (Array.isArray(body.tipAmount) || typeof body.tipAmount === "object")) {
      return res.status(400).json({ message: "tipAmount must match amount" });
    }
    const employeeId = typeof body.employeeId === "string" ? body.employeeId : "";
    const businessId = typeof body.businessId === "string" ? body.businessId : "";
    const amount = Number(body.amount);
    const tipAmount =
      body.tipAmount != null && body.tipAmount !== "" ? Number(body.tipAmount) : undefined;
    const locationId =
      typeof body.locationId === "string" ? body.locationId : undefined;
    const tableId = typeof body.tableId === "string" ? body.tableId : undefined;
    const customerName =
      typeof body.customerName === "string" ? body.customerName : undefined;
    const guestEmailRaw =
      typeof body.guestEmail === "string" ? body.guestEmail.trim() : "";
    const guestEmail = guestEmailRaw ? normalizeGuestEmail(guestEmailRaw) : null;
    if (guestEmailRaw && !guestEmail) {
      return res.status(400).json({ message: "Invalid email address" });
    }
    const feedback = typeof body.feedback === "string" ? body.feedback : undefined;
    // Stripe metadata values are limited to 500 characters; reject instead of failing at Stripe.
    if (customerName != null && customerName.trim().length > STRIPE_METADATA_VALUE_MAX) {
      return res.status(400).json({ message: "customerName is too long", code: "FIELD_TOO_LONG" });
    }
    if (feedback != null && feedback.trim().length > STRIPE_METADATA_VALUE_MAX) {
      return res.status(400).json({ message: "feedback is too long", code: "FIELD_TOO_LONG" });
    }
    const qrScanSessionId =
      typeof body.qrScanSessionId === "string" && body.qrScanSessionId.trim()
        ? body.qrScanSessionId.trim().slice(0, 64)
        : resolveScanSessionId(req);
    const guestPresentationLocale = parseTipGuestPresentationLocale(body.locale);
    // Optional; validated and bound to the session parameters in the service.
    const idempotencyKey = typeof body.idempotencyKey === "string" ? body.idempotencyKey : null;

    if (!employeeId || !businessId) {
      return res.status(400).json({ message: "employeeId and businessId are required" });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ message: "amount must be a positive number" });
    }
    if (tipAmount != null && (!Number.isFinite(tipAmount) || Math.abs(tipAmount - amount) > 0.001)) {
      return res.status(400).json({ message: "tipAmount must match amount" });
    }

    if (!isStripeConfigured()) {
      return res.status(503).json({
        message: "Payment processing is not configured yet.",
        code: "STRIPE_NOT_CONFIGURED",
      });
    }

    const result = await createTipCheckoutSession({
      amount,
      employeeId,
      businessId,
      tipAmount,
      locationId: locationId ?? null,
      tableId: tableId ?? null,
      customerName: customerName ?? null,
      guestEmail,
      feedback: feedback ?? null,
      qrScanSessionId,
      locale: guestPresentationLocale,
      idempotencyKey,
    });

    recordQrFunnelEvent({
      businessId,
      sessionId: qrScanSessionId,
      eventType: QR_FUNNEL_EVENT_TYPES.TIP_STARTED,
      employeeId,
      locationId: locationId ?? null,
      tableId: tableId ?? null,
    });

    // Latency diagnostics: stage durations only (no IDs, amounts, emails or keys). Visible in the
    // browser's network panel (Server-Timing) and in the server log for correlation by time.
    const totalMs = Math.round(performance.now() - handlerStartedAt);
    if (result.timings) {
      const { checksMs, stripeMs } = result.timings;
      res.setHeader("Server-Timing", `checks;dur=${checksMs}, stripe;dur=${stripeMs}, total;dur=${totalMs}`);
      console.info("[checkout.timing]", { checksMs, stripeMs, totalMs });
    }

    return res.json({
      sessionId: result.sessionId,
      url: result.url,
    });
  } catch (err) {
    logServerError("payment.createTipSession", err);
    if (err instanceof TipPaymentEligibilityError) {
      return res.status(400).json({
        message: err.message,
        code: err.code,
      });
    }
    return res.status(400).json({
      message: clientSafeMessage(err, CLIENT_FALLBACK.payment),
    });
  }
}

/**
 * GET /api/payments/tip-availability?employeeId=&businessId=
 * Public — tells the guest tip page up front whether a tip could start (same gates as checkout).
 * Answers only { acceptingTips } and, when false, "staff" | "venue". Unknown → 503 (the page then
 * behaves as before and lets checkout decide).
 */
const GUEST_RECORD_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export async function getTipAvailability(req: Request, res: Response) {
  const employeeId = typeof req.query.employeeId === "string" ? req.query.employeeId.trim() : "";
  const businessId = typeof req.query.businessId === "string" ? req.query.businessId.trim() : "";
  // Record ids only (cuid-like): anything else is refused before it reaches the database.
  if (!GUEST_RECORD_ID_RE.test(employeeId) || !GUEST_RECORD_ID_RE.test(businessId)) {
    return res.status(400).json({ message: "employeeId and businessId are required" });
  }
  try {
    const availability = await checkGuestTipAvailability(employeeId, businessId);
    res.setHeader("Cache-Control", "no-store");
    return res.json(availability);
  } catch (err) {
    logServerError("payment.getTipAvailability", err);
    return res.status(503).json({ message: clientSafeMessage(err, CLIENT_FALLBACK.payment) });
  }
}

/**
 * GET /api/payments/tip-session/:sessionId
 * Public — verified tip context for post-checkout UX only.
 *
 * Privacy: employee/business/venue/customer fields are returned only when
 * a success ledger row exists (`status: "ready"`). Pending/expired/unpaid
 * responses expose session id + status only.
 */
export async function getTipSessionContext(req: Request, res: Response) {
  const lookupStarted = Date.now();
  try {
    const sessionId = String(req.params.sessionId ?? "").trim();
    if (!sessionId) {
      return res.status(400).json({ message: "sessionId is required" });
    }
    if (!isPlausibleCheckoutSessionId(sessionId)) {
      // Same answer Stripe's "no such session" produces below, without the Stripe call.
      return res.status(400).json({ message: CLIENT_FALLBACK.payment });
    }
    if (!isStripeConfigured()) {
      return res.status(503).json({
        message: "Payment processing is not configured yet.",
        code: "STRIPE_NOT_CONFIGURED",
      });
    }

    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const ctx = await getTipCheckoutContext(sessionId);

    if (ctx.checkoutStatus === "expired") {
      console.info("[tip-reconcile] lookup_expired", {
        sessionId: ctx.sessionId,
        checkoutStatus: ctx.checkoutStatus,
        paymentStatus: ctx.paymentStatus,
        elapsedMs: Date.now() - lookupStarted,
      });
      return res.status(410).json({
        status: "expired",
        sessionId: ctx.sessionId,
      });
    }

    const piId = ctx.paymentIntentId;
    const tipByPi = piId
      ? await prisma.transaction.findFirst({
          where: { stripePaymentIntentId: piId },
          select: {
            id: true,
            status: true,
            employeeId: true,
            businessId: true,
            locationId: true,
            tableId: true,
            receiptNumber: true,
            createdAt: true,
            location: {
              select: { googlePlaceId: true, tripadvisorReviewUrl: true },
            },
          },
        })
      : null;

    // Webhook already wrote a non-success tip (e.g. eligibility_failure + refund).
    // Do NOT keep returning pending — Stripe may still report payment_status=paid after refund.
    if (tipByPi && tipByPi.status !== "success") {
      console.info("[tip-reconcile] lookup_failed_ledger", {
        sessionId: ctx.sessionId,
        paymentIntentId: ctx.paymentIntentId,
        tipId: tipByPi.id,
        tipStatus: tipByPi.status,
        tipCreatedAt: tipByPi.createdAt.toISOString(),
        businessId: tipByPi.businessId,
        employeeId: tipByPi.employeeId,
        checkoutStatus: ctx.checkoutStatus,
        paymentStatus: ctx.paymentStatus,
        elapsedMs: Date.now() - lookupStarted,
      });
      return res.status(422).json({
        status: "failed",
        sessionId: ctx.sessionId,
        tipId: tipByPi.id,
        tipStatus: tipByPi.status,
        paymentIntentId: ctx.paymentIntentId,
      });
    }

    const tx = tipByPi?.status === "success" ? tipByPi : null;

    if (tx) {
      const employee = tx.employeeId
        ? await prisma.employee.findUnique({
            where: { id: tx.employeeId },
            select: { id: true, name: true, avatar: true },
          })
        : null;

      const receiptNumber =
        tx.receiptNumber?.trim() || (await ensureTransactionReceiptNumber(tx.id));

      console.info("[tip-reconcile] lookup_ready", {
        sessionId: ctx.sessionId,
        paymentIntentId: ctx.paymentIntentId,
        tipId: tx.id,
        tipCreatedAt: tx.createdAt.toISOString(),
        businessId: tx.businessId,
        employeeId: tx.employeeId,
        elapsedMs: Date.now() - lookupStarted,
      });

      return res.json({
        status: "ready",
        sessionId: ctx.sessionId,
        paymentIntentId: ctx.paymentIntentId,
        transactionId: tx.id,
        receiptNumber: receiptNumber ?? null,
        employee: employee
          ? {
              id: employee.id,
              name: employee.name,
              avatar: absolutizePublicMediaPath(employee.avatar),
            }
          : null,
        businessId: tx.businessId,
        locationId: tx.locationId,
        tableId: tx.tableId,
        customerName: ctx.customerName,
        externalReviews: toPublicGuestExternalReviews(tx.location),
      });
    }

    if (
      ctx.checkoutStatus === "complete" &&
      ctx.paymentStatus &&
      ctx.paymentStatus !== "paid"
    ) {
      console.info("[tip-reconcile] lookup_unpaid", {
        sessionId: ctx.sessionId,
        paymentIntentId: ctx.paymentIntentId,
        checkoutStatus: ctx.checkoutStatus,
        paymentStatus: ctx.paymentStatus,
        elapsedMs: Date.now() - lookupStarted,
      });
      return res.status(422).json({
        status: "unpaid",
        sessionId: ctx.sessionId,
      });
    }

    // Webhook may not have persisted the Transaction yet; client polls until tip exists.
    // Privacy: keep business/employee/customer out of the public pending body (log-only).
    console.info("[tip-reconcile] lookup_pending", {
      sessionId: ctx.sessionId,
      paymentIntentId: ctx.paymentIntentId,
      checkoutStatus: ctx.checkoutStatus,
      paymentStatus: ctx.paymentStatus,
      businessId: ctx.businessId,
      employeeId: ctx.employeeId,
      elapsedMs: Date.now() - lookupStarted,
    });
    return res.status(202).json({
      status: "pending",
      sessionId: ctx.sessionId,
      paymentIntentId: ctx.paymentIntentId,
      paymentStatus: ctx.paymentStatus,
      checkoutStatus: ctx.checkoutStatus,
    });
  } catch (err) {
    logServerError("payment.getTipSessionContext", err);
    return res.status(400).json({
      message: clientSafeMessage(err, CLIENT_FALLBACK.payment),
    });
  }
}
