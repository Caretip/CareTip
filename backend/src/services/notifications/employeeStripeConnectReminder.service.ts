/**
 * Manager action: remind team members whose Stripe payout account is not ready yet.
 *
 * - Channels: in-app inbox + push (push still follows each employee's own push setting).
 * - At most one reminder per employee per 24 hours, however often the manager presses the button.
 * - Only in "direct to employee" payout mode: in business-distribution mode the venue receives the
 *   tips and staff do not need Stripe, so a reminder would be wrong.
 * - Recipients come strictly from the manager's own business.
 */
import { EmployeeTipPayoutMode } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { NotificationType } from "../push/notification.types.js";
import { deliverUserNotification } from "./notificationOrchestrator.service.js";
import { isEmployeeRecipientReady } from "../employeeTipRouting.service.js";
import { runSerializedByKey } from "../../utils/serializedByKey.js";

export const STRIPE_CONNECT_REMINDER_WINDOW_MS = 24 * 60 * 60_000;
const DEDUPE_PREFIX = "stripe-connect-reminder:";

export type StripeConnectReminderResult =
  | { ok: true; reminded: number; alreadyReminded: number; eligible: number }
  | { ok: false; reason: "not_found" | "not_direct_mode" };

let clockForTests: (() => number) | null = null;
export function __setStripeConnectReminderClockForTests(fn: (() => number) | null): void {
  clockForTests = fn;
}
const nowMs = () => (clockForTests ? clockForTests() : Date.now());

async function remindImpl(businessId: string): Promise<StripeConnectReminderResult> {
  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: { id: true, name: true, employeeTipPayoutMode: true },
  });
  if (!business) return { ok: false, reason: "not_found" };
  if (business.employeeTipPayoutMode !== EmployeeTipPayoutMode.direct_to_employee) {
    return { ok: false, reason: "not_direct_mode" };
  }

  const employees = await prisma.employee.findMany({
    where: {
      businessId,
      isDeleted: false,
      isActive: true,
      activationStatus: "active",
      userId: { not: null },
    },
    select: {
      id: true,
      userId: true,
      user: { select: { id: true, isActive: true } },
      stripeAccount: {
        select: { stripeAccountId: true, stripeConnectStatus: true, stripePayoutsEnabled: true },
      },
    },
  });

  const eligible = employees.filter(
    (e) => e.user?.isActive === true && !(e.stripeAccount && isEmployeeRecipientReady(e.stripeAccount)),
  );

  const since = new Date(nowMs() - STRIPE_CONNECT_REMINDER_WINDOW_MS);
  let reminded = 0;
  let alreadyReminded = 0;

  for (const emp of eligible) {
    const userId = emp.user!.id;
    const recent = await prisma.notification.findFirst({
      where: { userId, dedupeKey: { startsWith: `${DEDUPE_PREFIX}${emp.id}:` }, createdAt: { gte: since } },
      select: { id: true },
    });
    if (recent) {
      alreadyReminded += 1;
      continue;
    }
    const result = await deliverUserNotification({
      userId,
      payload: {
        type: NotificationType.SYSTEM_ALERT,
        title: "Connect Stripe to get paid",
        body: `${business.name} asked you to connect Stripe so your tips can be paid out.`,
        localeTemplate: { id: "employee_stripe_connect_reminder", params: { businessName: business.name } },
        url: "/employee/payments/connect",
        timestamp: new Date(nowMs()).toISOString(),
        metadata: { businessId, employeeId: emp.id, entityId: emp.id },
      },
      channels: { in_app: true, push: true, email: false },
      dedupeKey: `${DEDUPE_PREFIX}${emp.id}:${nowMs()}`,
    });
    if (result.skipped) alreadyReminded += 1;
    else reminded += 1;
  }

  return { ok: true, reminded, alreadyReminded, eligible: eligible.length };
}

/** One run per business at a time, so a double click cannot remind twice. */
export function remindEmployeesToConnectStripe(businessId: string): Promise<StripeConnectReminderResult> {
  return runSerializedByKey(`stripe-connect-reminder:${businessId}`, () => remindImpl(businessId));
}
