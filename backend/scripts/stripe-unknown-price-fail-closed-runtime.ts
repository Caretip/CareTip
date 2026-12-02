/**
 * Audit F6 (2026-12-02): an unrecognised Stripe Price must never grant Pro / Enterprise.
 * Plans come only from CareTip's price catalog (+ STRIPE_PRICE_PREMIUM_* env prices); Price and
 * Subscription metadata are ignored for plan decisions. Unknown prices record a payment discrepancy,
 * leave entitlements unchanged, and may only END access when Stripe says the subscription ended.
 *
 *   node scripts/safe-test.mjs test:stripe-unknown-price-fail-closed
 *
 * Disposable loopback Postgres only. Stripe is never contacted: every Stripe call is stubbed.
 */
import assert from "node:assert/strict";
import type Stripe from "stripe";

process.env.SUBSCRIPTION_BILLING_ENABLED = "true";
process.env.STRIPE_PRICE_PREMIUM_MONTHLY = "price_f6_premium_monthly";
process.env.STRIPE_PRICE_PREMIUM_YEARLY = "price_f6_premium_yearly";
if (process.env.CARETIP_TEST_ISOLATION !== "1") throw new Error("disposable database only (run through safe-test)");
console.info = () => {};

const { prisma } = await import("../src/prisma.js");
const { provisionInternalBasicSubscription } = await import("../src/services/subscription.service.js");
const { resolveSubscriptionEntitlements } = await import("../src/services/subscriptionEntitlement.service.js");
const { __setSubscriptionRetrieveFnForTests } = await import("../src/services/subscriptionStripeSync.js");
const { handleStripeBillingWebhookEvent } = await import("../src/services/stripeBillingWebhook.service.js");
const { mapStripePriceToPlanKey, resolvePlanKeyForStripeSubscription, UnknownStripePriceError, KNOWN_STRIPE_PRICE_TO_PLAN_KEY } =
  await import("../src/lib/subscription/mapStripePriceToPlanKey.js");

let count = 0;
const failures: string[] = [];
async function test(name: string, fn: () => Promise<void> | void) {
  count++;
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const sfx = Date.now().toString(36);
const now = Math.floor(Date.now() / 1000);
const UNKNOWN = "price_f6_dashboard_created_unknown";
const stripeSubs = new Map<string, Stripe.Subscription>();
__setSubscriptionRetrieveFnForTests(async (id) => {
  const s = stripeSubs.get(id);
  if (!s) throw Object.assign(new Error("No such subscription"), { code: "resource_missing", statusCode: 404 });
  return structuredClone(s);
});
function sub(id: string, businessId: string, status: string, priceId: string, planMeta = "enterprise", priceMeta: Record<string, string> = {}): Stripe.Subscription {
  return {
    id, object: "subscription", status, customer: `cus_${businessId}`,
    cancel_at_period_end: false, current_period_start: now - 86_400, current_period_end: now + 29 * 86_400,
    canceled_at: status === "canceled" ? now : null, ended_at: status === "canceled" ? now : null,
    trial_start: null, trial_end: null, created: now - 86_400,
    metadata: { caretipBusinessId: businessId, caretipPlanKey: planMeta },
    items: { data: [{ price: { id: priceId, recurring: { interval: "month" }, metadata: priceMeta } }] },
  } as unknown as Stripe.Subscription;
}
let seq = 0;
const event = (type: string, object: unknown) =>
  ({ id: `evt_f6_${sfx}_${++seq}`, type, created: now, livemode: false, data: { object } }) as unknown as Stripe.Event;
async function business(tag: string) {
  const user = await prisma.user.create({ data: { email: `f6-${tag}-${sfx}@runtime.invalid`, passwordHash: "x", role: "MANAGER", emailVerified: true } });
  const b = await prisma.business.create({ data: { name: `F6 ${tag}`, slug: `f6-${tag}-${sfx}`, userId: user.id } });
  await provisionInternalBasicSubscription(b.id);
  return b;
}
const ent = (businessId: string) => resolveSubscriptionEntitlements(businessId);
const discrepancies = (businessId: string) =>
  prisma.paymentDiscrepancy.findMany({ where: { businessId, kind: "unknown_stripe_price" }, select: { status: true, details: true } });

// ── mapping (unit) ──
await test("F6.1 catalog prices still map (every known price, plus the env Pro prices)", () => {
  for (const [priceId, planKey] of Object.entries(KNOWN_STRIPE_PRICE_TO_PLAN_KEY)) {
    assert.equal(mapStripePriceToPlanKey(priceId), planKey, priceId);
  }
  assert.equal(mapStripePriceToPlanKey("price_f6_premium_monthly"), "premium");
  assert.equal(mapStripePriceToPlanKey("price_f6_premium_yearly"), "premium");
});

await test("F6.2 Price metadata cannot override the catalog (known Pro price tagged 'enterprise' stays Pro)", () => {
  const price = { id: "price_f6_premium_monthly", metadata: { caretipPlanKey: "enterprise" } } as unknown as Stripe.Price;
  assert.equal(mapStripePriceToPlanKey(price), "premium");
});

await test("F6.3 unknown price fails closed even with Price or Subscription metadata claiming a plan", () => {
  assert.throws(() => mapStripePriceToPlanKey(UNKNOWN), UnknownStripePriceError);
  const tagged = { id: UNKNOWN, metadata: { caretipPlanKey: "enterprise" } } as unknown as Stripe.Price;
  assert.throws(() => mapStripePriceToPlanKey(tagged), UnknownStripePriceError);
  assert.throws(() => resolvePlanKeyForStripeSubscription(sub("sub_x", "b", "active", UNKNOWN, "premium"), UNKNOWN), UnknownStripePriceError);
});

// ── webhook lifecycle (end to end through the billing webhook handler) ──
await test("F6.4 subscription.created with an unknown price never activates Pro/Enterprise; discrepancy recorded", async () => {
  const b = await business("create");
  const s = sub(`sub_f6_create_${sfx}`, b.id, "active", UNKNOWN, "enterprise", { caretipPlanKey: "enterprise" });
  stripeSubs.set(s.id, s);
  const result = await handleStripeBillingWebhookEvent(event("customer.subscription.created", s));
  assert.ok(result, "webhook handled (acknowledged, not a crash)");
  const e = await ent(b.id);
  assert.equal(e.subscriptionTier, "basic", `tier ${e.subscriptionTier}`);
  assert.equal(e.capabilities.includes("locationQr"), false);
  const d = await discrepancies(b.id);
  assert.equal(d.length, 1, "one open discrepancy");
  assert.equal(d[0].status, "open");
  assert.equal((d[0].details as Record<string, unknown>).priceId, UNKNOWN);
  // Replays do not duplicate the discrepancy.
  await handleStripeBillingWebhookEvent(event("customer.subscription.updated", s));
  assert.equal((await discrepancies(b.id)).length, 1, "idempotent discrepancy");
});

await test("F6.5 valid Pro payment still activates Pro (catalog price)", async () => {
  const b = await business("valid");
  const s = sub(`sub_f6_valid_${sfx}`, b.id, "active", "price_f6_premium_monthly", "premium");
  stripeSubs.set(s.id, s);
  await handleStripeBillingWebhookEvent(event("customer.subscription.created", s));
  const e = await ent(b.id);
  assert.equal(e.subscriptionTier, "premium");
  assert.ok(e.capabilities.includes("locationQr") && e.capabilities.includes("tableQr"));
  assert.equal((await discrepancies(b.id)).length, 0);
});

await test("F6.6 Pro subscription switched to an unknown price (e.g. Enterprise-tagged in the Dashboard): plan unchanged, flagged", async () => {
  const b = await business("switch");
  const id = `sub_f6_switch_${sfx}`;
  stripeSubs.set(id, sub(id, b.id, "active", "price_f6_premium_monthly", "premium"));
  await handleStripeBillingWebhookEvent(event("customer.subscription.created", stripeSubs.get(id)));
  assert.equal((await ent(b.id)).subscriptionTier, "premium");
  stripeSubs.set(id, sub(id, b.id, "active", UNKNOWN, "enterprise"));
  await handleStripeBillingWebhookEvent(event("customer.subscription.updated", stripeSubs.get(id)));
  assert.equal((await ent(b.id)).subscriptionTier, "premium", "not upgraded to enterprise");
  assert.equal((await discrepancies(b.id)).length, 1);
});

await test("F6.7 unknown-price subscription that ended still ENDS access (safe without knowing the plan)", async () => {
  const b = await business("ended");
  const id = `sub_f6_ended_${sfx}`;
  stripeSubs.set(id, sub(id, b.id, "active", "price_f6_premium_monthly", "premium"));
  await handleStripeBillingWebhookEvent(event("customer.subscription.created", stripeSubs.get(id)));
  assert.equal((await ent(b.id)).subscriptionTier, "premium");
  stripeSubs.set(id, sub(id, b.id, "canceled", UNKNOWN, "premium"));
  await handleStripeBillingWebhookEvent(event("customer.subscription.deleted", stripeSubs.get(id)));
  const e = await ent(b.id);
  assert.equal(e.subscriptionTier, "basic", `tier ${e.subscriptionTier}`);
  assert.equal((await prisma.subscription.findUniqueOrThrow({ where: { businessId: b.id } })).planKey, "basic");
});

await test("F6.8 invoice.payment_failed on an unknown-price subscription: no crash, no grant, flagged", async () => {
  const b = await business("invfail");
  const id = `sub_f6_inv_${sfx}`;
  stripeSubs.set(id, sub(id, b.id, "active", "price_f6_premium_monthly", "premium"));
  await handleStripeBillingWebhookEvent(event("customer.subscription.created", stripeSubs.get(id)));
  stripeSubs.set(id, sub(id, b.id, "past_due", UNKNOWN, "enterprise"));
  await handleStripeBillingWebhookEvent(event("invoice.payment_failed", { id: `in_f6_${sfx}`, object: "invoice", subscription: id, attempt_count: 1, amount_due: 2900 }));
  assert.equal((await ent(b.id)).subscriptionTier, "premium", "unchanged (still the known Pro mirror)");
  assert.equal((await discrepancies(b.id)).length, 1);
});

await test("F6.9 wrong-business metadata on an unknown-price subscription changes nothing for either business", async () => {
  const a = await business("owner");
  const other = await business("victim");
  const s = sub(`sub_f6_cross_${sfx}`, a.id, "active", UNKNOWN, "enterprise");
  (s.metadata as Record<string, string>).caretipBusinessId = a.id;
  stripeSubs.set(s.id, s);
  await handleStripeBillingWebhookEvent(event("customer.subscription.created", s));
  assert.equal((await ent(a.id)).subscriptionTier, "basic");
  assert.equal((await ent(other.id)).subscriptionTier, "basic");
  assert.equal((await discrepancies(other.id)).length, 0);
});

__setSubscriptionRetrieveFnForTests(null);
await prisma.$disconnect();
console.log(failures.length ? `\n${failures.length} of ${count} failed` : `\nstripe-unknown-price-fail-closed: ok (${count} checks)`);
process.exit(failures.length ? 1 : 0);
