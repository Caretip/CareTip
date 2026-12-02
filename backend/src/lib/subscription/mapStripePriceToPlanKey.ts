import type { SubscriptionPlanKey } from "@prisma/client";
import type Stripe from "stripe";
import {
  buildStripePriceToPlanKeyMap,
  normalizeStripePriceIdEnv,
} from "./stripePricePlanCatalog.js";

/**
 * Fail closed (audit F6, 2026-12-02): a plan is granted only for a Stripe Price ID in CareTip's own
 * catalog (KNOWN_STRIPE_PRICE_TO_PLAN_KEY + the STRIPE_PRICE_PREMIUM_* env prices). Price or
 * Subscription metadata is never trusted to decide the plan — a price created in the Stripe
 * Dashboard (or metadata edited there) must not silently grant Pro or Enterprise.
 */
export class UnknownStripePriceError extends Error {
  readonly code = "UNKNOWN_STRIPE_PRICE" as const;
  constructor(readonly priceId: string) {
    super(`Unknown Stripe price id: ${priceId}`);
    this.name = "UnknownStripePriceError";
  }
}

export function isUnknownStripePriceError(err: unknown): err is UnknownStripePriceError {
  return err instanceof UnknownStripePriceError;
}

function lookupPlanKeyForPriceId(priceId: string): SubscriptionPlanKey | undefined {
  return buildStripePriceToPlanKeyMap()[normalizeStripePriceIdEnv(priceId) ?? priceId];
}

/** Resolve Stripe Price → SubscriptionPlanKey from the catalog only. Throws UnknownStripePriceError. */
export function mapStripePriceToPlanKey(price: Stripe.Price | string): SubscriptionPlanKey {
  const priceId = typeof price === "string" ? price : price.id;
  const fromMap = lookupPlanKeyForPriceId(priceId);
  if (fromMap) return fromMap;
  throw new UnknownStripePriceError(priceId);
}

export type PlanKeyResolutionSource = "price";

export type PlanKeyResolution = {
  planKey: SubscriptionPlanKey;
  source: PlanKeyResolutionSource;
};

/** Plan of a Stripe Subscription = plan of its (first) catalog Price. No metadata fallback. */
export function resolvePlanKeyForStripeSubscription(
  _sub: Stripe.Subscription,
  price: Stripe.Price | string,
): PlanKeyResolution {
  return { planKey: mapStripePriceToPlanKey(price), source: "price" };
}

export { buildStripePriceToPlanKeyMap, KNOWN_STRIPE_PRICE_TO_PLAN_KEY } from "./stripePricePlanCatalog.js";
