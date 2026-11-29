/**
 * TEST FIXTURE (review L10): moved out of `src/services/employeeTipPayable.service.ts`, where it was
 * exported from production code although nothing in production called it.
 *
 * Adds a PAYABLE-share refund delta to a payable directly — no fee split, no Stripe evidence, no
 * refund row. Production refund events always go through `syncEmployeePayableRefundTotal` (via
 * `upsertStripeRefundEvent`). Older suites use this to put a payable into a refunded state quickly.
 *
 * Faithful to the removed helper: same row lock (SELECT … FOR UPDATE), same in-process serialization
 * key as the release path (`employee-tip-release:<employeeId>`, or `employee-tip-payable:<id>` without
 * an employee), refunds capped at payable − lost disputes, status `refunded` once fully refunded, and
 * afterwards the platform-hold reversal requirement is evaluated (it never reverses a transfer).
 */
import { EmployeeTipPayableStatus } from "@prisma/client";
import { prisma } from "../../src/prisma.js";
import { runSerializedByKey } from "../../src/utils/serializedByKey.js";

export async function applyRefundToEmployeePayable(params: { transactionId: string; refundedCents: number }): Promise<boolean> {
  if (!Number.isInteger(params.refundedCents) || params.refundedCents <= 0) return false;
  const head = await prisma.employeeTipPayable.findUnique({
    where: { transactionId: params.transactionId },
    select: { id: true, employeeId: true },
  });
  if (!head) return false;
  const lockKey = head.employeeId ? `employee-tip-release:${head.employeeId}` : `employee-tip-payable:${head.id}`;
  const ran = await runSerializedByKey(lockKey, () =>
    prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM employee_tip_payables WHERE id = ${head.id} FOR UPDATE`;
        const row = await tx.employeeTipPayable.findUnique({ where: { id: head.id } });
        if (!row) return false;
        const refundCap = Math.max(0, row.payableCents - row.disputedLostCents);
        const nextRefunded = Math.min(refundCap, row.refundedCents + params.refundedCents);
        if (nextRefunded - row.refundedCents > 0) {
          await tx.employeeTipPayable.update({
            where: { id: row.id },
            data: {
              refundedCents: nextRefunded,
              status: nextRefunded >= row.payableCents ? EmployeeTipPayableStatus.refunded : row.status,
            },
          });
        }
        return true;
      },
      { timeout: 30_000, maxWait: 10_000 },
    ),
  );
  if (ran) {
    const { evaluatePlatformHoldRefundReversal } = await import("../../src/services/finance/platformHoldRefundReversal.service.js");
    await evaluatePlatformHoldRefundReversal(head.id);
  }
  return ran;
}
