/**
 * Print Studio payment boundary: location / table (area) QR products are Pro (2026-12-02).
 * Unpaid orders created before the change (or before a downgrade) must not be paid or fulfilled:
 * checkout creation, Stripe webhook confirmation (parent + legacy batch) and admin hold release all
 * recheck the business's current entitlement. Main + employee QR orders are unaffected.
 *
 *   CARETIP_ISOLATED_POSTGRES_URL=postgresql://…@127.0.0.1:…/db node scripts/safe-test.mjs test:physical-qr-checkout-entitlement
 *
 * Disposable loopback Postgres only, synthetic fixtures only. Stripe is never contacted.
 */
import assert from "node:assert/strict";
import type Stripe from "stripe";

if (process.env.CARETIP_TEST_ISOLATION !== "1") throw new Error("disposable database only (run through safe-test)");
delete process.env.REDIS_URL;
console.info = () => {};

const { prisma } = await import("../src/prisma.js");
const { getStripeClient, __setPaymentIntentsRetrieveFnForTests } = await import("../src/services/stripe.service.js");
const { createPhysicalQrBatchCheckoutSession } = await import("../src/services/physicalQr/physicalQrBatch.service.js");
const { handlePhysicalQrCheckoutSessionCompleted } = await import("../src/services/physicalQr/physicalQrWebhook.service.js");
const { releasePhysicalQrOrderHold } = await import("../src/services/physicalQr/physicalQrHoldResolution.service.js");
const { provisionInternalBasicSubscription } = await import("../src/services/subscription.service.js");

let passed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${err instanceof Error ? (err.stack ?? err.message).split("\n").slice(0, 3).join(" | ") : String(err)}`);
  }
}
const rejectsWith = (p: Promise<unknown>, code: string) =>
  assert.rejects(p, (err: { code?: string }) => {
    assert.equal(err.code, code);
    return true;
  });

const sfx = Date.now().toString(36);
const PRODUCT = "caretip-a5-flyer-no-address";

// ── Stripe stubs (never contacted) ──
type FakeSession = { id: string; status: string; payment_status: string; amount_total: number; currency: string; url: string; expires_at: number };
const sessions = new Map<string, FakeSession>();
const createCalls: string[] = [];
const expireCalls: string[] = [];
const stripe = getStripeClient() as unknown as { checkout: { sessions: Record<string, unknown> } };
stripe.checkout.sessions.create = async (params: Stripe.Checkout.SessionCreateParams) => {
  const id = `cs_ent_${sfx}_${sessions.size + 1}`;
  createCalls.push(id);
  const amount = (params.line_items?.[0] as { price_data?: { unit_amount?: number } })?.price_data?.unit_amount ?? 0;
  const s: FakeSession = { id, status: "open", payment_status: "unpaid", amount_total: amount, currency: "eur", url: `https://checkout.stripe.test/${id}`, expires_at: Math.floor(Date.now() / 1000) + 86_400 };
  sessions.set(id, s);
  return s;
};
stripe.checkout.sessions.retrieve = async (id: string) => {
  const s = sessions.get(id);
  if (!s) throw Object.assign(new Error("No such checkout session"), { code: "resource_missing", statusCode: 404 });
  return s;
};
stripe.checkout.sessions.expire = async (id: string) => {
  expireCalls.push(id);
  const s = sessions.get(id);
  if (!s) throw Object.assign(new Error("missing"), { statusCode: 404 });
  s.status = "expired";
  return s;
};
const pis = new Map<string, Partial<Stripe.PaymentIntent>>();
__setPaymentIntentsRetrieveFnForTests(async (id) => {
  const p = pis.get(id);
  if (!p) throw Object.assign(new Error("No such payment_intent"), { type: "StripeInvalidRequestError", code: "resource_missing" });
  return { id, object: "payment_intent", metadata: {}, latest_charge: null, ...p } as Stripe.PaymentIntent;
});

// ── synthetic fixtures ──
await prisma.physicalQrProduct.update({ where: { id: PRODUCT }, data: { priceCents: 990, orderable: true } });
async function venue(plan: "basic" | "premium" | "enterprise") {
  const user = await prisma.user.create({ data: { email: `qrent-${plan}-${sfx}@runtime.invalid`, passwordHash: "x", role: "MANAGER", emailVerified: true } });
  const business = await prisma.business.create({ data: { name: `QR Ent ${plan} ${sfx}`, slug: `qrent-${plan}-${sfx}`, userId: user.id } });
  if (plan === "basic") await provisionInternalBasicSubscription(business.id);
  else await prisma.subscription.create({ data: { businessId: business.id, planKey: plan, status: "active", billingCycle: "monthly" } });
  const location = await prisma.location.create({ data: { name: "Legacy terrace", businessId: business.id } });
  const table = await prisma.table.create({ data: { name: "T1", locationId: location.id, qrSlug: `t-ent-${plan}-${sfx}` } });
  return { user, business, location, table };
}
const basic = await venue("basic");
const pro = await venue("premium");
const ent = await venue("enterprise");

let n = 0;
type Ctx = "storefront" | "employee" | "location" | "table";
/** Pre-change unpaid cart: parent order + line items (the current order shape). */
async function cartOrder(v: typeof basic, contexts: Ctx[], opts: { session?: string | null; total?: number } = {}) {
  n += 1;
  return prisma.physicalQrOrder.create({
    data: {
      businessId: v.business.id, userId: v.user.id, productId: PRODUCT, qrContextType: contexts[0]!,
      qrTargetUrlSnapshot: `https://example.test/ent/${sfx}/${n}`, quantity: contexts.length, totalAmount: opts.total ?? 1500, currency: "EUR",
      placedAt: new Date(), processingClass: "WITHIN_24_HOURS", processingDeadlineAt: new Date(Date.now() + 86_400_000),
      processingCopySnapshot: {}, businessNameSnapshot: "QR Ent", paymentStatus: "PENDING", fulfillmentStatus: "PENDING_PAYMENT",
      stripeCheckoutSessionId: opts.session ?? null,
      items: {
        create: contexts.map((c, i) => ({
          productId: PRODUCT, qrContextType: c,
          qrSubjectId: c === "table" ? v.table.id : c === "location" ? v.location.id : null,
          qrTargetUrlSnapshot: `https://example.test/ent/${sfx}/${n}/${i}`, labelSnapshot: c, quantity: 1, unitPrice: 0, totalAmount: 0,
          colorTokensSnapshot: {},
        })),
      },
    },
  });
}
const reload = (id: string) => prisma.physicalQrOrder.findUniqueOrThrow({ where: { id } });
const paidSession = (o: { id: string; businessId: string }, id: string, pi: string, amount = 1500, extra: Record<string, string> = {}) =>
  ({ id, object: "checkout.session", amount_total: amount, currency: "eur", payment_status: "paid", status: "complete", payment_intent: pi, created: Math.floor(Date.now() / 1000) - 60, metadata: { source: "physical_qr_order", orderId: o.id, businessId: o.businessId, ...extra } }) as unknown as Stripe.Checkout.Session;
const openDiscrepancies = (orderId: string) =>
  prisma.paymentDiscrepancy.findMany({ where: { status: "open", OR: [{ physicalQrOrderId: orderId }, { subjectKey: `qr_order:${orderId}` }] }, select: { kind: true, details: true } });

// ── checkout creation ──
for (const ctx of ["table", "location"] as const) {
  await check(`K1 Basic: checkout of an unpaid pre-change ${ctx} QR order → PLAN_CAPABILITY_REQUIRED, no session`, async () => {
    const o = await cartOrder(basic, ["storefront", ctx]);
    createCalls.length = 0;
    await rejectsWith(createPhysicalQrBatchCheckoutSession({ businessId: basic.business.id, userId: basic.user.id, orderId: o.id }), "PLAN_CAPABILITY_REQUIRED");
    assert.equal(createCalls.length, 0, "no Stripe session created");
    const after = await reload(o.id);
    assert.equal(after.paymentStatus, "PENDING", "order untouched (not deleted, not altered)");
    assert.equal(after.stripeCheckoutSessionId, null);
  });
}

await check("K2 Basic: a still-open pre-change Stripe session is expired on the refused checkout attempt", async () => {
  const sid = `cs_pre_${sfx}`;
  sessions.set(sid, { id: sid, status: "open", payment_status: "unpaid", amount_total: 1500, currency: "eur", url: `https://checkout.stripe.test/${sid}`, expires_at: Math.floor(Date.now() / 1000) + 86_400 });
  const o = await cartOrder(basic, ["table"], { session: sid });
  expireCalls.length = 0;
  await rejectsWith(createPhysicalQrBatchCheckoutSession({ businessId: basic.business.id, userId: basic.user.id, orderId: o.id }), "PLAN_CAPABILITY_REQUIRED");
  assert.deepEqual(expireCalls, [sid], "open session expired, cannot be paid at Stripe");
  assert.equal(sessions.get(sid)?.status, "expired");
});

await check("K3 Basic: main + employee QR order checkout still works", async () => {
  const o = await cartOrder(basic, ["storefront", "employee"]);
  createCalls.length = 0;
  const r = await createPhysicalQrBatchCheckoutSession({ businessId: basic.business.id, userId: basic.user.id, orderId: o.id });
  assert.ok(r.sessionId || r.zeroCost, JSON.stringify(r));
  assert.equal((await reload(o.id)).paymentStatus === "PENDING" || r.zeroCost === true, true);
});

for (const v of [pro, ent]) {
  await check(`K4 ${v === pro ? "Pro" : "Enterprise"}: location + table QR order checkout works`, async () => {
    const o = await cartOrder(v, ["table", "location", "storefront"]);
    const r = await createPhysicalQrBatchCheckoutSession({ businessId: v.business.id, userId: v.user.id, orderId: o.id });
    assert.ok(r.sessionId || r.zeroCost, JSON.stringify(r));
  });
}

await check("K5 order ownership: another business cannot checkout this order", async () => {
  const o = await cartOrder(pro, ["table"]);
  await rejectsWith(createPhysicalQrBatchCheckoutSession({ businessId: ent.business.id, userId: ent.user.id, orderId: o.id }), "ORDER_NOT_FOUND");
});

// ── webhook confirmation ──
await check("W1 Basic: Stripe payment of a pre-change table QR order → IN_REVIEW (never fulfilled) + plan finding", async () => {
  const o = await cartOrder(basic, ["storefront", "table"], { session: `cs_w1_${sfx}` });
  const pi = `pi_w1_${sfx}`;
  pis.set(pi, { status: "succeeded", amount: 1500, amount_received: 1500, currency: "eur" });
  const out = await handlePhysicalQrCheckoutSessionCompleted(paidSession(o, `cs_w1_${sfx}`, pi));
  assert.equal(out.review, true, JSON.stringify(out));
  const after = await reload(o.id);
  assert.equal(after.paymentStatus, "IN_REVIEW");
  assert.equal(after.fulfillmentStatus, "PENDING_PAYMENT", "not moved to PROCESSING");
  assert.equal(after.stripePaymentIntentId, pi, "payment reference kept for refund/review");
  const kinds = (await openDiscrepancies(o.id)).map((d) => d.kind).sort();
  assert.deepEqual(kinds, ["payment_needs_review", "plan_capability_required"]);
  const replay = await handlePhysicalQrCheckoutSessionCompleted(paidSession(o, `cs_w1_${sfx}`, pi));
  assert.equal(replay.duplicate, true, "webhook replay is idempotent");
});

await check("W2 Basic: admin cannot release the entitlement hold, even after resolving the finding", async () => {
  const o = await prisma.physicalQrOrder.findFirstOrThrow({ where: { stripeCheckoutSessionId: `cs_w1_${sfx}` } });
  const admin = await prisma.user.create({ data: { email: `qrent-admin-${sfx}@runtime.invalid`, passwordHash: "x", role: "SUPER_ADMIN", emailVerified: true } });
  const body = { orderId: o.id, adminUserId: admin.id, reason: "Reviewed the payment against the order.", expectedPaymentStatus: "IN_REVIEW" };
  await rejectsWith(releasePhysicalQrOrderHold(body), "OPEN_PAYMENT_DISCREPANCY");
  await prisma.paymentDiscrepancy.updateMany({ where: { physicalQrOrderId: o.id, kind: "plan_capability_required" }, data: { status: "resolved", resolvedAt: new Date() } });
  await rejectsWith(releasePhysicalQrOrderHold(body), "PLAN_CAPABILITY_REQUIRED");
  assert.equal((await reload(o.id)).paymentStatus, "IN_REVIEW");
});

await check("W3 Pro: Stripe payment of a location + table order → PAID / PROCESSING", async () => {
  const o = await cartOrder(pro, ["location", "table"], { session: `cs_w3_${sfx}` });
  const pi = `pi_w3_${sfx}`;
  pis.set(pi, { status: "succeeded", amount: 1500, amount_received: 1500, currency: "eur" });
  const out = await handlePhysicalQrCheckoutSessionCompleted(paidSession(o, `cs_w3_${sfx}`, pi));
  assert.equal(out.ok, true);
  assert.notEqual(out.review, true, JSON.stringify(out));
  const after = await reload(o.id);
  assert.equal(after.paymentStatus, "PAID");
  assert.equal(after.fulfillmentStatus, "PROCESSING");
});

await check("W4 Basic: Stripe payment of a main + employee order → PAID (unaffected)", async () => {
  const o = await cartOrder(basic, ["storefront", "employee"], { session: `cs_w4_${sfx}` });
  const pi = `pi_w4_${sfx}`;
  pis.set(pi, { status: "succeeded", amount: 1500, amount_received: 1500, currency: "eur" });
  await handlePhysicalQrCheckoutSessionCompleted(paidSession(o, `cs_w4_${sfx}`, pi));
  assert.equal((await reload(o.id)).paymentStatus, "PAID");
});

await check("W5 Basic: legacy multi-order batch session with a table order is not marked paid", async () => {
  const a = await cartOrder(basic, ["storefront"], { total: 700 });
  const b = await cartOrder(basic, ["table"], { total: 800 });
  const pi = `pi_w5_${sfx}`;
  const out = await handlePhysicalQrCheckoutSessionCompleted(paidSession(a, `cs_w5_${sfx}`, pi, 1500, { orderIds: `${a.id},${b.id}` }));
  assert.equal(out.review, true, JSON.stringify(out));
  assert.equal(out.reason, "plan_capability_required");
  assert.equal((await reload(a.id)).paymentStatus, "PENDING");
  assert.equal((await reload(b.id)).paymentStatus, "PENDING");
});

await check("W6 already-paid historical order is not altered by a replayed webhook after the plan change", async () => {
  const o = await cartOrder(basic, ["table"], { session: `cs_w6_${sfx}` });
  const pi = `pi_w6_${sfx}`;
  await prisma.physicalQrOrder.update({ where: { id: o.id }, data: { paymentStatus: "PAID", fulfillmentStatus: "PROCESSING", stripePaymentIntentId: pi, paidAt: new Date() } });
  pis.set(pi, { status: "succeeded", amount: 1500, amount_received: 1500, currency: "eur" });
  const out = await handlePhysicalQrCheckoutSessionCompleted(paidSession(o, `cs_w6_${sfx}`, pi));
  assert.equal(out.duplicate, true);
  const after = await reload(o.id);
  assert.equal(after.paymentStatus, "PAID", "historical paid order unchanged");
  assert.equal(after.fulfillmentStatus, "PROCESSING");
});

await check("W7 upgrade path: once the business is Pro, the held order can be released by an admin", async () => {
  const o = await prisma.physicalQrOrder.findFirstOrThrow({ where: { stripeCheckoutSessionId: `cs_w1_${sfx}` } });
  await prisma.subscription.update({ where: { businessId: basic.business.id }, data: { planKey: "premium" } });
  try {
    const admin = await prisma.user.findFirstOrThrow({ where: { email: `qrent-admin-${sfx}@runtime.invalid` } });
    const r = await releasePhysicalQrOrderHold({ orderId: o.id, adminUserId: admin.id, reason: "Business upgraded to Pro; payment verified.", expectedPaymentStatus: "IN_REVIEW" });
    assert.equal(r.paymentStatus, "PAID");
  } finally {
    await prisma.subscription.update({ where: { businessId: basic.business.id }, data: { planKey: "basic" } });
  }
});

await prisma.$disconnect();
console.log(failures.length ? `\n${failures.length} failed, ${passed} passed` : `\nphysical-qr-checkout-entitlement: ok (${passed} checks)`);
process.exit(failures.length ? 1 : 0);
