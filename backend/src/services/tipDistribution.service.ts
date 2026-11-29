/**
 * Off-platform employee tip distribution for business_distribution routing.
 * EmployeeTipPayable remains authoritative for entitlement; distribution records
 * represent what the business says it paid employees outside CareTip/Stripe.
 */
import {
  EmployeeTipChargeModel,
  EmployeeTipPayableStatus,
  EmployeeTipPayoutMode,
  Prisma,
} from "@prisma/client";
import { prisma } from "../prisma.js";
import { remainingPayableCents, type EmployeePayableMoneyRow } from "./employeeTipPayable.service.js";
import { businessDistributionObservabilityForBusiness } from "./businessDistributionIntegrity.service.js";
import { runSerializedByKey } from "../utils/serializedByKey.js";
import { isPrismaUniqueViolation } from "../utils/prismaErrors.js";
import {
  succeededRefundTotalsForTips,
  unverifiedRefundHoldCents,
  UNVERIFIED_REFUND_ALLOCATION,
  UNVERIFIED_REFUND_HOLD_SQL,
} from "./finance/distributionRefundHold.js";

/**
 * One employee's business-distribution position. Money figures are on ONE basis — after refunds
 * (review L4): grossCents = guest tips minus guest refunds, platformFeeCents = CareTip fee minus its
 * share of refunds, netEntitlementCents = payable minus its share of refunds, so
 * grossCents = platformFeeCents + netEntitlementCents for every row.
 */
export type TipDistributionEmployeeRow = {
  employeeId: string | null;
  employeeName: string | null;
  grossCents: number;
  platformFeeCents: number;
  netEntitlementCents: number;
  distributedCents: number;
  remainingCents: number;
  tipCount: number;
  overDistributedCents: number;
  /** Withheld from remainingCents until Stripe verifies a refund split (review M3). */
  heldUnverifiedCents: number;
  /** Tips with an unverified refund split. */
  unverifiedTipCount: number;
};

export type TipDistributionSummary = {
  routingMode: EmployeeTipPayoutMode;
  totalToDistributeCents: number;
  /** Excluded from totalToDistributeCents pending Stripe reconciliation of refund splits (review M3). */
  heldUnverifiedCents: number;
  unverifiedTipCount: number;
  employeesAwaitingCount: number;
  lastDistributionAt: string | null;
  lastDistributionActorName: string | null;
  sinceLastDistribution: {
    tipCount: number;
    grossCents: number;
    platformFeeCents: number;
    netCents: number;
  } | null;
};

export type TipDistributionBatchListRow = {
  id: string;
  completedAt: string;
  totalAmountCents: number;
  employeeCount: number;
  paymentReference: string | null;
  actorName: string | null;
};

export type TipDistributionBatchDetail = {
  id: string;
  completedAt: string;
  totalAmountCents: number;
  employeeCount: number;
  paymentReference: string | null;
  notes: string | null;
  actorName: string | null;
  items: Array<{
    id: string;
    employeeId: string | null;
    employeeName: string | null;
    amountCents: number;
    paymentReference: string | null;
    allocations: Array<{
      payableId: string;
      amountCents: number;
      transactionId: string;
    }>;
  }>;
};

export type CreateTipDistributionInput = {
  businessId: string;
  actorUserId: string;
  idempotencyKey: string;
  paymentReference?: string | null;
  notes?: string | null;
  items: Array<{
    employeeId: string;
    amountCents: number;
    paymentReference?: string | null;
  }>;
};

export class TipDistributionError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

type PayableAllocationRow = EmployeePayableMoneyRow & {
  id: string;
  employeeId: string | null;
  createdAt: Date;
  allocatedCents: number;
  grossCents: number;
  /** Original CareTip fee (not net of refunds). */
  platformFeeCents: number;
  feeRefundedCents: number;
  refundAllocationStatus: string | null;
  /** Worst-case refund share not yet in refundedCents while the split is unverified (review M3). */
  unverifiedRefundHoldCents: number;
};

function remainingDistributableCents(row: PayableAllocationRow): number {
  const obligation = remainingPayableCents(row);
  const distributable = obligation - row.unverifiedRefundHoldCents - row.allocatedCents;
  return distributable > 0 ? distributable : 0;
}

/** Hold actually withheld from this row's distributable amount (never more than what was left). */
function withheldCents(row: PayableAllocationRow): number {
  const available = Math.max(0, remainingPayableCents(row) - row.allocatedCents);
  return Math.min(available, row.unverifiedRefundHoldCents);
}

/** Display figures, all after refunds (review L4). */
function rowFiguresAfterRefunds(row: PayableAllocationRow): { gross: number; fee: number; net: number } {
  const fee = Math.max(0, row.platformFeeCents - row.feeRefundedCents);
  const net = Math.max(0, row.payableCents - row.refundedCents);
  return { gross: fee + net, fee, net };
}

async function withUnverifiedRefundHolds<T extends { transactionId: string; refundAllocationStatus: string | null; payableCents: number; disputedLostCents: number; refundedCents: number }>(
  db: Parameters<typeof succeededRefundTotalsForTips>[0],
  rows: T[],
): Promise<Array<T & { unverifiedRefundHoldCents: number }>> {
  const unverified = rows.filter((r) => r.refundAllocationStatus === UNVERIFIED_REFUND_ALLOCATION).map((r) => r.transactionId);
  const totals = await succeededRefundTotalsForTips(db, unverified);
  return rows.map((r) => ({
    ...r,
    unverifiedRefundHoldCents: unverifiedRefundHoldCents({ ...r, succeededRefundTotalCents: totals.get(r.transactionId) ?? 0 }),
  }));
}

function overDistributedCents(row: PayableAllocationRow): number {
  const obligation = remainingPayableCents(row);
  const excess = row.allocatedCents - obligation;
  return excess > 0 ? excess : 0;
}

async function loadAllocationTotalsByPayable(
  businessId: string,
  payableIds?: string[],
): Promise<Map<string, number>> {
  const rows = await prisma.employeeTipDistributionAllocation.groupBy({
    by: ["employeeTipPayableId"],
    where: {
      businessId,
      ...(payableIds?.length ? { employeeTipPayableId: { in: payableIds } } : {}),
    },
    _sum: { amountCents: true },
  });
  const map = new Map<string, number>();
  for (const row of rows) {
    map.set(row.employeeTipPayableId, row._sum.amountCents ?? 0);
  }
  return map;
}

async function loadEligiblePayables(
  businessId: string,
  employeeId?: string,
): Promise<PayableAllocationRow[]> {
  const payables = await prisma.employeeTipPayable.findMany({
    where: {
      businessId,
      routingMode: EmployeeTipPayoutMode.business_distribution,
      chargeModel: EmployeeTipChargeModel.destination_business,
      status: EmployeeTipPayableStatus.held_business,
      ...(employeeId ? { employeeId } : {}),
    },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      employeeId: true,
      createdAt: true,
      payableCents: true,
      transferredCents: true,
      reversedCents: true,
      refundedCents: true,
      disputedOpenCents: true,
      disputedLostCents: true,
      grossCents: true,
      platformFeeCents: true,
      feeRefundedCents: true,
      refundAllocationStatus: true,
      transactionId: true,
    },
  });
  const allocationTotals = await loadAllocationTotalsByPayable(
    businessId,
    payables.map((p) => p.id),
  );
  const held = await withUnverifiedRefundHolds(prisma, payables);
  return held.map(({ transactionId: _tx, ...p }) => ({
    ...p,
    allocatedCents: allocationTotals.get(p.id) ?? 0,
  }));
}

function aggregateEmployees(rows: PayableAllocationRow[]): TipDistributionEmployeeRow[] {
  const byEmployee = new Map<string, TipDistributionEmployeeRow>();

  for (const row of rows) {
    const key = row.employeeId ?? "__unassigned__";
    const remaining = remainingDistributableCents(row);
    const over = overDistributedCents(row);
    const existing = byEmployee.get(key) ?? {
      employeeId: row.employeeId,
      employeeName: null,
      grossCents: 0,
      platformFeeCents: 0,
      netEntitlementCents: 0,
      distributedCents: 0,
      remainingCents: 0,
      tipCount: 0,
      overDistributedCents: 0,
      heldUnverifiedCents: 0,
      unverifiedTipCount: 0,
    };
    const fig = rowFiguresAfterRefunds(row);
    existing.grossCents += fig.gross;
    existing.platformFeeCents += fig.fee;
    existing.netEntitlementCents += fig.net;
    existing.distributedCents += row.allocatedCents;
    existing.remainingCents += remaining;
    existing.overDistributedCents += over;
    const withheld = withheldCents(row);
    existing.heldUnverifiedCents += withheld;
    if (row.refundAllocationStatus === UNVERIFIED_REFUND_ALLOCATION) existing.unverifiedTipCount += 1;
    if (remaining > 0 || row.allocatedCents > 0 || withheld > 0) {
      existing.tipCount += 1;
    }
    byEmployee.set(key, existing);
  }

  return [...byEmployee.values()]
    .filter((row) => row.distributedCents > 0 || row.remainingCents > 0 || row.overDistributedCents > 0 || row.heldUnverifiedCents > 0)
    .sort((a, b) => (b.remainingCents - a.remainingCents) || (a.employeeName ?? "").localeCompare(b.employeeName ?? ""));
}

export async function listTipDistributionEmployeesForBusiness(
  businessId: string,
): Promise<{ items: TipDistributionEmployeeRow[] }> {
  const trimmed = businessId.trim();
  const payables = await loadEligiblePayables(trimmed);
  const items = aggregateEmployees(payables);

  const employeeIds = items
    .map((row) => row.employeeId)
    .filter((id): id is string => Boolean(id));
  if (employeeIds.length > 0) {
    const employees = await prisma.employee.findMany({
      where: { id: { in: employeeIds }, businessId: trimmed },
      select: { id: true, name: true },
    });
    const nameById = new Map(employees.map((e) => [e.id, e.name]));
    for (const row of items) {
      if (row.employeeId) row.employeeName = nameById.get(row.employeeId) ?? null;
    }
  }

  return { items };
}

export async function loadTipDistributionSummaryForBusiness(
  businessId: string,
): Promise<TipDistributionSummary> {
  const trimmed = businessId.trim();
  const [business, payables, lastBatch] = await Promise.all([
    prisma.business.findUnique({
      where: { id: trimmed },
      select: { employeeTipPayoutMode: true },
    }),
    loadEligiblePayables(trimmed),
    prisma.employeeTipDistributionBatch.findFirst({
      where: { businessId: trimmed },
      orderBy: { completedAt: "desc" },
      select: {
        completedAt: true,
        actor: { select: { email: true } },
      },
    }),
  ]);

  const routingMode = business?.employeeTipPayoutMode ?? EmployeeTipPayoutMode.business_distribution;
  const employees = aggregateEmployees(payables);
  const totalToDistributeCents = employees.reduce((sum, row) => sum + row.remainingCents, 0);
  const heldUnverifiedCents = employees.reduce((sum, row) => sum + row.heldUnverifiedCents, 0);
  const unverifiedTipCount = employees.reduce((sum, row) => sum + row.unverifiedTipCount, 0);
  const employeesAwaitingCount = employees.filter((row) => row.remainingCents > 0 && row.employeeId).length;

  let sinceLastDistribution: TipDistributionSummary["sinceLastDistribution"] = null;
  if (lastBatch) {
    const boundary = lastBatch.completedAt;
    let tipCount = 0;
    let grossCents = 0;
    let platformFeeCents = 0;
    let netCents = 0;
    for (const row of payables) {
      if (row.createdAt <= boundary) continue;
      const remaining = remainingDistributableCents(row);
      if (remaining <= 0) continue;
      tipCount += 1;
      // One basis, after refunds (review L4): gross = fees + net.
      const fig = rowFiguresAfterRefunds(row);
      grossCents += fig.gross;
      platformFeeCents += fig.fee;
      netCents += fig.net;
    }
    sinceLastDistribution = { tipCount, grossCents, platformFeeCents, netCents };
  }

  return {
    routingMode,
    totalToDistributeCents,
    heldUnverifiedCents,
    unverifiedTipCount,
    employeesAwaitingCount,
    lastDistributionAt: lastBatch?.completedAt.toISOString() ?? null,
    lastDistributionActorName: lastBatch?.actor.email ?? null,
    sinceLastDistribution,
  };
}

export async function listTipDistributionBatchesForBusiness(
  businessId: string,
  params?: { skip?: number; take?: number },
): Promise<{ items: TipDistributionBatchListRow[]; total: number }> {
  const trimmed = businessId.trim();
  const skip = Math.min(5_000, Math.max(0, params?.skip ?? 0));
  const take = Math.min(50, Math.max(1, params?.take ?? 20));

  const [total, rows] = await prisma.$transaction([
    prisma.employeeTipDistributionBatch.count({ where: { businessId: trimmed } }),
    prisma.employeeTipDistributionBatch.findMany({
      where: { businessId: trimmed },
      orderBy: { completedAt: "desc" },
      skip,
      take,
      select: {
        id: true,
        completedAt: true,
        totalAmountCents: true,
        employeeCount: true,
        paymentReference: true,
        actor: { select: { email: true } },
      },
    }),
  ]);

  return {
    total,
    items: rows.map((row) => ({
      id: row.id,
      completedAt: row.completedAt.toISOString(),
      totalAmountCents: row.totalAmountCents,
      employeeCount: row.employeeCount,
      paymentReference: row.paymentReference,
      actorName: row.actor.email,
    })),
  };
}

export async function getTipDistributionBatchForBusiness(
  businessId: string,
  batchId: string,
): Promise<TipDistributionBatchDetail | null> {
  const trimmedBusinessId = businessId.trim();
  const trimmedBatchId = batchId.trim();
  const batch = await prisma.employeeTipDistributionBatch.findFirst({
    where: { id: trimmedBatchId, businessId: trimmedBusinessId },
    select: {
      id: true,
      completedAt: true,
      totalAmountCents: true,
      employeeCount: true,
      paymentReference: true,
      notes: true,
      actor: { select: { email: true } },
      items: {
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          employeeId: true,
          amountCents: true,
          paymentReference: true,
          employee: { select: { name: true } },
          allocations: {
            orderBy: { createdAt: "asc" },
            select: {
              amountCents: true,
              payable: { select: { id: true, transactionId: true } },
            },
          },
        },
      },
    },
  });
  if (!batch) return null;

  return {
    id: batch.id,
    completedAt: batch.completedAt.toISOString(),
    totalAmountCents: batch.totalAmountCents,
    employeeCount: batch.employeeCount,
    paymentReference: batch.paymentReference,
    notes: batch.notes,
    actorName: batch.actor.email,
    items: batch.items.map((item) => ({
      id: item.id,
      employeeId: item.employeeId,
      employeeName: item.employee?.name ?? null,
      amountCents: item.amountCents,
      paymentReference: item.paymentReference,
      allocations: item.allocations.map((allocation) => ({
        payableId: allocation.payable.id,
        amountCents: allocation.amountCents,
        transactionId: allocation.payable.transactionId,
      })),
    })),
  };
}

function normalizeIdempotencyKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 160) {
    throw new TipDistributionError("INVALID_IDEMPOTENCY_KEY", "Invalid idempotency key.");
  }
  return trimmed;
}

function allocateFifo(
  payables: PayableAllocationRow[],
  amountCents: number,
): Array<{ payableId: string; amountCents: number }> {
  let remaining = amountCents;
  const allocations: Array<{ payableId: string; amountCents: number }> = [];
  for (const payable of payables) {
    if (remaining <= 0) break;
    const distributable = remainingDistributableCents(payable);
    if (distributable <= 0) continue;
    const slice = Math.min(distributable, remaining);
    allocations.push({ payableId: payable.id, amountCents: slice });
    payable.allocatedCents += slice;
    remaining -= slice;
  }
  if (remaining > 0) {
    throw new TipDistributionError(
      "DISTRIBUTION_EXCEEDS_REMAINING",
      "Distribution amount exceeds remaining employee entitlement.",
    );
  }
  return allocations;
}

export async function createTipDistributionBatch(
  input: CreateTipDistributionInput,
): Promise<TipDistributionBatchDetail> {
  const businessId = input.businessId.trim();
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  if (!input.items.length) {
    throw new TipDistributionError("EMPTY_DISTRIBUTION", "At least one employee distribution is required.");
  }

  const replayExisting = async (): Promise<TipDistributionBatchDetail | null> => {
    const existing = await prisma.employeeTipDistributionBatch.findUnique({
      where: { businessId_idempotencyKey: { businessId, idempotencyKey } },
      select: { id: true },
    });
    if (!existing) return null;
    const detail = await getTipDistributionBatchForBusiness(businessId, existing.id);
    if (!detail) {
      throw new TipDistributionError("IDEMPOTENCY_REPLAY_FAILED", "Unable to load existing distribution batch.");
    }
    return detail;
  };

  return runSerializedByKey(`tip-distribution:${businessId}`, async () => {
    const replayed = await replayExisting();
    if (replayed) return replayed;

    const normalizedItems = input.items.map((item) => {
      const employeeId = item.employeeId.trim();
      const amountCents = item.amountCents;
      if (!employeeId) {
        throw new TipDistributionError("INVALID_EMPLOYEE", "Invalid employee id.");
      }
      if (!Number.isInteger(amountCents) || amountCents <= 0) {
        throw new TipDistributionError("INVALID_DISTRIBUTION_AMOUNT", "Distribution amount must be a positive integer of cents.");
      }
      return {
        employeeId,
        amountCents,
        paymentReference: item.paymentReference?.trim() || null,
      };
    });

    // Sorted so concurrent batches lock employees' payables in the same order (no deadlock).
    const employeeIds = [...new Set(normalizedItems.map((item) => item.employeeId))].sort();
    const employees = await prisma.employee.findMany({
      where: { businessId, id: { in: employeeIds } },
      select: { id: true },
    });
    if (employees.length !== employeeIds.length) {
      throw new TipDistributionError("EMPLOYEE_NOT_FOUND", "One or more employees were not found for this business.");
    }

    const batchId = await prisma.$transaction(async (tx) => {
      const payablesByEmployee = new Map<string, PayableAllocationRow[]>();
      for (const employeeId of employeeIds) {
        const lockedPayables = await tx.$queryRaw<
          Array<{
            id: string;
            employee_id: string | null;
            created_at: Date;
            payable_cents: number;
            transferred_cents: number;
            reversed_cents: number;
            refunded_cents: number;
            disputed_open_cents: number;
            disputed_lost_cents: number;
            gross_cents: number;
            platform_fee_cents: number;
            fee_refunded_cents: number;
            refund_allocation_status: string | null;
            transaction_id: string;
          }>
        >(Prisma.sql`
          SELECT
            p.id,
            p.employee_id,
            p.created_at,
            p.payable_cents,
            p.transferred_cents,
            p.reversed_cents,
            p.refunded_cents,
            p.disputed_open_cents,
            p.disputed_lost_cents,
            p.gross_cents,
            p.platform_fee_cents,
            p.fee_refunded_cents,
            p.refund_allocation_status,
            p.transaction_id
          FROM employee_tip_payables p
          WHERE p.business_id = ${businessId}
            AND p.employee_id = ${employeeId}
            AND p.routing_mode = 'business_distribution'
            AND p.charge_model = 'destination_business'
            AND p.status = 'held_business'
          ORDER BY p.created_at ASC
          FOR UPDATE
        `);

        const payableIds = lockedPayables.map((row) => row.id);
        const allocationTotals = payableIds.length
          ? await tx.employeeTipDistributionAllocation.groupBy({
              by: ["employeeTipPayableId"],
              where: { employeeTipPayableId: { in: payableIds } },
              _sum: { amountCents: true },
            })
          : [];
        const allocatedByPayable = new Map(
          allocationTotals.map((row) => [row.employeeTipPayableId, row._sum.amountCents ?? 0]),
        );

        // Review M3: the locked rows carry the same unverified-refund hold as the summary, so a batch
        // can never draw on money that may belong to an unverified refund.
        const lockedRefundTotals = await succeededRefundTotalsForTips(
          tx,
          lockedPayables.filter((r) => r.refund_allocation_status === UNVERIFIED_REFUND_ALLOCATION).map((r) => r.transaction_id),
        );
        payablesByEmployee.set(
          employeeId,
          lockedPayables.map((row) => ({
            id: row.id,
            employeeId: row.employee_id,
            createdAt: row.created_at,
            payableCents: row.payable_cents,
            transferredCents: row.transferred_cents,
            reversedCents: row.reversed_cents,
            refundedCents: row.refunded_cents,
            disputedOpenCents: row.disputed_open_cents,
            disputedLostCents: row.disputed_lost_cents,
            grossCents: row.gross_cents,
            platformFeeCents: row.platform_fee_cents,
            feeRefundedCents: row.fee_refunded_cents,
            refundAllocationStatus: row.refund_allocation_status,
            unverifiedRefundHoldCents: unverifiedRefundHoldCents({
              refundAllocationStatus: row.refund_allocation_status,
              payableCents: row.payable_cents,
              disputedLostCents: row.disputed_lost_cents,
              refundedCents: row.refunded_cents,
              succeededRefundTotalCents: lockedRefundTotals.get(row.transaction_id) ?? 0,
            }),
            allocatedCents: allocatedByPayable.get(row.id) ?? 0,
          })),
        );
      }

      const committedWhileLocking = await tx.employeeTipDistributionBatch.findUnique({
        where: { businessId_idempotencyKey: { businessId, idempotencyKey } },
        select: { id: true },
      });
      if (committedWhileLocking) return committedWhileLocking.id;

      const plannedItems: Array<{
        employeeId: string;
        amountCents: number;
        paymentReference: string | null;
        allocations: Array<{ payableId: string; amountCents: number }>;
      }> = [];

      for (const item of normalizedItems) {
        const payables = payablesByEmployee.get(item.employeeId) ?? [];
        const allocations = allocateFifo(payables, item.amountCents);
        plannedItems.push({
          employeeId: item.employeeId,
          amountCents: item.amountCents,
          paymentReference: item.paymentReference,
          allocations,
        });
      }

      const totalAmountCents = plannedItems.reduce((sum, item) => sum + item.amountCents, 0);
      if (totalAmountCents <= 0) {
        throw new TipDistributionError("EMPTY_DISTRIBUTION", "Distribution total must be greater than zero.");
      }

      const completedAt = new Date();
      const batch = await tx.employeeTipDistributionBatch.create({
        data: {
          businessId,
          actorUserId: input.actorUserId,
          completedAt,
          totalAmountCents,
          employeeCount: plannedItems.length,
          idempotencyKey,
          paymentReference: input.paymentReference?.trim() || null,
          notes: input.notes?.trim() || null,
        },
      });

      for (const item of plannedItems) {
        const createdItem = await tx.employeeTipDistributionItem.create({
          data: {
            batchId: batch.id,
            businessId,
            employeeId: item.employeeId,
            amountCents: item.amountCents,
            paymentReference: item.paymentReference,
          },
        });
        for (const allocation of item.allocations) {
          await tx.employeeTipDistributionAllocation.create({
            data: {
              itemId: createdItem.id,
              businessId,
              employeeTipPayableId: allocation.payableId,
              amountCents: allocation.amountCents,
            },
          });
        }
      }

      return batch.id;
    }).catch(async (err: unknown) => {
      if (!isPrismaUniqueViolation(err)) throw err;
      const replayedAfterRace = await replayExisting();
      if (!replayedAfterRace) throw err;
      return replayedAfterRace;
    });
    if (typeof batchId !== "string") return batchId;

    const detail = await getTipDistributionBatchForBusiness(businessId, batchId);
    if (!detail) {
      throw new TipDistributionError("DISTRIBUTION_CREATE_FAILED", "Distribution batch was created but could not be loaded.");
    }
    return detail;
  });
}

export type BusinessDistributionObligationSnapshot = {
  remainingDistributableCents: number;
  payableRowCount: number;
  /** Withheld pending Stripe verification of refund splits (review M3). */
  heldUnverifiedCents: number;
};

/** Authoritative remaining business-distribution obligation minus recorded off-platform distributions. */
export async function businessDistributionRemainingObligationForBusiness(
  businessId: string,
): Promise<BusinessDistributionObligationSnapshot> {
  // Same arithmetic as remainingDistributableCents, summed in Postgres: the dashboard hero calls this
  // on every load, and loading each payable plus its allocations scaled with lifetime tip volume.
  const rows = await prisma.$queryRaw<Array<{ remaining_cents: number; row_count: number; held_cents: number }>>(Prisma.sql`
    WITH base AS (
      SELECT
        GREATEST(
          p.payable_cents - p.transferred_cents - p.reversed_cents - p.refunded_cents
            - p.disputed_open_cents - p.disputed_lost_cents,
          0
        ) - COALESCE(a.allocated_cents, 0) AS available,
        ${UNVERIFIED_REFUND_HOLD_SQL} AS hold
      FROM employee_tip_payables p
      LEFT JOIN (
        SELECT employee_tip_payable_id, SUM(amount_cents) AS allocated_cents
        FROM employee_tip_distribution_allocations
        WHERE business_id = ${businessId.trim()}
        GROUP BY employee_tip_payable_id
      ) a ON a.employee_tip_payable_id = p.id
      WHERE p.business_id = ${businessId.trim()}
        AND p.routing_mode = 'business_distribution'
        AND p.charge_model = 'destination_business'
        AND p.status = 'held_business'
    ),
    remaining AS (
      SELECT available - hold AS cents, LEAST(GREATEST(available, 0), hold) AS withheld FROM base
    )
    SELECT
      COALESCE(SUM(cents) FILTER (WHERE cents > 0), 0)::float AS remaining_cents,
      COUNT(*) FILTER (WHERE cents > 0)::int AS row_count,
      COALESCE(SUM(withheld), 0)::float AS held_cents
    FROM remaining
  `);
  return {
    remainingDistributableCents: Number(rows[0]?.remaining_cents ?? 0),
    payableRowCount: Number(rows[0]?.row_count ?? 0),
    heldUnverifiedCents: Number(rows[0]?.held_cents ?? 0),
  };
}

/**
 * One employee's share of the same obligation: business-managed tips that Stripe settled to the
 * business's Connect account (destination charge, status held_business), after CareTip fees,
 * refunds, reversals and disputes, minus what the business has recorded as distributed to them.
 * Same rows and arithmetic as the business's "to distribute" figure, so both sides always agree.
 * Scoped to payables attributed to this employee; each business is evaluated separately.
 */
export async function remainingDistributableCentsForEmployee(employeeId: string): Promise<number> {
  const id = employeeId.trim();
  if (!id) return 0;
  const businesses = await prisma.employeeTipPayable.findMany({
    where: {
      employeeId: id,
      routingMode: EmployeeTipPayoutMode.business_distribution,
      chargeModel: EmployeeTipChargeModel.destination_business,
      status: EmployeeTipPayableStatus.held_business,
    },
    distinct: ["businessId"],
    select: { businessId: true },
  });
  let total = 0;
  for (const { businessId } of businesses) {
    const rows = await loadEligiblePayables(businessId, id);
    for (const row of rows) total += remainingDistributableCents(row);
  }
  return total;
}

/** Authoritative remaining business-distribution obligation minus recorded off-platform distributions. */
export async function totalRemainingDistributableCentsForBusiness(businessId: string): Promise<number> {
  const snapshot = await businessDistributionRemainingObligationForBusiness(businessId);
  return snapshot.remainingDistributableCents;
}

/** Cross-check against held-business observability without double-counting allocations. */
export async function reconcileDistributionObligationCents(businessId: string): Promise<{
  heldBusinessRemainingCents: number;
  recordedRemainingCents: number;
}> {
  const [observability, recorded] = await Promise.all([
    businessDistributionObservabilityForBusiness(businessId),
    totalRemainingDistributableCentsForBusiness(businessId),
  ]);
  return {
    heldBusinessRemainingCents: observability.heldBusinessCents,
    recordedRemainingCents: recorded,
  };
}
