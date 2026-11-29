/**
 * Durable payment discrepancies (webhook handlers and the payment reconciliation job).
 * One row per distinct problem (fingerprint = workflow:kind:subject). Recording is idempotent:
 * a repeat sighting bumps `occurrences`/`lastSeenAt` and reopens a resolved row.
 */
import { Prisma, PaymentDiscrepancyStatus } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { captureServerException } from "../../instrument/sentry.js";

export type PaymentWorkflow = "tip" | "qr_order" | "subscription" | "refund";

export type RecordPaymentDiscrepancyInput = {
  workflow: PaymentWorkflow;
  kind: string;
  subjectKey: string;
  businessId?: string | null;
  stripePaymentIntentId?: string | null;
  stripeCheckoutSessionId?: string | null;
  transactionId?: string | null;
  physicalQrOrderId?: string | null;
  details?: Record<string, unknown>;
  /** Alert ops on first sighting (Sentry). Default true. */
  alert?: boolean;
};

export function paymentDiscrepancyFingerprint(workflow: string, kind: string, subjectKey: string): string {
  return `${workflow}:${kind}:${subjectKey}`.slice(0, 191);
}

/** Returns true when this call opened (or reopened) the discrepancy. */
export async function recordPaymentDiscrepancy(input: RecordPaymentDiscrepancyInput): Promise<boolean> {
  const fingerprint = paymentDiscrepancyFingerprint(input.workflow, input.kind, input.subjectKey);
  const now = new Date();
  const details = (input.details ?? {}) as Prisma.InputJsonValue;
  const sighting = {
    occurrences: { increment: 1 },
    lastSeenAt: now,
    details,
  };
  // "Opened" is decided by the database, not by an earlier read: exactly one concurrent caller wins
  // the insert (or the reopen), so a discrepancy alerts once however many instances see it.
  let opened = false;
  const reopenOrCount = async () => {
    // Reopen an automatically resolved problem that came back. A row an administrator resolved is
    // never reopened automatically: the sighting is still counted (occurrences, lastSeenAt).
    const reopened = await prisma.paymentDiscrepancy.updateMany({
      where: { fingerprint, status: { not: PaymentDiscrepancyStatus.open }, adminResolution: null },
      data: { ...sighting, status: PaymentDiscrepancyStatus.open, resolvedAt: null },
    });
    if (reopened.count === 1) return true;
    await prisma.paymentDiscrepancy.update({ where: { fingerprint }, data: sighting });
    return false;
  };
  // Fast path for repeat sightings (the common case); the insert below only races on a first sighting.
  const known = await prisma.paymentDiscrepancy.findUnique({ where: { fingerprint }, select: { id: true } });
  if (known) {
    opened = await reopenOrCount();
  } else try {
    await prisma.paymentDiscrepancy.create({
      data: {
        fingerprint,
        workflow: input.workflow,
        kind: input.kind,
        subjectKey: input.subjectKey.slice(0, 191),
        businessId: input.businessId ?? null,
        stripePaymentIntentId: input.stripePaymentIntentId ?? null,
        stripeCheckoutSessionId: input.stripeCheckoutSessionId ?? null,
        transactionId: input.transactionId ?? null,
        physicalQrOrderId: input.physicalQrOrderId ?? null,
        details,
      },
    });
    opened = true;
  } catch (err) {
    if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
    // Another instance inserted it first: reopen if resolved (one caller wins), else count the sighting.
    opened = await reopenOrCount();
  }
  if (opened) {
    console.warn("[payment.discrepancy] opened", {
      workflow: input.workflow,
      kind: input.kind,
      subjectKey: input.subjectKey,
    });
    if (input.alert !== false) {
      captureServerException(new Error(`Payment discrepancy: ${input.workflow}/${input.kind}`), {
        workflow: input.workflow,
        kind: input.kind,
        subjectKey: input.subjectKey,
      });
    }
  }
  return opened;
}

/**
 * Closes open discrepancies for `subjectKey` whose kind is not in `stillPresentKinds`
 * (a later check found that object consistent again).
 */
export async function resolvePaymentDiscrepanciesForSubject(params: {
  workflow: PaymentWorkflow;
  subjectKey: string;
  stillPresentKinds: string[];
  status?: "resolved" | "auto_repaired";
  onlyKinds?: string[];
}): Promise<number> {
  const updated = await prisma.paymentDiscrepancy.updateMany({
    where: {
      workflow: params.workflow,
      subjectKey: params.subjectKey,
      status: PaymentDiscrepancyStatus.open,
      kind: {
        notIn: params.stillPresentKinds,
        ...(params.onlyKinds ? { in: params.onlyKinds } : {}),
      },
    },
    data: {
      status:
        params.status === "auto_repaired"
          ? PaymentDiscrepancyStatus.auto_repaired
          : PaymentDiscrepancyStatus.resolved,
      resolvedAt: new Date(),
    },
  });
  return updated.count;
}
