import { toast } from "sonner";
import i18n from "@/i18n/i18n";
import { createTipCheckoutSession } from "./api";
import { logClientError } from "./clientLog";
import { toUserFriendlyMessage } from "./errorMessages";
import { setPendingTipFromCheckout } from "./repeatTip";
import { performExternalStripeRedirect } from "./safeCheckoutRedirect";
import { getGuestTipPresentationLocale } from "./guestTipPresentationLocale";
import { acquireUpdateBlocker } from "./deployUpdate/updateBlockers";

export type GuestTipCheckoutInput = {
  amount: number;
  employeeId: string;
  businessId: string;
  employeeName?: string | null;
  locationId?: string | null;
  tableId?: string | null;
  guestEmail?: string | null;
};

export type GuestTipCheckoutResult = "redirected" | "failed" | "busy";

/** Sync lock — React `processing` state is too late to stop a double-tap. */
let guestTipCheckoutInFlight = false;

/**
 * Longest wait for the checkout session before the guest gets the page back. Creating a session takes
 * a second or two; a request on a dead connection (app switch, weak signal) never answers, and the
 * guest was left on "keep this page open" indefinitely. Starting a session never charges anyone, so
 * giving up is safe: an abandoned session simply expires unpaid.
 */
export const GUEST_TIP_CHECKOUT_START_DEADLINE_MS = 30_000;

/**
 * One tip attempt = one idempotency key. Retrying the same attempt after a failure (timeout, dropped
 * connection) sends the same key, so the server returns the session it may already have created
 * instead of a second one. Any change (amount, email, venue, language) starts a new attempt, and a
 * successful hand-off to Stripe ends it — coming back and tipping again is a new tip.
 */
let currentAttempt: { fingerprint: string; key: string } | null = null;

function newAttemptKey(): string {
  const raw =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
  return raw.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64).padEnd(16, "0");
}

/** Exported for tests: the key for this attempt (reused only for an identical retry). */
export function tipAttemptIdempotencyKey(fingerprintParts: Array<string | number | null | undefined>): string {
  const fingerprint = fingerprintParts.map((p) => (p == null ? "" : String(p))).join("|");
  if (!currentAttempt || currentAttempt.fingerprint !== fingerprint) {
    currentAttempt = { fingerprint, key: newAttemptKey() };
  }
  return currentAttempt.key;
}

/** The attempt reached Stripe (or must not be retried as the same one). */
export function endTipAttempt(): void {
  currentAttempt = null;
}

/** bfcache restore only — never call during active forward checkout. */
export function clearGuestTipCheckoutInFlightForStaleRestore(): void {
  guestTipCheckoutInFlight = false;
}

/**
 * Create a guest Checkout Session (server-owned fees/destination) and hand off to Stripe.
 * Concurrent calls return `"busy"` so only one session is created.
 */
export async function startGuestTipCheckout(
  input: GuestTipCheckoutInput,
  checkoutStartErrorMessage: string,
  checkoutHoldMessage?: string,
): Promise<GuestTipCheckoutResult> {
  if (guestTipCheckoutInFlight) return "busy";
  guestTipCheckoutInFlight = true;
  // Held through the Stripe hand-off; the navigation hold then covers the page until `pagehide`.
  const releaseUpdateBlocker = acquireUpdateBlocker("payment:guest-tip-checkout", { ttlMs: 2 * 60_000 });
  const deadline = new AbortController();
  const deadlineTimer = setTimeout(() => deadline.abort(), GUEST_TIP_CHECKOUT_START_DEADLINE_MS);
  const guestEmail = input.guestEmail?.trim() ? input.guestEmail.trim() : null;
  const presentationLocale = getGuestTipPresentationLocale();
  const idempotencyKey = tipAttemptIdempotencyKey([
    input.businessId,
    input.employeeId,
    Math.round(input.amount * 100),
    input.locationId,
    input.tableId,
    guestEmail?.toLowerCase(),
    presentationLocale,
  ]);
  try {
    const { sessionId, url } = await createTipCheckoutSession(
      {
        amount: input.amount,
        employeeId: input.employeeId,
        businessId: input.businessId,
        tipAmount: input.amount,
        locationId: input.locationId ?? null,
        tableId: input.tableId ?? null,
        guestEmail,
        locale: presentationLocale,
        idempotencyKey,
      },
      { signal: deadline.signal },
    );
    if (!url) {
      toast.error(checkoutStartErrorMessage);
      guestTipCheckoutInFlight = false;
      return "failed";
    }
    setPendingTipFromCheckout({
      sessionId,
      businessId: input.businessId,
      employeeId: input.employeeId,
      employeeName: input.employeeName ?? null,
      amount: input.amount,
    });
    const redirect = performExternalStripeRedirect(url, "checkout", checkoutHoldMessage);
    if (!redirect.ok) {
      toast.error(checkoutStartErrorMessage);
      guestTipCheckoutInFlight = false;
      return "failed";
    }
    // Handed to Stripe: tipping again after coming back is a new tip (new session).
    endTipAttempt();
    return "redirected";
  } catch (err) {
    guestTipCheckoutInFlight = false;
    if (deadline.signal.aborted) {
      logClientError("startGuestTipCheckout.deadline", err);
      // Starting a session never charges: say so, so the guest can safely try again.
      toast.error(i18n.t("tipFlow.payment.checkoutTimeout"));
      return "failed";
    }
    logClientError("startGuestTipCheckout", err);
    toast.error(toUserFriendlyMessage(err));
    return "failed";
  } finally {
    clearTimeout(deadlineTimer);
    releaseUpdateBlocker();
  }
}
