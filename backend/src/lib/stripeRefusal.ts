/**
 * Classifying a failed Stripe request for idempotency purposes.
 *
 * Stripe stores the result of a request under its idempotency key for 24 hours, including definite
 * refusals (4xx), and replays that stored result for any later request with the same key. A retry
 * after a definite refusal therefore needs a NEW key, or it can never succeed within that window.
 *
 * A definite refusal proves nothing was executed: a 4xx other than 409 (409 = a concurrent request with
 * the same key is still in progress). Anything else — network errors, timeouts, 5xx, 409, errors without
 * a status code — is UNCERTAIN: Stripe may have executed the request, so the retry must reuse the same
 * key (Stripe then returns the original result) and/or look the operation up first.
 */
export function isDefiniteStripeRefusal(err: unknown): boolean {
  const status = (err as { statusCode?: unknown })?.statusCode;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 409;
}
