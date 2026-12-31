/**
 * Employee Instant Payouts against the employee Stripe Connect account.
 *
 * Amount and destination are Stripe-authoritative. CareTip does not subtract a second 2.5%.
 * The employee-facing 2.5% Instant total is Stripe Platform Pricing / net_available, not a
 * homemade Instant application-fee parameter (that parameter is not used).
 * Instant is not a CareTip → bank payout and is not a CareTip SCT.
 */
import { StripeConnectInstantPayoutRequestStatus } from "@prisma/client";
import { EMPLOYEE_INSTANT_PAYOUT_MIN_CENTS } from "../config/employeeInstantPayout.js";
import { prisma } from "../prisma.js";
import { instantPayoutInFlightCutoff, withInstantPayoutAccountLock } from "../lib/instantPayoutInFlightGuard.js";
import { runSerializedByKey } from "../utils/serializedByKey.js";
import { isPrismaUniqueViolation } from "../utils/prismaErrors.js";
import { StripeConnectError } from "./stripeConnect.service.js";
import {
  CARETIP_INSTANT_PAYOUT_TARGET_TOTAL_FEE_BPS,
  createInstantPayoutOnConnectedAccount,
  evaluateInstantPayoutForStripeAccount,
  evaluatePendingReleasesForStripeAccount,
  instantPayoutInFlightError,
  instantPayoutMaxCents,
  isStripeIdempotencyKeyInUse,
  mapInstantPayoutCreateError,
  normalizeInstantPayoutIdempotencyKey,
  stripeInstantPayoutMinCents,
  toPublicInstantEligibility,
  type InstantPayoutEligibilityDto,
  type InstantPayoutReason,
  type PendingReleasesReadDto,
} from "./stripeConnectInstantPayout.service.js";
import { resolveActiveEmployeeForConnect } from "./employeeStripeConnect.service.js";
import {
  INSTANT_PAYOUT_TERMS_CONTEXT_EMPLOYEE,
  assertAndRecordInstantPayoutTerms,
} from "../lib/instantPayoutTerms.js";

export type EmployeeInstantPayoutEligibilityDto = InstantPayoutEligibilityDto & {
  minPayoutCents: number;
  stakeholderMinCents: number;
  stripeMinCents: number;
  feeSource: "stripe_platform_pricing" | "unknown";
};

export type EmployeeInstantPayoutDto = {
  requestId: string;
  amountCents: number;
  currency: string;
  status: "pending" | "submitted" | "failed";
  method: "instant";
};

function withEmployeeMin(pub: InstantPayoutEligibilityDto, currency: string | null): EmployeeInstantPayoutEligibilityDto {
  const stripeMin = stripeInstantPayoutMinCents(currency ?? "eur");
  const minPayoutCents = Math.max(stripeMin, EMPLOYEE_INSTANT_PAYOUT_MIN_CENTS);
  return {
    ...pub,
    minPayoutCents,
    stakeholderMinCents: EMPLOYEE_INSTANT_PAYOUT_MIN_CENTS,
    stripeMinCents: stripeMin,
    feeSource: pub.feeConfigured ? "stripe_platform_pricing" : "unknown",
    targetTotalFeeBps: CARETIP_INSTANT_PAYOUT_TARGET_TOTAL_FEE_BPS,
  };
}

function emptyEmployeeEligibility(reason: InstantPayoutReason): EmployeeInstantPayoutEligibilityDto {
  return withEmployeeMin(
    {
      connected: false,
      eligible: false,
      reason,
      payoutsEnabled: false,
      currency: null,
      instantAvailableGrossCents: 0,
      instantAvailableNetCents: 0,
      availableCents: 0,
      pendingCents: 0,
      balancesRetrieved: false,
      pendingReleases: null,
      pendingReleasesComplete: false,
      platformFeeCents: 0,
      feeConfigured: false,
      targetTotalFeeBps: CARETIP_INSTANT_PAYOUT_TARGET_TOTAL_FEE_BPS,
      displayedFeeBps: null,
      destinationLast4: null,
      destinationKind: null,
      canOpenExpressDashboard: false,
    },
    "eur",
  );
}

async function loadEmployeeStripeAccount(employeeId: string) {
  return prisma.employeeStripeAccount.findUnique({
    where: { employeeId },
    select: {
      stripeAccountId: true,
      stripePayoutsEnabled: true,
    },
  });
}

/** Balances and Instant eligibility. `deferPendingReleases`: release dates are read separately (display only). */
export type EmployeeEligibilityReadOptions = { deferPendingReleases?: boolean };

export async function getEmployeeInstantPayoutEligibilityForStripeAccount(
  employeeId: string,
  account: { stripeAccountId: string; stripePayoutsEnabled: boolean },
  opts?: EmployeeEligibilityReadOptions,
): Promise<EmployeeInstantPayoutEligibilityDto> {
  if (!account.stripeAccountId.startsWith("acct_")) {
    return emptyEmployeeEligibility("not_connected");
  }

  const snap = await evaluateInstantPayoutForStripeAccount({
    stripeAccountId: account.stripeAccountId,
    payoutsEnabledFallback: account.stripePayoutsEnabled,
    minNetCents: EMPLOYEE_INSTANT_PAYOUT_MIN_CENTS,
    logContext: { employeeId },
    includePendingReleases: opts?.deferPendingReleases !== true,
  });
  return withEmployeeMin(toPublicInstantEligibility(snap), snap.currency);
}

export async function getEmployeeInstantPayoutEligibilityForUser(
  userId: string,
  opts?: EmployeeEligibilityReadOptions,
): Promise<EmployeeInstantPayoutEligibilityDto> {
  const actor = await resolveActiveEmployeeForConnect(userId);
  const account = await loadEmployeeStripeAccount(actor.employeeId);
  if (!account?.stripeAccountId?.startsWith("acct_")) {
    return emptyEmployeeEligibility("not_connected");
  }

  return getEmployeeInstantPayoutEligibilityForStripeAccount(actor.employeeId, account, opts);
}

/**
 * Release dates for the signed-in employee's own pending balance (display only). Resolved from the
 * session user exactly like the eligibility read, so it can never return another employee's account.
 */
export async function getEmployeePendingReleasesForUser(userId: string): Promise<PendingReleasesReadDto> {
  const actor = await resolveActiveEmployeeForConnect(userId);
  const account = await loadEmployeeStripeAccount(actor.employeeId);
  if (!account?.stripeAccountId?.startsWith("acct_")) {
    return { balancesRetrieved: false, currency: "eur", pendingCents: 0, pendingReleases: null, pendingReleasesComplete: false };
  }
  return evaluatePendingReleasesForStripeAccount(account.stripeAccountId);
}

function toDto(row: {
  id: string;
  amountCents: number;
  currency: string;
  status: StripeConnectInstantPayoutRequestStatus;
}): EmployeeInstantPayoutDto {
  return {
    requestId: row.id,
    amountCents: row.amountCents,
    currency: row.currency,
    status:
      row.status === StripeConnectInstantPayoutRequestStatus.submitted
        ? "submitted"
        : row.status === StripeConnectInstantPayoutRequestStatus.failed
          ? "failed"
          : "pending",
    method: "instant",
  };
}

export async function createEmployeeInstantPayoutForUser(args: {
  userId: string;
  idempotencyKey: unknown;
  termsVersion?: unknown;
  language?: string;
}): Promise<{ payout: EmployeeInstantPayoutDto; eligibility: EmployeeInstantPayoutEligibilityDto }> {
  const actor = await resolveActiveEmployeeForConnect(args.userId);
  const idempotencyKey = normalizeInstantPayoutIdempotencyKey(args.idempotencyKey);
  const ledgerKey = `caretip_employee_instant_payout:${actor.employeeId}:${idempotencyKey}`;

  return runSerializedByKey(`employee-instant-payout:${actor.employeeId}`, async () => {
    const existing = await prisma.employeeInstantPayoutRequest.findUnique({
      where: { idempotencyKey: ledgerKey },
    });
    if (existing?.status === StripeConnectInstantPayoutRequestStatus.submitted) {
      const eligibility = await getEmployeeInstantPayoutEligibilityForUser(args.userId);
      return { payout: toDto(existing), eligibility };
    }

    const account = await loadEmployeeStripeAccount(actor.employeeId);
    if (!account?.stripeAccountId?.startsWith("acct_")) {
      throw new StripeConnectError(
        "Instant Payout is not available for this account.",
        "INSTANT_PAYOUT_NOT_CONNECTED",
        400,
      );
    }

    const snap = await evaluateInstantPayoutForStripeAccount({
      stripeAccountId: account.stripeAccountId,
      payoutsEnabledFallback: account.stripePayoutsEnabled,
      minNetCents: EMPLOYEE_INSTANT_PAYOUT_MIN_CENTS,
      logContext: { employeeId: actor.employeeId },
    });
    const eligibility = withEmployeeMin(toPublicInstantEligibility(snap), snap.currency);

    if (!snap.eligible || !snap.destinationId || !snap.currency) {
      throw new StripeConnectError(
        snap.reason === "no_instant_destination"
          ? "Add an Instant-eligible payout method in Stripe before requesting an Instant Payout."
          : snap.reason === "zero_balance" || snap.reason === "below_minimum"
            ? snap.reason === "below_minimum"
              ? "Instant payout is available from €30."
              : "There is no Instant Payout balance available right now."
            : "Instant Payout is not available for this account.",
        `INSTANT_PAYOUT_${snap.reason.toUpperCase()}`,
        400,
      );
    }

    const amountCents = snap.instantAvailableNetCents;
    if (amountCents < EMPLOYEE_INSTANT_PAYOUT_MIN_CENTS) {
      throw new StripeConnectError(
        "Instant payout is available from €30.",
        "INSTANT_PAYOUT_BELOW_MINIMUM",
        400,
      );
    }
    const max = instantPayoutMaxCents(snap.currency);
    if (amountCents > max) {
      throw new StripeConnectError(
        "This Instant Payout exceeds Stripe’s maximum for this currency.",
        "INSTANT_PAYOUT_ABOVE_MAXIMUM",
        400,
      );
    }

    await assertAndRecordInstantPayoutTerms({
      userId: args.userId,
      context: INSTANT_PAYOUT_TERMS_CONTEXT_EMPLOYEE,
      submittedVersion: args.termsVersion,
      language: args.language,
      idempotencyKey: ledgerKey,
    });

    const currency = snap.currency;
    // A retry of the same key continues its own request. A different key while another request for
    // this employee is still pending is refused, on every instance (see instantPayoutInFlightGuard).
    const request =
      existing ??
      (await withInstantPayoutAccountLock(`employee.${actor.employeeId}`, async (tx) => {
        const sameKey = await tx.employeeInstantPayoutRequest.findUnique({
          where: { idempotencyKey: ledgerKey },
        });
        if (sameKey) return sameKey;
        const inFlight = await tx.employeeInstantPayoutRequest.findFirst({
          where: {
            employeeId: actor.employeeId,
            status: StripeConnectInstantPayoutRequestStatus.pending,
            createdAt: { gte: instantPayoutInFlightCutoff() },
          },
          select: { id: true },
        });
        if (inFlight) throw instantPayoutInFlightError();
        return tx.employeeInstantPayoutRequest.create({
          data: {
            employeeId: actor.employeeId,
            idempotencyKey: ledgerKey,
            amountCents,
            currency,
            status: StripeConnectInstantPayoutRequestStatus.pending,
          },
        });
      }).catch(async (err: unknown) => {
        if (!isPrismaUniqueViolation(err)) throw err;
        return prisma.employeeInstantPayoutRequest.findUniqueOrThrow({
          where: { idempotencyKey: ledgerKey },
        });
      }));

    if (request.status === StripeConnectInstantPayoutRequestStatus.submitted) {
      return { payout: toDto(request), eligibility };
    }

    let stripePayoutId: string;
    try {
      const stripePayout = await createInstantPayoutOnConnectedAccount({
        stripeAccountId: snap.stripeAccountId,
        amountCents,
        currency: snap.currency,
        destination: snap.destinationId,
        idempotencyKey: ledgerKey,
      });
      stripePayoutId = stripePayout.id;
    } catch (err) {
      if (isStripeIdempotencyKeyInUse(err)) throw instantPayoutInFlightError();
      await prisma.employeeInstantPayoutRequest.updateMany({
        where: { id: request.id, status: StripeConnectInstantPayoutRequestStatus.pending },
        data: {
          status: StripeConnectInstantPayoutRequestStatus.failed,
          failureCode: "stripe_create_failed",
        },
      });
      throw mapInstantPayoutCreateError(err);
    }
    const updated = await prisma.employeeInstantPayoutRequest.update({
      where: { id: request.id },
      data: {
        status: StripeConnectInstantPayoutRequestStatus.submitted,
        stripePayoutId,
        amountCents,
        currency: snap.currency,
      },
    });
    const nextEligibility = await getEmployeeInstantPayoutEligibilityForUser(args.userId);
    return { payout: toDto(updated), eligibility: nextEligibility };
  });
}
