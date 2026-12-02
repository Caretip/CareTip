/**
 * Independent financial review remediation (2026-11-29): M1–M3 and L2–L5, L7, L9.
 *
 *   CARETIP_ISOLATED_POSTGRES_URL=postgresql://…@127.0.0.1:…/db node scripts/safe-test.mjs test:financial-review-remediation
 *
 * Disposable loopback Postgres, synthetic data only. Every Stripe call is a deterministic mock. The
 * reversal mock models Stripe idempotency precisely: a key replays its first outcome — success OR
 * error — so a retry with the same key after a definite refusal gets the cached refusal back.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type Stripe from "stripe";
import { prisma } from "../src/prisma.js";
import { __setApplicationFeeEvidenceFnForTests, __setRefundsRetrieveFnForTests, type ApplicationFeeEvidence } from "../src/services/stripe.service.js";
import {
  __setEmployeeTipTransferListReversalsFnForTests,
  __setEmployeeTipTransferRetrieveFnForTests,
  __setEmployeeTipTransferReversalFnForTests,
} from "../src/services/employeeTipRelease.service.js";
import { upsertStripeRefundEvent, recheckRefundAllocations } from "../src/services/finance/tipRefunds.service.js";
import { PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED, recheckPlatformHoldRefundReversals } from "../src/services/finance/platformHoldRefundReversal.service.js";
import { executeRecoveryAction, PaymentRecoveryError } from "../src/services/payments/paymentRecovery.service.js";
import * as distribution from "../src/services/tipDistribution.service.js";
import { listEmployeePayableActivityForEmployee } from "../src/services/employeeTipPayable.service.js";
import { requirePlatformAdmin } from "../src/middleware/auth.middleware.js";
import { postDiscrepancyAction } from "../src/controllers/platformPaymentDiscrepancies.controller.js";
import { exportTransactions } from "../src/controllers/transactions.controller.js";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");

let passed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${err instanceof Error ? (err.stack ?? err.message).split("\n").slice(0, 4).join(" | ") : String(err)}`);
  }
}
async function rejectsWith(code: string, fn: () => Promise<unknown>): Promise<PaymentRecoveryError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof PaymentRecoveryError, `expected PaymentRecoveryError(${code}), got ${String(err)}`);
    assert.equal(err.code, code);
    return err;
  }
  assert.fail(`expected rejection ${code}`);
}

// ─────────────────────────────── Stripe mocks ───────────────────────────────
const feeRefunded = new Map<string, number>();
const feeUnavailable = new Set<string>();
__setApplicationFeeEvidenceFnForTests(async ({ chargeId }): Promise<ApplicationFeeEvidence> => {
  // Like production: no charge is a permanent failure (no_charge_on_payment_intent); an outage is transient.
  if (!chargeId) return { kind: "unavailable", reason: "no_charge_on_payment_intent", transient: false };
  if (feeUnavailable.has(chargeId)) return { kind: "unavailable", reason: "stubbed_unavailable", transient: true };
  return { kind: "stripe", applicationFeeId: `fee_${chargeId}`, feeAmountCents: 149, feeRefundedCents: feeRefunded.get(chargeId) ?? 0, currency: "eur" };
});
const refundObjects = new Map<string, { amount: number; status: string }>();
__setRefundsRetrieveFnForTests(async (id) => {
  const r = refundObjects.get(id);
  return { id, object: "refund", amount: r?.amount ?? 0, status: r?.status ?? "succeeded", transfer_reversal: { id: `trr_${id}`, object: "transfer_reversal", amount: r?.amount ?? 0 } } as unknown as Stripe.Refund;
});

type MockTransfer = { amount: number; amount_reversed: number; destination: string; reversals: Array<{ id: string; amount: number; metadata: Record<string, string> }> };
const transfers = new Map<string, MockTransfer>();
const reversalCalls: Array<{ transferId: string; amount: number; key: string }> = [];
/** Stripe idempotency cache: first outcome per key, replayed for later requests with that key. */
const keyCache = new Map<string, { ok: { id: string; amount: number } } | { err: Error }>();
type Mode = "ok" | "definite_fail" | "uncertain_executed" | "uncertain_not_executed";
let nextModes: Mode[] = [];
let beforeReversal: (() => Promise<void>) | null = null;
__setEmployeeTipTransferRetrieveFnForTests(async (id) => {
  const t = transfers.get(id);
  if (!t) throw new Error("no such transfer");
  return { id, amount: t.amount, amount_reversed: t.amount_reversed, destination: t.destination, currency: "eur" };
});
__setEmployeeTipTransferListReversalsFnForTests(async (id) => transfers.get(id)?.reversals ?? []);
const reversalMock = async (transferId: string, params: Stripe.TransferReversalCreateParams, options: Stripe.RequestOptions) => {
  const key = String(options.idempotencyKey);
  const cached = keyCache.get(key);
  if (cached) {
    if ("err" in cached) throw cached.err;
    return cached.ok;
  }
  if (beforeReversal) {
    const hook = beforeReversal;
    beforeReversal = null;
    await hook();
  }
  const mode = nextModes.shift() ?? "ok";
  if (mode === "definite_fail") {
    const err = Object.assign(new Error("Insufficient available funds in the connected account"), { type: "StripeInvalidRequestError", statusCode: 400, code: "balance_insufficient" });
    keyCache.set(key, { err });
    throw err;
  }
  if (mode === "uncertain_not_executed") {
    // Network failure before Stripe saw it: nothing cached, nothing executed.
    throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
  }
  const t = transfers.get(transferId)!;
  const amount = Number(params.amount);
  if (amount > t.amount - t.amount_reversed) {
    const err = Object.assign(new Error("Amount exceeds the reversible amount"), { type: "StripeInvalidRequestError", statusCode: 400 });
    keyCache.set(key, { err });
    throw err;
  }
  reversalCalls.push({ transferId, amount, key });
  t.amount_reversed += amount;
  const rev = { id: `trr_rem_${reversalCalls.length}`, amount, metadata: (params.metadata ?? {}) as Record<string, string> };
  t.reversals.push(rev);
  keyCache.set(key, { ok: { id: rev.id, amount } });
  if (mode === "uncertain_executed") {
    // Stripe executed it; the response was lost (timeout). No status code.
    throw Object.assign(new Error("socket hang up"), { type: "StripeConnectionError" });
  }
  return { id: rev.id, amount };
};
__setEmployeeTipTransferReversalFnForTests(reversalMock);

// ─────────────────────────────── fixtures ───────────────────────────────
const sfx = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const admin = await prisma.user.create({ data: { email: `frr-admin-${sfx}@example.com`, passwordHash: "x", role: "SUPER_ADMIN", isPlatformAdmin: true, emailVerified: true, isActive: true } });
const managerUser = await prisma.user.create({ data: { email: `frr-mgr-${sfx}@example.com`, passwordHash: "x", role: "MANAGER", emailVerified: true, hasCompletedOnboarding: true, onboardingCompletedAt: new Date() } });
const business = await prisma.business.create({ data: { name: `FRR ${sfx}`, slug: `frr-${sfx}`, userId: managerUser.id, employeeTipPayoutMode: "business_distribution" } });
const empA = await prisma.employee.create({ data: { name: "FRR A", jobTitle: "Server", businessId: business.id } });
const empB = await prisma.employee.create({ data: { name: "FRR B", jobTitle: "Server", businessId: business.id } });
const manager2 = await prisma.user.create({ data: { email: `frr-mgr2-${sfx}@example.com`, passwordHash: "x", role: "MANAGER", emailVerified: true, hasCompletedOnboarding: true, onboardingCompletedAt: new Date() } });
const business2 = await prisma.business.create({ data: { name: `FRR2 ${sfx}`, slug: `frr2-${sfx}`, userId: manager2.id, employeeTipPayoutMode: "business_distribution" } });
const empC = await prisma.employee.create({ data: { name: "FRR C", jobTitle: "Host", businessId: business2.id } });

type Model = "destination_employee" | "destination_business" | "platform_hold";
let seq = 0;
async function tip(model: Model, grossCents = 1000, opts?: { released?: boolean; biz?: { id: string }; emp?: { id: string }; stripeTransferAmount?: number }) {
  seq += 1;
  const biz = opts?.biz ?? business;
  const emp = opts?.emp ?? empA;
  const pi = `pi_frr_${sfx}_${seq}`;
  const charge = `ch_frr_${sfx}_${seq}`;
  const t = await prisma.transaction.create({ data: { amount: grossCents / 100, status: "success", businessId: biz.id, employeeId: emp.id, stripePaymentIntentId: pi } });
  const fee = Math.floor((grossCents * 10) / 100) + 49;
  const payable = grossCents - fee;
  const transferId = `tr_frr_${sfx}_${seq}`;
  const released = model === "platform_hold" && opts?.released === true;
  if (released) transfers.set(transferId, { amount: opts?.stripeTransferAmount ?? payable, amount_reversed: 0, destination: `acct_emp_${sfx}`, reversals: [] });
  const p = await prisma.employeeTipPayable.create({
    data: {
      transactionId: t.id, businessId: biz.id, employeeId: emp.id,
      routingMode: model === "destination_business" ? "business_distribution" : "direct_to_employee",
      chargeModel: model,
      status: model === "destination_employee" ? "destination_settled" : model === "destination_business" ? "held_business" : released ? "transferred" : "held_platform",
      grossCents, platformFeeCents: fee, payableCents: payable,
      transferredCents: model === "destination_employee" ? payable : released ? payable : 0,
      stripePaymentIntentId: pi, stripeChargeId: charge,
      stripeDestinationAccountId: model === "platform_hold" ? `acct_emp_${sfx}` : `acct_dest_${sfx}`,
      stripeTransferId: model === "platform_hold" ? (released ? transferId : null) : `tr_dest_${sfx}_${seq}`,
    },
  });
  return { tipId: t.id, pi, charge, payableId: p.id, transferId, fee, payable };
}
let refundSeq = 0;
async function refund(t: { pi: string; charge: string }, cents: number, status = "succeeded", id?: string) {
  refundSeq += 1;
  const rid = id ?? `re_frr_${sfx}_${refundSeq}`;
  refundObjects.set(rid, { amount: cents, status });
  await upsertStripeRefundEvent({ stripeRefundId: rid, stripePaymentIntentId: t.pi, stripeChargeId: t.charge, amountCents: cents, currency: "eur", status, occurredAt: new Date() });
  return rid;
}
const row = (payableId: string) => prisma.employeeTipPayable.findUniqueOrThrow({ where: { id: payableId } });
const disc = (payableId: string, kind: string) => prisma.paymentDiscrepancy.findFirst({ where: { subjectKey: `payable:${payableId}`, kind } });
const requiredOf = async (payableId: string) =>
  Number(((await disc(payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))?.details as Record<string, unknown> | null)?.requiredCents ?? NaN);
const approve = (discrepancyId: string, approvedAmountCents: unknown, note = "approve the employee refund share") =>
  executeRecoveryAction({ discrepancyId, action: "approve_reversal", actorUserId: admin.id, confirm: true, note, approvedAmountCents } as never);
const mkRes = () => {
  const out: { status?: number; body?: unknown } = {};
  const res = { status(c: number) { out.status = c; return res; }, json(b: unknown) { out.body = b; return res; } };
  return { out, res };
};

// ═══════════════════════════ M1 — approval bound to the reviewed amount ═══════════════════════════
await check("M1a approval succeeds when the approved amount equals the current requirement", async () => {
  const t = await tip("platform_hold", 1000, { released: true });
  await refund(t, 500);
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  assert.equal(await requiredOf(t.payableId), 426);
  const r = await approve(d.id, 426);
  assert.equal(r.outcome, "succeeded");
  assert.equal((await row(t.payableId)).reversedCents, 426);
  assert.equal(transfers.get(t.transferId)!.amount_reversed, 426);
});

await check("M1b requirement increased after review (second refund): stale approval rejected, no Stripe call", async () => {
  const t = await tip("platform_hold", 1000, { released: true });
  await refund(t, 500);
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  const reviewed = await requiredOf(t.payableId); // 426 on screen
  await refund(t, 250); // page still open; requirement is now 638
  const calls = reversalCalls.length;
  const err = await rejectsWith("APPROVAL_STALE", () => approve(d.id, reviewed));
  assert.equal((err as unknown as { details?: Record<string, unknown> }).details?.currentRequiredCents, 638);
  assert.equal((err as unknown as { details?: Record<string, unknown> }).details?.approvedAmountCents, 426);
  assert.equal(reversalCalls.length, calls, "no reversal for a stale approval");
  assert.equal((await row(t.payableId)).reversedCents, 0);
  const act = await prisma.paymentDiscrepancyAction.findFirst({ where: { discrepancyId: d.id, action: "approve_reversal" }, orderBy: { createdAt: "desc" } });
  assert.equal(act?.outcome, "rejected");
  assert.equal((act?.result as Record<string, unknown>).code, "APPROVAL_STALE");
  // M1d: a fresh approval of the updated amount succeeds.
  const ok = await approve(d.id, 638, "re-reviewed after the second refund");
  assert.equal(ok.outcome, "succeeded");
  assert.equal((await row(t.payableId)).reversedCents, 638);
});

await check("M1c requirement decreased after review (refund failed): stale approval rejected", async () => {
  const t = await tip("platform_hold", 1000, { released: true });
  await refund(t, 500);
  const r2 = await refund(t, 250);
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  assert.equal(await requiredOf(t.payableId), 638);
  await refund(t, 250, "failed", r2); // second refund failed → requirement back to 426
  const calls = reversalCalls.length;
  const err = await rejectsWith("APPROVAL_STALE", () => approve(d.id, 638));
  assert.equal((err as unknown as { details?: Record<string, unknown> }).details?.currentRequiredCents, 426);
  assert.equal(reversalCalls.length, calls);
  assert.equal((await row(t.payableId)).reversedCents, 0);
});

await check("M1e missing or malformed approved amounts are rejected before anything runs", async () => {
  const t = await tip("platform_hold", 1000, { released: true });
  await refund(t, 500);
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  for (const bad of [undefined, null, 0, -426, 426.5, "426", Number.NaN, 10 ** 12]) {
    await rejectsWith("APPROVED_AMOUNT_REQUIRED", () => approve(d.id, bad));
  }
  assert.equal((await row(t.payableId)).reversedCents, 0);
  // Over HTTP: a string amount → 400; the old free amount field stays rejected; other actions may not send it.
  const a = mkRes();
  await postDiscrepancyAction({ params: { id: d.id }, body: { action: "approve_reversal", confirm: true, note: "string amount", approvedAmountCents: "426" }, user: { userId: admin.id, id: admin.id } } as never, a.res as never);
  assert.equal(a.out.status, 400);
  const b = mkRes();
  await postDiscrepancyAction({ params: { id: d.id }, body: { action: "approve_reversal", confirm: true, note: "free amount field", approvedAmountCents: 426, amountCents: 426 }, user: { userId: admin.id, id: admin.id } } as never, b.res as never);
  assert.equal(b.out.status, 400);
  assert.equal((b.out.body as Record<string, unknown>).code, "CLIENT_FIELD_REJECTED");
  const c = mkRes();
  await postDiscrepancyAction({ params: { id: d.id }, body: { action: "reject_reversal", note: "reject with an amount", approvedAmountCents: 426 }, user: { userId: admin.id, id: admin.id } } as never, c.res as never);
  assert.equal(c.out.status, 400);
  assert.equal((await row(t.payableId)).reversedCents, 0);
});

await check("M1f HTTP: stale approval → 409 with the current amount; unauthenticated → 401; manager refused", async () => {
  const t = await tip("platform_hold", 1000, { released: true });
  await refund(t, 500);
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  const a = mkRes();
  await postDiscrepancyAction({ params: { id: d.id }, body: { action: "approve_reversal", confirm: true, note: "reviewed an older amount", approvedAmountCents: 400 }, user: { userId: admin.id, id: admin.id } } as never, a.res as never);
  assert.equal(a.out.status, 409);
  assert.equal((a.out.body as Record<string, unknown>).code, "APPROVAL_STALE");
  assert.equal(((a.out.body as Record<string, unknown>).details as Record<string, unknown>).currentRequiredCents, 426);
  const b = mkRes();
  await postDiscrepancyAction({ params: { id: d.id }, body: { action: "approve_reversal", confirm: true, note: "no session at all", approvedAmountCents: 426 } } as never, b.res as never);
  assert.equal(b.out.status, 401);
  const c = mkRes();
  let nextCalled = false;
  await requirePlatformAdmin({ user: { userId: managerUser.id, id: managerUser.id, role: "MANAGER" }, headers: {}, get: () => undefined } as never, c.res as never, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal((await row(t.payableId)).reversedCents, 0);
});

await check("M1g a refund landing while the approved reversal is in flight cannot raise the reversed amount", async () => {
  const t = await tip("platform_hold", 1000, { released: true });
  await refund(t, 500);
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  beforeReversal = async () => { await refund(t, 250); }; // requirement grows to 638 mid-flight
  const r = await approve(d.id, 426);
  assert.equal(r.outcome, "succeeded");
  assert.equal(transfers.get(t.transferId)!.amount_reversed, 426, "exactly the approved amount, never the grown requirement");
  assert.equal((await row(t.payableId)).reversedCents, 426);
  const after = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  assert.equal(after.status, "open", "the 212 still owed needs its own approval");
  assert.equal(await requiredOf(t.payableId), 212);
});

await check("M1h audit: approved amount, reason, Stripe reversal and outcome are recorded", async () => {
  const t = await tip("platform_hold", 1000, { released: true });
  await refund(t, 500);
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  await approve(d.id, 426, "guest goodwill refund, reverse share");
  const act = await prisma.paymentDiscrepancyAction.findFirst({ where: { discrepancyId: d.id, action: "approve_reversal", outcome: "succeeded" } });
  const res = act!.result as Record<string, unknown>;
  assert.equal(act!.note, "guest goodwill refund, reverse share");
  assert.equal(act!.actorUserId, admin.id);
  assert.equal(res.approvedAmountCents, 426);
  assert.equal(res.reversedCents, 426);
  assert.equal(res.remainingCents, 0);
  assert.ok(String(res.stripeReversalId).startsWith("trr_"));
  const audit = await prisma.auditLog.findFirst({ where: { action: "payment_discrepancy.approve_reversal", userId: admin.id }, orderBy: { createdAt: "desc" } });
  assert.equal(JSON.parse(String(audit!.metadata)).approvedAmountCents, 426);
});

// ═══════════════════════════ M2 — idempotency after definite refusals ═══════════════════════════
await check("M2a the mock reproduces Stripe's cached error: the same key replays the refusal", async () => {
  transfers.set("tr_demo", { amount: 1000, amount_reversed: 0, destination: "acct_demo", reversals: [] });
  nextModes = ["definite_fail"];
  const first = await reversalMock("tr_demo", { amount: 100 }, { idempotencyKey: "k-demo" }).catch((e: Error) => e);
  assert.ok(first instanceof Error && (first as unknown as { statusCode: number }).statusCode === 400);
  // Funds are now available, but the same key still replays the stored refusal:
  const again = await reversalMock("tr_demo", { amount: 100 }, { idempotencyKey: "k-demo" }).catch((e: Error) => e);
  assert.equal(again, first, "identical cached error");
  assert.equal(transfers.get("tr_demo")!.amount_reversed, 0);
  // A new key executes.
  const fresh = await reversalMock("tr_demo", { amount: 100 }, { idempotencyKey: "k-demo:r1" });
  assert.equal(fresh.amount, 100);
  reversalCalls.pop();
});

await check("M2b definite refusal is recorded; the retry uses a rotated key and succeeds once", async () => {
  const t = await tip("platform_hold", 1000, { released: true });
  await refund(t, 500);
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  nextModes = ["definite_fail"];
  const first = await approve(d.id, 426, "first attempt, funds missing");
  assert.equal(first.outcome, "failed");
  const failed = await prisma.paymentDiscrepancyAction.findFirst({ where: { discrepancyId: d.id, outcome: "failed" } });
  const fr = failed!.result as Record<string, unknown>;
  assert.equal(fr.stripeRefusal, "definite");
  const baseKey = `emp_tip_refund_reversal:${t.payableId}:426`;
  assert.equal(fr.idempotencyKey, baseKey);
  // Prove the old key would replay the refusal (Stripe's 24 h cache):
  assert.ok("err" in keyCache.get(baseKey)!);
  const calls = reversalCalls.length;
  const second = await approve(d.id, 426, "retry after funds arrived");
  assert.equal(second.outcome, "succeeded");
  assert.equal(reversalCalls.length, calls + 1);
  assert.equal(reversalCalls.at(-1)!.key, `${baseKey}:r1`);
  assert.equal((await row(t.payableId)).reversedCents, 426);
  assert.equal(transfers.get(t.transferId)!.amount_reversed, 426);
  assert.equal((await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!.status, "resolved");
});

await check("M2c timeout after Stripe executed: no key rotation; the retry adopts the existing reversal", async () => {
  const t = await tip("platform_hold", 1000, { released: true });
  await refund(t, 500);
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  nextModes = ["uncertain_executed"];
  const first = await approve(d.id, 426, "response lost in transit");
  assert.equal(first.outcome, "failed");
  const failed = await prisma.paymentDiscrepancyAction.findFirst({ where: { discrepancyId: d.id, outcome: "failed" } });
  assert.equal((failed!.result as Record<string, unknown>).stripeRefusal, "uncertain");
  assert.equal(transfers.get(t.transferId)!.amount_reversed, 426, "Stripe did reverse");
  assert.equal((await row(t.payableId)).reversedCents, 0, "ledger not yet updated");
  const calls = reversalCalls.length;
  const second = await approve(d.id, 426, "retry after the timeout");
  assert.equal(second.outcome, "succeeded");
  assert.equal((second.detail as Record<string, unknown>).adoptedExistingReversal, true);
  assert.equal(reversalCalls.length, calls, "no second reversal");
  assert.equal((await row(t.payableId)).reversedCents, 426);
});

await check("M2d timeout before Stripe executed: the retry reuses the SAME key (no unsafe rotation)", async () => {
  const t = await tip("platform_hold", 1000, { released: true });
  await refund(t, 500);
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  nextModes = ["uncertain_not_executed"];
  assert.equal((await approve(d.id, 426, "network failure")).outcome, "failed");
  const second = await approve(d.id, 426, "retry after network failure");
  assert.equal(second.outcome, "succeeded");
  assert.equal(reversalCalls.at(-1)!.key, `emp_tip_refund_reversal:${t.payableId}:426`);
  assert.equal(transfers.get(t.transferId)!.amount_reversed, 426);
});

await check("M2e concurrent retries after a refusal create exactly one reversal", async () => {
  const t = await tip("platform_hold", 1000, { released: true });
  await refund(t, 500);
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  nextModes = ["definite_fail"];
  await approve(d.id, 426, "first attempt refused");
  const calls = reversalCalls.length;
  const results = await Promise.allSettled([1, 2, 3, 4].map(() => approve(d.id, 426, "parallel retry storm")));
  const ok = results.filter((r) => r.status === "fulfilled" && r.value.outcome === "succeeded");
  const refused = results.filter((r) => r.status === "rejected" && ["IN_PROGRESS", "ALREADY_RESOLVED"].includes((r.reason as PaymentRecoveryError).code));
  assert.equal(ok.length, 1);
  assert.equal(ok.length + refused.length, 4);
  assert.equal(reversalCalls.length - calls, 1);
  assert.equal(transfers.get(t.transferId)!.amount_reversed, 426);
});

await check("M2f retry exhaustion: after 5 definite refusals approvals stop without calling Stripe", async () => {
  const t = await tip("platform_hold", 1000, { released: true });
  await refund(t, 500);
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  for (let i = 0; i < 5; i++) {
    nextModes = ["definite_fail"];
    assert.equal((await approve(d.id, 426, `attempt ${i + 1} refused`)).outcome, "failed");
  }
  nextModes = [];
  const calls = reversalCalls.length;
  await rejectsWith("REVERSAL_RETRY_LIMIT", () => approve(d.id, 426, "sixth attempt"));
  assert.equal(reversalCalls.length, calls);
  const keys = (await prisma.paymentDiscrepancyAction.findMany({ where: { discrepancyId: d.id, outcome: "failed" } })).map((a) => (a.result as Record<string, unknown>).idempotencyKey);
  assert.equal(new Set(keys).size, 5, "each definite refusal burned a distinct key");
  assert.equal((await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!.status, "open", "still visible; reject or investigate");
});

// ═══════════════════════════ L3 — audit outcome for partial / full / reject / no-op ═══════════════════════════
await check("L3 partial reversal is recorded as partial with requested, reversed and remaining amounts", async () => {
  const t = await tip("platform_hold", 1000, { released: true, stripeTransferAmount: 300 });
  await refund(t, 500);
  const d = (await disc(t.payableId, PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED))!;
  const r = await approve(d.id, 426, "only 300 reversible on Stripe");
  assert.equal(r.outcome, "partial");
  const det = r.detail as Record<string, unknown>;
  assert.equal(det.requestedCents, 426);
  assert.equal(det.reversedCents, 300);
  assert.equal(det.remainingCents, 126);
  assert.equal(det.finalStatus, "open");
  const act = await prisma.paymentDiscrepancyAction.findFirst({ where: { discrepancyId: d.id, outcome: "partial" } });
  assert.ok(act, "partial outcome persisted");
  // No-op: the Stripe transfer has nothing left; the remaining 126 cannot be reversed.
  const n = await approve(d.id, 126, "try the rest");
  assert.equal(n.outcome, "no_change");
  assert.equal((n.detail as Record<string, unknown>).reversal, "STRIPE_NOTHING_REVERSIBLE");
  // Rejection is recorded as a decision that moved no money.
  const j = await executeRecoveryAction({ discrepancyId: d.id, action: "reject_reversal", actorUserId: admin.id, note: "employee keeps the remaining 1.26" });
  assert.equal(j.outcome, "succeeded");
  assert.equal((j.detail as Record<string, unknown>).movedMoney, false);
});

// ═══════════════════════════ M3 — distribution hold for unverified allocations ═══════════════════════════
const sumFor = async (bizId: string, empId: string) => (await distribution.listTipDistributionEmployeesForBusiness(bizId)).items.find((i) => i.employeeId === empId);

await check("M3a an unverified refund split is withheld from that tip only; unrelated tips stay distributable", async () => {
  const verified = await tip("destination_business", 1000, { emp: empA }); // untouched, 851 distributable
  const other = await tip("destination_business", 1000, { emp: empB });
  const t = await tip("destination_business", 1000, { emp: empA });
  feeUnavailable.add(t.charge);
  await refund(t, 500);
  const p = await row(t.payableId);
  assert.equal(p.refundAllocationStatus, "unverified");
  assert.equal(p.refundedCents, 0, "previous allocation kept (nothing invented)");
  const a = (await sumFor(business.id, empA.id))!;
  // empA: 851 (verified) + worst case for t: 851 − 500 = 351  → 1202; held 500.
  assert.equal(a.remainingCents, 851 + 351);
  assert.equal((a as unknown as Record<string, number>).heldUnverifiedCents, 500);
  assert.equal((a as unknown as Record<string, number>).unverifiedTipCount, 1);
  const b = (await sumFor(business.id, empB.id))!;
  assert.equal(b.remainingCents, 851, "another employee is not blocked");
  assert.equal((b as unknown as Record<string, number>).heldUnverifiedCents, 0);
  const s = await distribution.loadTipDistributionSummaryForBusiness(business.id);
  assert.equal((s as unknown as Record<string, number>).heldUnverifiedCents, 500);
  const o = await distribution.businessDistributionRemainingObligationForBusiness(business.id);
  assert.equal(o.remainingDistributableCents, s.totalToDistributeCents, "SQL hero figure agrees with the summary");
  void verified; void other;
});

await check("M3b a distribution cannot draw on the withheld amount; the unheld part can be distributed", async () => {
  const a = (await sumFor(business.id, empA.id))!;
  await assert.rejects(
    distribution.createTipDistributionBatch({ businessId: business.id, actorUserId: managerUser.id, idempotencyKey: `frr-over-${sfx}`, items: [{ employeeId: empA.id, amountCents: a.remainingCents + 1 }] }),
    (e: unknown) => e instanceof distribution.TipDistributionError,
  );
  await distribution.createTipDistributionBatch({ businessId: business.id, actorUserId: managerUser.id, idempotencyKey: `frr-ok-${sfx}`, items: [{ employeeId: empA.id, amountCents: a.remainingCents }] });
  assert.equal((await sumFor(business.id, empA.id))?.remainingCents ?? 0, 0);
});

await check("M3c failed reconciliation keeps the hold; successful reconciliation releases it; repeats are idempotent", async () => {
  const t = await prisma.employeeTipPayable.findFirstOrThrow({ where: { businessId: business.id, refundAllocationStatus: "unverified" } });
  const charge = t.stripeChargeId!;
  await recheckRefundAllocations({ limit: 500 });
  assert.equal((await row(t.id)).refundAllocationStatus, "unverified", "Stripe still unavailable");
  assert.equal(((await sumFor(business.id, empA.id)) as unknown as Record<string, number>).heldUnverifiedCents, 500);
  feeUnavailable.delete(charge);
  feeRefunded.set(charge, 74);
  await recheckRefundAllocations({ limit: 500 });
  const p = await row(t.id);
  assert.equal(p.refundAllocationStatus, "stripe_verified");
  assert.deepEqual([p.refundedCents, p.feeRefundedCents], [426, 74]);
  const a1 = (await sumFor(business.id, empA.id)) as unknown as Record<string, number> | undefined;
  // Distributed 1202 earlier; true obligation 851 + 425 = 1276 → 74 newly distributable.
  assert.equal(a1?.remainingCents ?? 0, 74);
  assert.equal(a1?.heldUnverifiedCents ?? 0, 0);
  await recheckRefundAllocations({ limit: 500 });
  await recheckRefundAllocations({ limit: 500 });
  const again = await row(t.id);
  assert.deepEqual([again.refundedCents, again.feeRefundedCents], [426, 74], "no duplicate adjustment");
  assert.equal(((await sumFor(business.id, empA.id)) as unknown as Record<string, number>).remainingCents, 74);
  assert.equal(await prisma.employeeTipPayable.count({ where: { id: t.id, reversedCents: { gt: 0 } } }), 0, "no automatic correction or reversal");
});

await check("M3d confirmed zero fee refund is verified (no hold) and distinct from unavailable evidence", async () => {
  const t = await tip("destination_business", 1000, { emp: empB });
  feeRefunded.set(t.charge, 0);
  await refund(t, 500);
  const p = await row(t.payableId);
  assert.equal(p.refundAllocationStatus, "stripe_verified");
  assert.equal(p.refundedCents, 500);
  assert.ok(await disc(t.payableId, "application_fee_not_refunded"));
  assert.equal(await disc(t.payableId, "refund_allocation_unverified"), null);
  assert.equal(((await sumFor(business.id, empB.id)) as unknown as Record<string, number>).heldUnverifiedCents, 0);
});

await check("M3e tenant isolation: another business's unverified tip never affects this business", async () => {
  const before = await distribution.loadTipDistributionSummaryForBusiness(business.id);
  const t = await tip("destination_business", 1000, { biz: business2, emp: empC });
  feeUnavailable.add(t.charge);
  await refund(t, 500);
  const after = await distribution.loadTipDistributionSummaryForBusiness(business.id);
  assert.equal(after.totalToDistributeCents, before.totalToDistributeCents);
  assert.equal((after as unknown as Record<string, number>).heldUnverifiedCents, (before as unknown as Record<string, number>).heldUnverifiedCents);
  const s2 = await distribution.loadTipDistributionSummaryForBusiness(business2.id);
  assert.equal((s2 as unknown as Record<string, number>).heldUnverifiedCents, 500);
});

await check("M3f CSV marks the unverified split; frontend shows the hold warning (EN + DE)", async () => {
  const out: { body: string } = { body: "" };
  await new Promise<void>((resolve, reject) => {
    const res = { setHeader() {}, status() { return res; }, json() { resolve(); return res; }, write(c: string) { out.body += c; return true; }, once() { return res; }, end() { resolve(); }, destroy() { resolve(); } };
    exportTransactions({ user: { userId: manager2.id, id: manager2.id, role: "MANAGER" }, query: {}, headers: {}, get: () => undefined } as never, res as never).catch(reject);
  });
  const header = out.body.split("\n")[0]!.replace(/^﻿/, "").split(",");
  const lines = out.body.split("\n").slice(1).filter(Boolean).map((l) => l.split(","));
  assert.ok(lines.some((l) => l[header.indexOf("refund_allocation")] === "unverified"));
  const page = readFileSync(join(repo, "src/app/pages/business/TipDistributionPage.tsx"), "utf8");
  assert.match(page, /heldUnverifiedCents/);
  assert.match(page, /business\.tipDistribution\.summary\.unverifiedHold/);
  for (const loc of ["en", "de"]) {
    const j = JSON.parse(readFileSync(join(repo, `src/i18n/locales/${loc}.json`), "utf8"));
    assert.ok(j.business.tipDistribution.summary.unverifiedHold, `${loc}: unverifiedHold`);
    assert.ok(j.business.tipDistribution.summary.unverifiedHoldHint, `${loc}: unverifiedHoldHint`);
  }
});

await check("M3g hold release is not blocked by permanently unverifiable rows; a Stripe outage still stops the pass", async () => {
  const old = new Date(1000);
  // Four permanently unverifiable rows (no charge on file) at the very front of the queue.
  for (let i = 0; i < 4; i++) {
    const p = await tip("destination_business", 1000, { emp: empB });
    await prisma.employeeTipPayable.update({ where: { id: p.payableId }, data: { stripeChargeId: null, refundAllocationStatus: "unverified", refundAllocationCheckedAt: new Date(old.getTime() + i) } });
  }
  const target = await tip("destination_business", 1000, { emp: empB });
  feeUnavailable.add(target.charge);
  await refund(target, 500);
  assert.equal((await row(target.payableId)).refundAllocationStatus, "unverified");
  await prisma.employeeTipPayable.update({ where: { id: target.payableId }, data: { refundAllocationCheckedAt: new Date(old.getTime() + 10) } });
  feeUnavailable.delete(target.charge);
  feeRefunded.set(target.charge, 74);
  await recheckRefundAllocations({ limit: 500 });
  assert.equal((await row(target.payableId)).refundAllocationStatus, "stripe_verified", "reached despite 4 permanent failures ahead of it");
  // Outage: three transient failures in a row stop the pass before a later verifiable row.
  const down = [] as string[];
  for (let i = 0; i < 3; i++) {
    const p = await tip("destination_business", 1000, { emp: empB });
    feeUnavailable.add(p.charge);
    await refund(p, 100);
    await prisma.employeeTipPayable.update({ where: { id: p.payableId }, data: { refundAllocationCheckedAt: new Date(old.getTime() + 20 + i) } });
    down.push(p.payableId);
  }
  const later = await tip("destination_business", 1000, { emp: empB });
  feeUnavailable.add(later.charge);
  await refund(later, 100);
  feeUnavailable.delete(later.charge);
  feeRefunded.set(later.charge, 15);
  await prisma.employeeTipPayable.update({ where: { id: later.payableId }, data: { refundAllocationCheckedAt: new Date(old.getTime() + 30) } });
  const summary = await recheckRefundAllocations({ limit: 500 });
  assert.equal((await row(later.payableId)).refundAllocationStatus, "unverified", "outage breaker stopped the pass");
  assert.ok(summary.unverified >= 3);
});

// ═══════════════════════════ L2 — fair reconciliation selection ═══════════════════════════
await check("L2 more than 200 released refunded tips: every one is eventually evaluated", async () => {
  const ids: string[] = [];
  const u = await prisma.user.create({ data: { email: `frr-l2-${sfx}@example.com`, passwordHash: "x", role: "MANAGER", emailVerified: true } });
  const b = await prisma.business.create({ data: { name: `FRR L2 ${sfx}`, slug: `frr-l2-${sfx}`, userId: u.id } });
  const e = await prisma.employee.create({ data: { name: "FRR L2", jobTitle: "Server", businessId: b.id } });
  for (let i = 0; i < 230; i++) {
    const t = await prisma.transaction.create({ data: { amount: 10, status: "success", businessId: b.id, employeeId: e.id, stripePaymentIntentId: `pi_frr_l2_${sfx}_${i}` } });
    const p = await prisma.employeeTipPayable.create({
      data: {
        transactionId: t.id, businessId: b.id, employeeId: e.id, routingMode: "direct_to_employee", chargeModel: "platform_hold", status: "transferred",
        grossCents: 1000, platformFeeCents: 149, payableCents: 851, transferredCents: 851, refundedCents: 426, feeRefundedCents: 74, refundAllocationStatus: "proportional",
        stripePaymentIntentId: `pi_frr_l2_${sfx}_${i}`, stripeTransferId: `tr_frr_l2_${sfx}_${i}`, stripeDestinationAccountId: `acct_l2_${sfx}`,
      },
    });
    ids.push(p.id);
  }
  const covered = async () => prisma.paymentDiscrepancy.count({ where: { kind: PLATFORM_HOLD_REFUND_REVERSAL_REQUIRED, subjectKey: { in: ids.map((id) => `payable:${id}`) } } });
  // The disposable database may hold eligible rows from earlier suites; size the rotation from it.
  const eligible = await prisma.employeeTipPayable.count({ where: { chargeModel: "platform_hold", transferredCents: { gt: 0 }, refundedCents: { gt: 0 } } });
  const window = Math.ceil(eligible / 200);
  for (let run = 0; run < window; run++) await recheckPlatformHoldRefundReversals({ limit: 200 });
  assert.equal(await covered(), 230, `all 230 reached within ${window} passes of 200 (${eligible} eligible rows)`);
  for (let run = 0; run < window + 1; run++) await recheckPlatformHoldRefundReversals({ limit: 200 });
  // And the rotation is fair: every row's request was refreshed at least once more after first sight.
  const seen = await prisma.paymentDiscrepancy.findMany({ where: { subjectKey: { in: ids.map((id) => `payable:${id}`) } }, select: { occurrences: true } });
  assert.ok(seen.every((s) => s.occurrences >= 2), "no row is starved");
});

// ═══════════════════════════ L4 / L5 — consistent figures ═══════════════════════════
await check("L4 distribution rows and 'since last' totals reconcile: gross = CareTip fees + net owed (after refunds)", async () => {
  const u = await prisma.user.create({ data: { email: `frr-l4-${sfx}@example.com`, passwordHash: "x", role: "MANAGER", emailVerified: true } });
  const b = await prisma.business.create({ data: { name: `FRR L4 ${sfx}`, slug: `frr-l4-${sfx}`, userId: u.id, employeeTipPayoutMode: "business_distribution" } });
  const e = await prisma.employee.create({ data: { name: "FRR L4", jobTitle: "Server", businessId: b.id } });
  const plain = await tip("destination_business", 1000, { biz: b, emp: e });
  const part = await tip("destination_business", 2000, { biz: b, emp: e });
  feeRefunded.set(part.charge, 124); // Stripe's fee refund for a €10 refund of €20 (249 × ½ rounded down)
  await refund(part, 1000);
  const full = await tip("destination_business", 1000, { biz: b, emp: e });
  feeRefunded.set(full.charge, 149);
  await refund(full, 1000);
  void plain;
  const r = (await distribution.listTipDistributionEmployeesForBusiness(b.id)).items.find((i) => i.employeeId === e.id)!;
  assert.equal(r.grossCents, r.platformFeeCents + r.netEntitlementCents, `row ${JSON.stringify(r)}`);
  // 1000 + (2000 − 1000) + 0 = 2000 gross after refunds; fees 149 + 125 + 0 = 274; net 851 + 875 + 0 = 1726.
  assert.deepEqual([r.grossCents, r.platformFeeCents, r.netEntitlementCents], [2000, 274, 1726]);
  const s = await distribution.loadTipDistributionSummaryForBusiness(b.id);
  if (s.sinceLastDistribution) {
    assert.equal(s.sinceLastDistribution.grossCents, s.sinceLastDistribution.platformFeeCents + s.sinceLastDistribution.netCents);
  }
});

await check("L5 employee tip activity shows the same fee after refunds as employee analytics", async () => {
  const e = await prisma.employee.create({ data: { name: "FRR L5", jobTitle: "Server", businessId: business.id } });
  const original = await tip("destination_employee", 1000, { emp: e });
  const part = await tip("destination_employee", 1000, { emp: e });
  feeRefunded.set(part.charge, 74);
  await refund(part, 500);
  const fullT = await tip("destination_employee", 1000, { emp: e });
  feeRefunded.set(fullT.charge, 149);
  await refund(fullT, 1000);
  const items = (await listEmployeePayableActivityForEmployee(e.id, { take: 10 })).items;
  const by = (id: string) => items.find((i) => i.transactionId === id)! as unknown as Record<string, number>;
  assert.deepEqual([by(original.tipId).platformFeeCents, by(original.tipId).feeRefundedCents, by(original.tipId).refundedCents], [149, 0, 0]);
  assert.deepEqual([by(part.tipId).platformFeeCents, by(part.tipId).feeRefundedCents, by(part.tipId).refundedCents], [75, 74, 426]);
  assert.deepEqual([by(fullT.tipId).platformFeeCents, by(fullT.tipId).feeRefundedCents, by(fullT.tipId).refundedCents], [0, 149, 851]);
  // Employee analytics (mapTipToAnalyticsRecord) shows platformFeeCents − feeRefundedCents per tip: same figure.
  for (const t of [original, part, fullT]) {
    const p = await row(t.payableId);
    assert.equal(by(t.tipId).platformFeeCents, p.platformFeeCents - p.feeRefundedCents);
  }
});

// ═══════════════════════════ L9 — partial application-fee refund visibility ═══════════════════════════
await check("L9 a fee refund well below the proportional share is flagged (non-alerting); normal Stripe rounding is not", async () => {
  const t = await tip("destination_employee", 1000);
  feeRefunded.set(t.charge, 74);
  await refund(t, 500); // 74 of 74.5: Stripe's rounding, not a discrepancy
  assert.equal(await disc(t.payableId, "application_fee_partially_refunded"), null);
  await refund(t, 500); // second refund without "Refund application fee": Stripe still reports 74
  const p = await row(t.payableId);
  assert.deepEqual([p.refundedCents, p.feeRefundedCents], [851, 74], "Stripe's figure stays authoritative");
  const d = await disc(t.payableId, "application_fee_partially_refunded");
  assert.ok(d, "partial fee refund visible");
  assert.equal((d!.details as Record<string, unknown>).feeRefundedCents, 74);
  assert.equal((d!.details as Record<string, unknown>).automaticAction, "none");
  assert.equal(await disc(t.payableId, "application_fee_not_refunded"), null, "not confused with a fee that was never refunded");
  feeRefunded.set(t.charge, 149); // fee refunded afterwards in Stripe
  await recheckRefundAllocations({ limit: 500 });
  const { resyncTipRefundAllocation } = await import("../src/services/finance/tipRefunds.service.js");
  await resyncTipRefundAllocation(t.tipId);
  assert.equal((await disc(t.payableId, "application_fee_partially_refunded"))!.status, "resolved");
});

// ═══════════════════════════ L7 — assessment target classification ═══════════════════════════
await check("L7 assessment classifies its target, never prints credentials, and refuses a remote target without confirmation", async () => {
  const mod = (await import("../src/services/finance/assessmentTarget.js")) as {
    classifyDatabaseTarget: (url: string | undefined) => { kind: string; host: string | null; database: string | null };
  };
  // Fake fixtures, assembled at runtime so no literal credentialed Postgres URL sits in the source:
  // CI secret scanning (TruffleHog) reports such literals as unverifiable secrets.
  const fakeDb = (cred: string, hostAndPath: string) => ["postgresql:", "//", cred, "@", hostAndPath].join("");
  assert.equal(mod.classifyDatabaseTarget(fakeDb("u:pw", "127.0.0.1:5432/x")).kind, "local");
  assert.equal(mod.classifyDatabaseTarget(fakeDb("u:pw", "localhost/x")).kind, "local");
  assert.equal(mod.classifyDatabaseTarget(fakeDb("u.ref:pw", "aws-0-eu-central-1.pooler.supabase.com:6543/postgres")).kind, "hosted");
  assert.equal(mod.classifyDatabaseTarget(fakeDb("u:pw", "db.internal.example:5432/x")).kind, "remote");
  assert.equal(mod.classifyDatabaseTarget(undefined).kind, "missing");
  assert.ok(!JSON.stringify(mod.classifyDatabaseTarget(fakeDb("user:s3cretpw", "db.x.supabase.co/x"))).includes("s3cretpw"));
  const tsx = join(here, "..", "node_modules", "tsx", "dist", "cli.mjs");
  const script = join(here, "partial-refund-historical-assessment.ts");
  const remote = spawnSync(process.execPath, [tsx, script], {
    env: { ...process.env, DATABASE_URL: fakeDb("someone:s3cretpw", "db.abcdefgh.supabase.co:5432/postgres"), DIRECT_URL: "" },
    encoding: "utf8",
    timeout: 60_000,
  });
  const text = `${remote.stdout}\n${remote.stderr}`;
  assert.equal(remote.status, 3, `refused with exit 3 (got ${remote.status}): ${text.slice(0, 400)}`);
  assert.match(text, /target=hosted/);
  assert.match(text, /--confirm-hosted-read-only/);
  assert.ok(!text.includes("s3cretpw"), "no credentials in output");
  const local = spawnSync(process.execPath, [tsx, script], { env: process.env, encoding: "utf8", timeout: 120_000 });
  assert.equal(local.status, 0, `${local.stdout}\n${local.stderr}`.slice(0, 600));
  const firstLine = local.stdout.split("\n").find((l) => l.startsWith("[partial-refund-assessment]")) ?? "";
  assert.match(firstLine, /target=local/);
  assert.match(firstLine, /read-only/);
});

console.log(`\nfinancial-review-remediation: ${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exitCode = 1;
}
await prisma.$disconnect();
