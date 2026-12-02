import type Stripe from "stripe";
import { prisma } from "../prisma.js";
import { recordPaymentDiscrepancy } from "./payments/paymentDiscrepancy.service.js";
import { downgradeToInternalBasic, type SubscriptionAuditType } from "./subscription.service.js";

/** Stripe statuses that still grant access. Anything else ends access (safe without knowing the plan). */
const ACCESS_GRANTING_STRIPE_STATUSES = new Set(["trialing", "active", "past_due"]);

export type UnknownStripePriceOutcome = "ignored" | "mirror_removed";

/**
 * Fail-closed handling of a Stripe Subscription whose Price is not in CareTip's catalog (audit F6).
 *
 * - Never creates or upgrades an entitlement (the plan cannot be known; metadata is not trusted).
 * - Records an open payment discrepancy (`subscription` / `unknown_stripe_price`, one per Stripe
 *   subscription, idempotent) so an operator maps the price or corrects the subscription.
 * - Still ends access when Stripe says the subscription no longer grants it, but only for the mirror
 *   row of this business that points at this exact Stripe subscription.
 */
export async function failClosedForUnknownStripePrice(params: {
  businessId: string;
  sub: Stripe.Subscription;
  priceId: string;
  source: string;
  auditType: SubscriptionAuditType;
  stripeEventId?: string | null;
  billingWebhookClaimToken?: string | null;
}): Promise<UnknownStripePriceOutcome> {
  const { sub } = params;
  await recordPaymentDiscrepancy({
    workflow: "subscription",
    kind: "unknown_stripe_price",
    subjectKey: `stripe_subscription:${sub.id}`,
    businessId: params.businessId,
    details: {
      priceId: params.priceId,
      stripeSubscriptionId: sub.id,
      stripeStatus: sub.status,
      source: params.source,
      // Recorded for the operator only — never used to grant a plan.
      metadataPlanKey: sub.metadata?.caretipPlanKey ?? null,
    },
  });
  console.error("[subscription] unknown Stripe price: entitlement not granted", {
    businessId: params.businessId,
    stripeSubscriptionId: sub.id,
    priceId: params.priceId,
    stripeStatus: sub.status,
    source: params.source,
  });

  if (ACCESS_GRANTING_STRIPE_STATUSES.has(sub.status)) return "ignored";

  const row = await prisma.subscription.findUnique({
    where: { businessId: params.businessId },
    select: { id: true, businessId: true, stripeSubscriptionId: true },
  });
  if (!row || row.stripeSubscriptionId !== sub.id) return "ignored";
  await downgradeToInternalBasic({
    subscriptionRowId: row.id,
    businessId: row.businessId,
    auditType: params.auditType,
    stripeEventId: params.stripeEventId ?? null,
    auditPayload: { source: params.source, stripeSubscriptionId: sub.id, stripeStatus: sub.status, unknownPriceId: params.priceId },
    reason: "stripe_subscription_ended",
    billingWebhookClaimToken: params.billingWebhookClaimToken,
  });
  return "mirror_removed";
}

/** First item price id of a Stripe Subscription (string or expanded Price). */
export function stripeSubscriptionPriceId(sub: Stripe.Subscription): string {
  const p = sub.items?.data?.[0]?.price;
  return (typeof p === "string" ? p : p?.id) ?? "unknown";
}
