/**
 * Platform-admin read model for `payment_discrepancies` (audit P1-2 visibility, P2 reconciliation).
 * Read-only. Every discrepancy stays discoverable regardless of age — there is no lookback window here.
 */
import { PaymentDiscrepancyStatus, Prisma } from "@prisma/client";
import { prisma } from "../../prisma.js";

export type PaymentDiscrepancyListItem = {
  id: string;
  workflow: string;
  kind: string;
  subjectKey: string;
  status: PaymentDiscrepancyStatus;
  businessId: string | null;
  businessName: string | null;
  transactionId: string | null;
  physicalQrOrderId: string | null;
  stripePaymentIntentId: string | null;
  occurrences: number;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  ageHours: number;
  details: unknown;
};

const STATUSES = new Set<string>(Object.values(PaymentDiscrepancyStatus));

function buildWhere(params: {
  status?: string;
  workflow?: string;
  kind?: string;
  q?: string;
  olderThanHours?: number;
}): Prisma.PaymentDiscrepancyWhereInput {
  const where: Prisma.PaymentDiscrepancyWhereInput = {};
  const status = params.status?.trim();
  if (status && status !== "all" && STATUSES.has(status)) where.status = status as PaymentDiscrepancyStatus;
  const workflow = params.workflow?.trim();
  if (workflow && workflow !== "all") where.workflow = workflow.slice(0, 32);
  const kind = params.kind?.trim();
  if (kind && kind !== "all") where.kind = kind.slice(0, 64);
  if (params.olderThanHours && Number.isFinite(params.olderThanHours) && params.olderThanHours > 0) {
    where.firstSeenAt = { lte: new Date(Date.now() - params.olderThanHours * 3_600_000) };
  }
  const q = params.q?.trim().slice(0, 120);
  if (q) {
    where.OR = [
      { subjectKey: { contains: q } },
      { stripePaymentIntentId: { contains: q } },
      { transactionId: { contains: q } },
      { physicalQrOrderId: { contains: q } },
      { businessId: { contains: q } },
    ];
  }
  return where;
}

export async function listPaymentDiscrepancies(params: {
  status?: string;
  workflow?: string;
  kind?: string;
  q?: string;
  olderThanHours?: number;
  take: number;
  skip: number;
}): Promise<{ total: number; items: PaymentDiscrepancyListItem[] }> {
  const where = buildWhere(params);
  const [total, rows] = await Promise.all([
    prisma.paymentDiscrepancy.count({ where }),
    prisma.paymentDiscrepancy.findMany({
      where,
      // Oldest open problems first: they are the ones most at risk of being forgotten.
      orderBy: [{ status: "asc" }, { firstSeenAt: "asc" }, { id: "asc" }],
      take: params.take,
      skip: params.skip,
    }),
  ]);
  const businessIds = [...new Set(rows.map((r) => r.businessId).filter((id): id is string => Boolean(id)))];
  const businesses = businessIds.length
    ? await prisma.business.findMany({ where: { id: { in: businessIds } }, select: { id: true, name: true } })
    : [];
  const names = new Map(businesses.map((b) => [b.id, b.name]));
  const now = Date.now();
  return {
    total,
    items: rows.map((r) => ({
      id: r.id,
      workflow: r.workflow,
      kind: r.kind,
      subjectKey: r.subjectKey,
      status: r.status,
      businessId: r.businessId,
      businessName: r.businessId ? names.get(r.businessId) ?? null : null,
      transactionId: r.transactionId,
      physicalQrOrderId: r.physicalQrOrderId,
      stripePaymentIntentId: r.stripePaymentIntentId,
      occurrences: r.occurrences,
      firstSeenAt: r.firstSeenAt.toISOString(),
      lastSeenAt: r.lastSeenAt.toISOString(),
      resolvedAt: r.resolvedAt?.toISOString() ?? null,
      ageHours: Math.floor((now - r.firstSeenAt.getTime()) / 3_600_000),
      details: r.details,
    })),
  };
}

export async function paymentDiscrepancySummary(): Promise<{
  open: number;
  openOlderThan24h: number;
  openOlderThan7d: number;
  oldestOpenAt: string | null;
  byKind: Array<{ workflow: string; kind: string; open: number }>;
}> {
  const now = Date.now();
  const [open, older24, older7d, oldest, byKind] = await Promise.all([
    prisma.paymentDiscrepancy.count({ where: { status: PaymentDiscrepancyStatus.open } }),
    prisma.paymentDiscrepancy.count({
      where: { status: PaymentDiscrepancyStatus.open, firstSeenAt: { lte: new Date(now - 24 * 3_600_000) } },
    }),
    prisma.paymentDiscrepancy.count({
      where: { status: PaymentDiscrepancyStatus.open, firstSeenAt: { lte: new Date(now - 7 * 24 * 3_600_000) } },
    }),
    prisma.paymentDiscrepancy.findFirst({
      where: { status: PaymentDiscrepancyStatus.open },
      orderBy: { firstSeenAt: "asc" },
      select: { firstSeenAt: true },
    }),
    prisma.paymentDiscrepancy.groupBy({
      by: ["workflow", "kind"],
      where: { status: PaymentDiscrepancyStatus.open },
      _count: { _all: true },
    }),
  ]);
  return {
    open,
    openOlderThan24h: older24,
    openOlderThan7d: older7d,
    oldestOpenAt: oldest?.firstSeenAt.toISOString() ?? null,
    byKind: byKind
      .map((g) => ({ workflow: g.workflow, kind: g.kind, open: g._count._all }))
      .sort((a, b) => b.open - a.open),
  };
}

export async function getPaymentDiscrepancy(id: string): Promise<PaymentDiscrepancyListItem | null> {
  const row = await prisma.paymentDiscrepancy.findUnique({ where: { id } });
  if (!row) return null;
  const business = row.businessId
    ? await prisma.business.findUnique({ where: { id: row.businessId }, select: { name: true } })
    : null;
  return {
    id: row.id,
    workflow: row.workflow,
    kind: row.kind,
    subjectKey: row.subjectKey,
    status: row.status,
    businessId: row.businessId,
    businessName: business?.name ?? null,
    transactionId: row.transactionId,
    physicalQrOrderId: row.physicalQrOrderId,
    stripePaymentIntentId: row.stripePaymentIntentId,
    occurrences: row.occurrences,
    firstSeenAt: row.firstSeenAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    ageHours: Math.floor((Date.now() - row.firstSeenAt.getTime()) / 3_600_000),
    details: row.details,
  };
}
