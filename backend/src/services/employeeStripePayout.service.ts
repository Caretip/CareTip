/**
 * Employee Stripe → bank/card payout observation.
 * Distinct from StripeConnectPayout (business) and EmployeeTipPayable (CareTip transfer).
 */
import { StripeConnectPayoutStatus } from "@prisma/client";
import { prisma } from "../prisma.js";
import { runSerializedByKey } from "../utils/serializedByKey.js";
import { isPrismaUniqueViolation } from "../utils/prismaErrors.js";
import {
  decidePayoutWrite,
  detectPayoutReturn,
  isPayoutApiObservation,
  parsePayoutObject,
  payoutReturnClockAllowanceSec,
  payoutReturnReferenceTime,
  provenanceOnCreate,
  provenanceOnUpdate,
  retryPayoutWriteOnConflict,
  storedPayoutTimes,
  type HandleConnectPayoutResult,
} from "./stripeConnectPayout.service.js";
import { recordPayoutReturn } from "./payoutReturns.service.js";
import type Stripe from "stripe";

function accountSuffix(accountId: string): string {
  return accountId.length <= 8 ? accountId : accountId.slice(-8);
}

export async function persistEmployeeConnectPayout(args: {
  employeeId: string;
  stripeAccountId: string;
  parsed: NonNullable<ReturnType<typeof parsePayoutObject>>;
  eventCreated: number;
  eventType: string;
  eventId: string | null;
  /** Last four of the destination from an expanded live read. A webhook never clears it. */
  destinationLast4?: string | null;
}): Promise<HandleConnectPayoutResult> {
  const { employeeId, stripeAccountId: accountId, parsed, eventCreated, eventType, eventId } = args;
  const source = isPayoutApiObservation(eventType) ? "api" : "webhook";
  const destinationLast4 =
    typeof args.destinationLast4 === "string" && /^\d{4}$/.test(args.destinationLast4) ? args.destinationLast4 : null;

  const employee = await prisma.employee.findUnique({
    where: { id: employeeId },
    select: { id: true, businessId: true, isDeleted: true },
  });
  if (!employee) {
    return { matched: false, reason: "unknown_employee" };
  }

  const persistOnce = async (): Promise<HandleConnectPayoutResult | null> => {
    const now = new Date();
    const existing = await prisma.employeeStripePayout.findUnique({
      where: { stripePayoutId: parsed.stripePayoutId },
    });

    if (existing) {
      if (existing.employeeId !== employeeId || existing.stripeAccountId !== accountId) {
        console.error("[stripe.employeePayout] payout_attribution_conflict", {
          payoutSuffix: parsed.stripePayoutId.slice(-8),
          accountSuffix: accountSuffix(accountId),
        });
        return { matched: false, reason: "attribution_conflict", payoutRowId: existing.id };
      }
      const stored = storedPayoutTimes(existing);
      const decision = decidePayoutWrite({
        source,
        storedStatus: existing.status,
        stored,
        incomingStatus: parsed.status,
        incomingEventCreated: eventCreated,
      });
      if (!decision.apply) {
        // paid then failed (either delivery order) is a bank return: the row keeps its paid
        // history and the return is recorded separately.
        const returned = detectPayoutReturn({
          storedStatus: existing.status,
          storedEventCreated: payoutReturnReferenceTime(stored),
          storedPaidAt: existing.paidAt,
          incomingStatus: parsed.status,
          incomingEventCreated: eventCreated,
          clockAllowanceSec: payoutReturnClockAllowanceSec(source, stored),
        });
        let returnRecorded = false;
        if (returned) {
          const failed = parsed.status === StripeConnectPayoutStatus.failed ? parsed : null;
          const rec = await recordPayoutReturn({
            payoutKind: "employee",
            payoutRowId: existing.id,
            stripePayoutId: existing.stripePayoutId,
            stripeAccountId: existing.stripeAccountId,
            businessId: existing.businessId,
            employeeId,
            amountCents: existing.amountCents,
            currency: existing.currency,
            originalPaidAt: returned.originalPaidAt,
            returnedAt: failed ? new Date(Math.max(eventCreated, 1) * 1000) : (existing.failedAt ?? now),
            failureCode: failed?.failureCode ?? existing.failureCode,
            failureMessage: failed?.failureMessage ?? existing.failureMessage,
            failureBalanceTransactionId: failed?.failureBalanceTransactionId ?? null,
            stripeEventId: eventId,
            detectedVia: source === "api" ? "api_sync" : "webhook",
          });
          returnRecorded = rec.created;
        }
        return {
          matched: true,
          skippedStale: true,
          payoutRowId: existing.id,
          businessId: existing.businessId,
          employeeId,
          reason: returned ? "payout_returned" : decision.reason,
          ...(returnRecorded ? { returnRecorded: true } : {}),
        };
      }

      const paidAt =
        parsed.status === StripeConnectPayoutStatus.paid ? (existing.paidAt ?? now) : existing.paidAt;
      const failedAt =
        parsed.status === StripeConnectPayoutStatus.failed ? (existing.failedAt ?? now) : existing.failedAt;
      const canceledAt =
        parsed.status === StripeConnectPayoutStatus.canceled
          ? (existing.canceledAt ?? now)
          : existing.canceledAt;

      const applied = await prisma.employeeStripePayout.updateMany({
        where: {
          id: existing.id,
          status: existing.status,
          lastStripeEventCreated: existing.lastStripeEventCreated,
          lastApiSyncAt: existing.lastApiSyncAt,
        },
        data: {
          amountCents: parsed.amountCents,
          currency: parsed.currency,
          status: parsed.status,
          arrivalDate: parsed.arrivalDate,
          method: parsed.method,
          payoutType: parsed.payoutType,
          description: parsed.description,
          applicationFeeAmountCents: parsed.applicationFeeAmountCents,
          stripeApplicationFeeId: parsed.stripeApplicationFeeId,
          failureCode:
            parsed.status === StripeConnectPayoutStatus.failed
              ? parsed.failureCode
              : existing.failureCode,
          failureMessage:
            parsed.status === StripeConnectPayoutStatus.failed
              ? parsed.failureMessage
              : existing.failureMessage,
          stripeCreatedAt: parsed.stripeCreatedAt,
          ...provenanceOnUpdate({ source, existing, stored, eventCreated, eventType, eventId, now }),
          ...(destinationLast4 ? { destinationLast4 } : {}),
          paidAt,
          failedAt,
          canceledAt,
        },
      });
      if (applied.count === 0) return null;
      console.info("[stripe.employeePayout] payout_persisted", {
        employeeId,
        payoutSuffix: parsed.stripePayoutId.slice(-8),
        reason: "updated",
        status: parsed.status,
      });
      return {
        matched: true,
        payoutRowId: existing.id,
        businessId: existing.businessId,
        employeeId,
        reason: "employee_payout",
      };
    }

    const created = await prisma.employeeStripePayout.create({
      data: {
        employeeId,
        businessId: employee.businessId,
        stripeAccountId: accountId,
        stripePayoutId: parsed.stripePayoutId,
        amountCents: parsed.amountCents,
        currency: parsed.currency,
        status: parsed.status,
        arrivalDate: parsed.arrivalDate,
        method: parsed.method,
        payoutType: parsed.payoutType,
        applicationFeeAmountCents: parsed.applicationFeeAmountCents,
        stripeApplicationFeeId: parsed.stripeApplicationFeeId,
        description: parsed.description,
        failureCode: parsed.failureCode,
        failureMessage: parsed.failureMessage,
        stripeCreatedAt: parsed.stripeCreatedAt,
        ...provenanceOnCreate({ source, eventCreated, eventType, eventId, now }),
        destinationLast4,
        paidAt: parsed.status === StripeConnectPayoutStatus.paid ? now : null,
        failedAt: parsed.status === StripeConnectPayoutStatus.failed ? now : null,
        canceledAt: parsed.status === StripeConnectPayoutStatus.canceled ? now : null,
      },
    }).catch((err: unknown) => {
      if (isPrismaUniqueViolation(err)) return null;
      throw err;
    });
    if (!created) return null;
    console.info("[stripe.employeePayout] payout_persisted", {
      employeeId,
      payoutSuffix: parsed.stripePayoutId.slice(-8),
      reason: "created",
      status: parsed.status,
    });
    return {
      matched: true,
      payoutRowId: created.id,
      businessId: employee.businessId,
      employeeId,
      reason: "employee_payout",
    };
  };

  const result = await runSerializedByKey(`employee-connect-payout:${parsed.stripePayoutId}`, () =>
    retryPayoutWriteOnConflict(persistOnce, parsed.stripePayoutId),
  );
  // Notify only after a write was applied (never for stale or rejected events). Deduplicated
  // per payout and status, so webhook retries and sync reruns cannot notify twice.
  if (result.matched && result.payoutRowId && (!result.skippedStale || result.returnRecorded)) {
    const rowId = result.payoutRowId;
    const returned = result.returnRecorded === true;
    void import("./notifications/payoutNotifications.service.js")
      .then(({ notifyEmployeePayoutChange, notifyEmployeePayoutReturn }) =>
        returned ? notifyEmployeePayoutReturn(rowId) : notifyEmployeePayoutChange(rowId),
      )
      .catch((err) => {
        console.error("[stripe.employeePayout] notification failed; the sweep will retry", {
          reason: err instanceof Error ? err.message.slice(0, 200) : "unknown",
        });
      });
  }
  return result;
}

export async function persistEmployeePayoutFromStripeObject(args: {
  employeeId: string;
  stripeAccountId: string;
  payout: Stripe.Payout;
  destinationLast4?: string | null;
}): Promise<HandleConnectPayoutResult> {
  const parsed = parsePayoutObject(args.payout);
  if (!parsed) return { matched: false, reason: "invalid_payout_object" };
  return persistEmployeeConnectPayout({
    employeeId: args.employeeId,
    stripeAccountId: args.stripeAccountId,
    parsed,
    // Live read: used only for bank-return detection. It is never stored as a webhook event time.
    eventCreated: Math.floor(Date.now() / 1000),
    eventType: "payout.api_sync",
    eventId: null,
    destinationLast4: args.destinationLast4 ?? null,
  });
}
