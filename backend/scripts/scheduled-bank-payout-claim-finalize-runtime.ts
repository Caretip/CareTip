/**
 * Regression: a completed every_3_days payout must report `created`, not `processing_claim_heartbeat_lost`.
 *
 * Defect (fixed 2026-12-09): the terminal ledger write cleared processingClaimToken, then the claim
 * runner re-checked ownership by that token, so every finished run looked like a lost claim. The
 * window advanced one tick late, the create-time payout history ingest was skipped, and Stripe
 * failures were labelled as claim conflicts.
 *
 * Stripe is mocked. Needs an isolated loopback DB (scripts/safe-test.mjs).
 * Run: node scripts/safe-test.mjs test:scheduled-bank-payout-claim-finalize
 */
import bcrypt from "bcrypt";
import {
  BusinessBankPayoutSchedule,
  ScheduledPayoutReconciliationStatus,
  StripeConnectPayoutStatus,
  StripeConnectScheduledPayoutRequestStatus as LedgerStatus,
} from "@prisma/client";
import type Stripe from "stripe";
import "../src/loadEnv.js";
import { prisma } from "../src/prisma.js";
import {
  computeNextEvery3DaysPayoutAt,
  scheduleWindowKeyFromDate,
} from "../src/services/businessBankPayoutSchedule.service.js";
import {
  __resetScheduledBankPayoutStripeFnsForTests,
  __setScheduledBankPayoutStripeFnsForTests,
  runScheduledBankPayoutForBusiness,
  scheduledBankPayoutStripeIdempotencyKey,
} from "../src/services/businessScheduledBankPayout.service.js";
import {
  __resetEmployeeScheduledBankPayoutStripeFnsForTests,
  __setEmployeeScheduledBankPayoutStripeFnsForTests,
  runScheduledBankPayoutForEmployee,
} from "../src/services/employeeScheduledBankPayout.service.js";
import {
  __setScheduledPayoutClaimHeartbeatIntervalMsForTests,
  executeScheduledPayoutClaimHeartbeatWork,
  tryAcquireBusinessScheduledPayoutProcessingClaim,
} from "../src/services/scheduledBankPayoutProcessingClaim.service.js";
import {
  __resetScheduledBankPayoutDestinationStripeFnsForTests,
  __setScheduledBankPayoutDestinationStripeFnsForTests,
} from "../src/services/scheduledBankPayoutDestination.service.js";
import { handleConnectPayoutEvent } from "../src/services/stripeConnectPayout.service.js";

const dbUrl = process.env.DATABASE_URL ?? "";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(dbUrl)) {
  console.error("REFUSING: scheduled-bank-payout-claim-finalize needs an isolated loopback DATABASE_URL");
  process.exit(1);
}

let passed = 0;
function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`FAIL: ${message}`);
  passed += 1;
}
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Unit: claim runner lifecycle (in-memory ledger row)
// ---------------------------------------------------------------------------
function memoryLedger(token: string) {
  const row = { token: token as string | null, status: "pending" };
  return {
    row,
    renew: async (_id: string, t: string) => row.token === t,
    release: async (_id: string, t: string) => {
      if (row.token === t) row.token = null;
    },
    persist: async (args: { ledgerId: string; claimToken: string; data: Record<string, unknown> }) => {
      if (row.token !== args.claimToken) return false;
      if ("processingClaimToken" in args.data) row.token = args.data.processingClaimToken as string | null;
      if (typeof args.data.status === "string") row.status = args.data.status;
      return true;
    },
  };
}

{
  // The original defect: terminal write clears the token, runner must still report ok.
  const l = memoryLedger("tok_a");
  const heart = await executeScheduledPayoutClaimHeartbeatWork(
    "led_a",
    "tok_a",
    l.renew,
    l.release,
    async (handle) => {
      const ok = await handle.finalizeIfOwner({ status: "submitted", processingClaimToken: null });
      return ok ? "created" : "lost";
    },
    l.persist,
  );
  assert(heart.kind === "ok" && heart.value === "created", "finalized run whose write cleared the token reports ok");
  assert(l.row.token === null && l.row.status === "submitted", "terminal write applied and claim cleared");
}

{
  // Genuine loss before the terminal write: fenced write is refused and the run is reported lost.
  const l = memoryLedger("tok_b");
  const heart = await executeScheduledPayoutClaimHeartbeatWork(
    "led_b",
    "tok_b",
    l.renew,
    l.release,
    async (handle) => {
      l.row.token = "tok_peer"; // another worker took over (stale-claim reclaim)
      const ok = await handle.finalizeIfOwner({ status: "submitted", processingClaimToken: null });
      return ok ? "created" : "refused";
    },
    l.persist,
  );
  assert(heart.kind === "heartbeat_lost", "lost claim before finalize is still heartbeat_lost");
  assert(l.row.status === "pending" && l.row.token === "tok_peer", "refused write leaves the peer's row untouched");
}

{
  // Lost without ever finalizing (existing behaviour kept).
  const l = memoryLedger("tok_c");
  const heart = await executeScheduledPayoutClaimHeartbeatWork("led_c", "tok_c", l.renew, l.release, async () => {
    l.row.token = null;
    return "x";
  }, l.persist);
  assert(heart.kind === "heartbeat_lost", "unfinalized run with cleared token is heartbeat_lost");
}

{
  // A heartbeat tick that fires after finalize must not flip the run to lost.
  __setScheduledPayoutClaimHeartbeatIntervalMsForTests(10);
  const l = memoryLedger("tok_d");
  let renewsAfterFinalize = 0;
  let finalizedFlag = false;
  const heart = await executeScheduledPayoutClaimHeartbeatWork(
    "led_d",
    "tok_d",
    async (id, t) => {
      if (finalizedFlag) renewsAfterFinalize += 1;
      return l.renew(id, t);
    },
    l.release,
    async (handle) => {
      await sleep(35); // heartbeat renews while Stripe call is "in flight"
      await handle.finalizeIfOwner({ status: "submitted", processingClaimToken: null });
      finalizedFlag = true;
      await sleep(40); // post-finalize work (ingest etc.)
      return "done";
    },
    l.persist,
  );
  __setScheduledPayoutClaimHeartbeatIntervalMsForTests(null);
  assert(heart.kind === "ok", "heartbeat ticks after finalize do not report a lost claim");
  assert(renewsAfterFinalize === 0, `heartbeat stops after finalize (renews after=${renewsAfterFinalize})`);
}

{
  // finalizeIfOwner is single-shot.
  const l = memoryLedger("tok_e");
  let second: boolean | null = null;
  await executeScheduledPayoutClaimHeartbeatWork("led_e", "tok_e", l.renew, l.release, async (handle) => {
    await handle.finalizeIfOwner({ processingClaimToken: "tok_e", status: "submitted" });
    second = await handle.finalizeIfOwner({ status: "failed" });
    return null;
  }, l.persist);
  assert(second === false && l.row.status === "submitted", "second finalize is refused");
}

// ---------------------------------------------------------------------------
// DB: business runner end-to-end (Stripe mocked)
// ---------------------------------------------------------------------------
type CreateArgs = { stripeAccountId: string; amountCents: number; currency: string; idempotencyKey: string };
const createCalls: CreateArgs[] = [];
const payoutIdByKey = new Map<string, string>();
let createImpl: (a: CreateArgs) => Promise<unknown> = async (a) => fakePayout(a);
let availableCents = 0;

function fakePayout(a: CreateArgs, status = "pending"): Stripe.Payout {
  const id = payoutIdByKey.get(a.idempotencyKey) ?? `po_finalize_${payoutIdByKey.size + 1}_${Date.now()}`;
  payoutIdByKey.set(a.idempotencyKey, id); // Stripe idempotency: same key → same payout
  const now = Math.floor(Date.now() / 1000);
  return {
    id,
    object: "payout",
    amount: a.amountCents,
    currency: a.currency,
    status,
    method: "standard",
    type: "bank_account",
    automatic: false,
    created: now,
    arrival_date: now + 86400,
    metadata: {},
    livemode: false,
  } as unknown as Stripe.Payout;
}

function installMocks(): void {
  const destination = {
    listExternalAccounts: async () =>
      ({
        object: "list",
        data: [{ id: "ba_syn", object: "bank_account", currency: "eur", default_for_currency: true, available_payout_methods: ["standard"] }],
        has_more: false,
        url: "/v1/external_accounts",
      }) as never,
  };
  __setScheduledBankPayoutDestinationStripeFnsForTests(destination);
  const stripeFns = {
    retrieveBalance: (async () => ({
      object: "balance",
      livemode: false,
      available: [{ amount: availableCents, currency: "eur" }],
      pending: [{ amount: 0, currency: "eur" }],
    })) as never,
    listPendingPayouts: async () => false,
    createStandardPayout: (async (a: CreateArgs) => {
      createCalls.push(a);
      return createImpl(a);
    }) as never,
  };
  __setScheduledBankPayoutStripeFnsForTests(stripeFns);
  __setEmployeeScheduledBankPayoutStripeFnsForTests(stripeFns);
}
function resetRun(cents: number): void {
  createCalls.length = 0;
  availableCents = cents;
  createImpl = async (a) => fakePayout(a);
}

const cleanup: Array<() => Promise<unknown>> = [];
let seq = 0;
async function makeBusiness(schedule: BusinessBankPayoutSchedule = BusinessBankPayoutSchedule.every_3_days) {
  seq += 1;
  const tag = `${Date.now()}_${seq}`;
  const due = new Date(Date.now() - 60_000);
  const user = await prisma.user.create({
    data: {
      email: `claim-finalize-${tag}@caretip-test.local`,
      passwordHash: await bcrypt.hash("TestPass1!", 4),
      role: "MANAGER",
      emailVerified: true,
      hasCompletedOnboarding: true,
      business: {
        create: {
          name: `Claim Finalize ${tag}`,
          slug: `claim-finalize-${tag}`,
          verificationStatus: "verified",
          subscriptionTier: "premium",
          timezone: "Europe/Berlin",
          bankPayoutSchedule: schedule,
          bankPayoutNextScheduledAt: due,
          stripeAccountId: `acct_claimfin_${tag}`,
          stripePayoutsEnabled: true,
        },
      },
    },
    include: { business: true },
  });
  const businessId = user.business!.id;
  cleanup.push(async () => {
    await prisma.stripeConnectScheduledPayoutRequest.deleteMany({ where: { businessId } });
    await prisma.stripeConnectPayout.deleteMany({ where: { businessId } });
    await prisma.business.delete({ where: { id: businessId } });
    await prisma.user.delete({ where: { id: user.id } });
  });
  return { businessId, due, acct: user.business!.stripeAccountId! };
}
const ledgerRows = (businessId: string) =>
  prisma.stripeConnectScheduledPayoutRequest.findMany({ where: { businessId } });
const nextDue = async (businessId: string) =>
  (await prisma.business.findUnique({ where: { id: businessId }, select: { bankPayoutNextScheduledAt: true } }))!
    .bankPayoutNextScheduledAt!;
const expectedNext = (due: Date) =>
  computeNextEvery3DaysPayoutAt({ timezone: "Europe/Berlin", previousAnchorUtc: due });

installMocks();
try {
  // 1. Success reports created; window, ledger and payout history all settle in the same run.
  {
    resetRun(100);
    const b = await makeBusiness();
    const r = await runScheduledBankPayoutForBusiness(b.businessId);
    assert(r.outcome === "created", `single successful run reports created (got ${r.outcome}/${r.blockedReason ?? ""})`);
    assert(createCalls.length === 1 && createCalls[0]!.amountCents === 100, "exactly one Stripe create for 100c");
    assert(
      createCalls[0]!.idempotencyKey === scheduledBankPayoutStripeIdempotencyKey(b.businessId, b.due),
      "create uses the window idempotency key",
    );
    const [row] = await ledgerRows(b.businessId);
    assert(row?.status === LedgerStatus.submitted && row.stripePayoutId === r.stripePayoutId, "ledger submitted with Stripe id");
    assert(row?.processingClaimToken === null && row?.processingClaimedAt === null, "claim cleared after success");
    assert(row?.scheduleWindowKey === scheduleWindowKeyFromDate(b.due), "ledger keyed to the due window");
    const next = await nextDue(b.businessId);
    assert(next.getTime() === expectedNext(b.due).getTime(), `window advanced in the same run to ${expectedNext(b.due).toISOString()} (got ${next.toISOString()})`);
    const history = await prisma.stripeConnectPayout.findMany({ where: { businessId: b.businessId } });
    assert(history.length === 1 && history[0]!.stripePayoutId === r.stripePayoutId, "create-time payout history row written");

    // 2. Webhook still drives history afterwards (payout.paid updates the same row; no duplicate).
    const paid = fakePayout(createCalls[0]!, "paid");
    const ev = {
      id: `evt_finalize_paid_${Date.now()}`,
      object: "event",
      type: "payout.paid",
      account: b.acct,
      created: Math.floor(Date.now() / 1000) + 60,
      livemode: false,
      data: { object: paid },
    } as unknown as Stripe.Event;
    const wh = await handleConnectPayoutEvent(ev);
    const historyAfter = await prisma.stripeConnectPayout.findMany({ where: { businessId: b.businessId } });
    assert(wh.matched === true, `webhook matched (reason=${(wh as { reason?: string }).reason ?? ""})`);
    assert(historyAfter.length === 1 && historyAfter[0]!.status === StripeConnectPayoutStatus.paid, "webhook marks the single history row paid");

    // 3. Re-run in the same window after success: idempotent, no second Stripe call.
    await prisma.business.update({ where: { id: b.businessId }, data: { bankPayoutNextScheduledAt: b.due } });
    const again = await runScheduledBankPayoutForBusiness(b.businessId);
    assert(again.outcome === "created" && again.stripePayoutId === r.stripePayoutId, "same-window re-run returns the existing payout");
    assert(createCalls.length === 1 && (await ledgerRows(b.businessId)).length === 1, "no duplicate create or ledger row");
  }

  // 4. Stripe failure: correct reason, never submitted, window not advanced.
  {
    resetRun(5000);
    createImpl = async () => {
      throw Object.assign(new Error("Insufficient funds."), {
        type: "StripeInvalidRequestError",
        code: "balance_insufficient",
        statusCode: 400,
        rawType: "invalid_request_error",
      });
    };
    const b = await makeBusiness();
    const r = await runScheduledBankPayoutForBusiness(b.businessId);
    const [row] = await ledgerRows(b.businessId);
    assert(r.outcome === "blocked" && r.blockedReason === "permanent_failure", `permanent Stripe failure reported as permanent_failure (got ${r.blockedReason})`);
    assert(row?.status === LedgerStatus.failed && row.stripePayoutId === null, "failed payout is not marked submitted");
    assert(row?.processingClaimToken === null, "claim cleared after failure");
    assert((await nextDue(b.businessId)).getTime() === b.due.getTime(), "failed payout does not advance window");
    assert((await prisma.stripeConnectPayout.count({ where: { businessId: b.businessId } })) === 0, "no payout history for a failed create");
  }

  // 5. Retryable failure then retry: one idempotency key, one ledger row, at most one payout.
  {
    resetRun(3000);
    let first = true;
    createImpl = async (a) => {
      if (first) {
        first = false;
        throw Object.assign(new Error("Too many requests"), { type: "StripeRateLimitError", code: "rate_limit", statusCode: 429 });
      }
      return fakePayout(a);
    };
    const b = await makeBusiness();
    const r1 = await runScheduledBankPayoutForBusiness(b.businessId);
    assert(r1.outcome === "blocked" && r1.blockedReason === "retry_scheduled", `rate limit reported as retry_scheduled (got ${r1.blockedReason})`);
    await prisma.stripeConnectScheduledPayoutRequest.updateMany({
      where: { businessId: b.businessId },
      data: { nextRetryAt: new Date(Date.now() - 1000) },
    });
    await runScheduledBankPayoutForBusiness(b.businessId);
    const keys = new Set(createCalls.map((c) => c.idempotencyKey));
    const rows = await ledgerRows(b.businessId);
    assert(keys.size === 1 && rows.length === 1, "retry reuses the single idempotency key and ledger row");
    assert(rows.filter((r) => r.status === LedgerStatus.submitted).length <= 1, "at most one submitted payout for the window");
  }

  // 6. Genuine claim loss after Stripe create: never reported created, reconciliation required.
  {
    resetRun(2500);
    let ledgerId = "";
    createImpl = async (a) => {
      const [row] = await ledgerRows(b.businessId);
      ledgerId = row!.id;
      await prisma.stripeConnectScheduledPayoutRequest.update({
        where: { id: ledgerId },
        data: { processingClaimToken: "peer_worker_token", processingClaimedAt: new Date() },
      });
      return fakePayout(a);
    };
    const b = await makeBusiness();
    const r = await runScheduledBankPayoutForBusiness(b.businessId);
    const [row] = await ledgerRows(b.businessId);
    // Pre-existing fail-closed contract: a genuinely lost claim is reported as lost and the
    // fenced writes leave the new owner's row alone (recovery reconciles by metadata/idempotency key).
    assert(r.outcome === "blocked" && r.blockedReason === "processing_claim_heartbeat_lost", `stolen claim still detected as lost (got ${r.outcome}/${r.blockedReason})`);
    assert(row?.status !== LedgerStatus.submitted && row?.stripePayoutId === null, "stolen claim never marks ledger submitted");
    assert(row?.processingClaimToken === "peer_worker_token", "loser does not clear or overwrite the peer's claim");
    assert(row?.reconciliationStatus !== ScheduledPayoutReconciliationStatus.resolved, "loser does not mark reconciliation resolved");
    assert((await nextDue(b.businessId)).getTime() === b.due.getTime(), "stolen claim does not advance window");
    assert(!(await prisma.stripeConnectPayout.count({ where: { businessId: b.businessId } })), "loser writes no payout history");
    const callsBefore = createCalls.length;
    const rerun = await runScheduledBankPayoutForBusiness(b.businessId);
    assert(rerun.outcome === "blocked" && createCalls.length === callsBefore, `re-run while peer holds the claim makes no Stripe call (got ${rerun.blockedReason})`);
  }

  // 7. Concurrency: parallel runs → one create, window advanced exactly once; held claim blocks a peer.
  {
    resetRun(4200);
    let releaseCreate!: () => void;
    const gate = new Promise<void>((res) => (releaseCreate = res));
    let peerAcquired: boolean | null = null;
    createImpl = async (a) => {
      const [row] = await ledgerRows(b.businessId);
      peerAcquired = (await tryAcquireBusinessScheduledPayoutProcessingClaim(row!.id, "peer_corr")).acquired;
      await gate;
      return fakePayout(a);
    };
    const b = await makeBusiness();
    const p = Promise.all([runScheduledBankPayoutForBusiness(b.businessId), runScheduledBankPayoutForBusiness(b.businessId)]);
    await sleep(150);
    releaseCreate();
    const [x, y] = await p;
    assert(peerAcquired === false, "peer worker cannot acquire an active processing claim");
    assert(createCalls.length === 1, `parallel runs: one Stripe create (got ${createCalls.length})`);
    assert(x.outcome === "created", `first worker reports created (got ${x.outcome}/${x.blockedReason ?? ""})`);
    assert(y.outcome === "created" || y.outcome === "not_due", `second worker is idempotent (got ${y.outcome})`);
    assert((await nextDue(b.businessId)).getTime() === expectedNext(b.due).getTime(), "window advanced exactly once");
  }

  // 8. Daily accounts are untouched by the CareTip scheduler.
  {
    resetRun(9999);
    const b = await makeBusiness(BusinessBankPayoutSchedule.daily);
    const r = await runScheduledBankPayoutForBusiness(b.businessId);
    assert(r.outcome === "skipped" && createCalls.length === 0, "daily account skipped without Stripe calls");
    assert((await ledgerRows(b.businessId)).length === 0, "no ledger row for a daily account");
  }

  // 9. Employee runner: same fix applies.
  {
    resetRun(9802);
    const tag = `${Date.now()}_emp`;
    const hash = await bcrypt.hash("TestPass1!", 4);
    const empUser = await prisma.user.create({
      data: { email: `claimfin-emp-${tag}@caretip-test.local`, passwordHash: hash, role: "EMPLOYEE", emailVerified: true, hasCompletedOnboarding: true },
    });
    const mgr = await prisma.user.create({
      data: {
        email: `claimfin-mgr-${tag}@caretip-test.local`,
        passwordHash: hash,
        role: "MANAGER",
        emailVerified: true,
        hasCompletedOnboarding: true,
        business: { create: { name: `ClaimFin ${tag}`, slug: `claimfin-${tag}`, verificationStatus: "verified", subscriptionTier: "premium", timezone: "Europe/Berlin" } },
      },
      include: { business: true },
    });
    const employee = await prisma.employee.create({
      data: { name: "Claim Finalize Employee", jobTitle: "Staff", businessId: mgr.business!.id, userId: empUser.id, isActive: true, activationStatus: "active" },
    });
    const due = new Date(Date.now() - 60_000);
    await prisma.employeeStripeAccount.create({
      data: {
        employeeId: employee.id,
        stripeAccountId: `acct_claimfin_emp_${tag}`,
        stripePayoutsEnabled: true,
        bankPayoutSchedule: BusinessBankPayoutSchedule.every_3_days,
        bankPayoutNextScheduledAt: due,
      },
    });
    cleanup.push(async () => {
      await prisma.employeeStripeScheduledPayoutRequest.deleteMany({ where: { employeeId: employee.id } });
      await prisma.employeeStripeAccount.deleteMany({ where: { employeeId: employee.id } });
      await prisma.employee.deleteMany({ where: { id: employee.id } });
      await prisma.business.deleteMany({ where: { id: mgr.business!.id } });
      await prisma.user.deleteMany({ where: { id: { in: [empUser.id, mgr.id] } } });
    });
    const r = await runScheduledBankPayoutForEmployee(employee.id);
    assert(r.outcome === "created", `employee successful run reports created (got ${r.outcome}/${r.blockedReason ?? ""})`);
    const acct = await prisma.employeeStripeAccount.findUnique({ where: { employeeId: employee.id } });
    assert(acct!.bankPayoutNextScheduledAt!.getTime() === expectedNext(due).getTime(), "employee window advanced in the same run");
    const [row] = await prisma.employeeStripeScheduledPayoutRequest.findMany({ where: { employeeId: employee.id } });
    assert(row?.status === LedgerStatus.submitted && row.processingClaimToken === null, "employee ledger submitted, claim cleared");
    assert(createCalls.length === 1, "employee: one Stripe create");
  }
} finally {
  for (const fn of cleanup.reverse()) await fn().catch((e) => console.error("cleanup", e));
  __resetScheduledBankPayoutStripeFnsForTests();
  __resetEmployeeScheduledBankPayoutStripeFnsForTests();
  __resetScheduledBankPayoutDestinationStripeFnsForTests();
  await prisma.$disconnect();
}

console.log(`scheduled-bank-payout-claim-finalize-runtime: ok (${passed} assertions)`);
