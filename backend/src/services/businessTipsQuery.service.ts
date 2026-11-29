/**
 * One definition of "the manager's tips matching these filters", shared by the paged Tips Activity
 * list (GET /api/tips/business) and the complete CSV export (GET /api/transactions/export), so the
 * export can never contain a different row set from what the list shows.
 *
 * Tenant scope always comes from the authenticated manager's business. A client-supplied employee,
 * location or table that does not belong to that business yields an empty result, never another
 * tenant's rows.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma.js";
import { businessUtcRangeForLocalDates, businessUtcRangeForTimeframe, sanitizeIanaTimezone } from "../utils/businessTime.js";
import { sanitizeLikeContainsSearch } from "../utils/likeSearch.js";

export type BusinessTipStatusFilter = "success" | "pending" | "failed";
export type BusinessTipsRange = "today" | "week" | "month" | "year";

export type BusinessTipsFilters = {
  scope: string;
  status: BusinessTipStatusFilter | null;
  rangeRaw: string;
  range: BusinessTipsRange | null;
  customFrom?: string;
  customTo?: string;
  /** Legacy absolute bounds (?from=, ?to=). */
  from: Date | null;
  to: Date | null;
  employeeId: string;
  locationId: string;
  tableId: string;
  q?: string;
};

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function parseDate(value: unknown): Date | null {
  const s = str(value);
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function parseStatus(value: unknown): BusinessTipStatusFilter | null {
  const s = str(value);
  return s === "success" || s === "pending" || s === "failed" ? s : null;
}

/**
 * @param opts.allowYear  The export also accepts range=year (its historical contract); the list
 *                        keeps today/week/month only.
 */
export function parseBusinessTipsFilters(
  query: Record<string, unknown>,
  opts?: { allowYear?: boolean },
): BusinessTipsFilters {
  const rangeRaw = str(query.range);
  const range =
    rangeRaw === "today" || rangeRaw === "week" || rangeRaw === "month" || (opts?.allowYear && rangeRaw === "year")
      ? (rangeRaw as BusinessTipsRange)
      : null;
  return {
    scope: str(query.scope),
    status: parseStatus(query.status),
    rangeRaw,
    range,
    customFrom: typeof query.fromDate === "string" ? query.fromDate.trim() : undefined,
    customTo: typeof query.toDate === "string" ? query.toDate.trim() : undefined,
    from: parseDate(query.from),
    to: parseDate(query.to),
    employeeId: str(query.employeeId),
    locationId: str(query.locationId),
    tableId: str(query.tableId),
    q: typeof query.q === "string" ? query.q : undefined,
  };
}

export function withTipTextSearch(
  base: Record<string, unknown>,
  qRaw: string | undefined,
): Record<string, unknown> {
  const q = sanitizeLikeContainsSearch(qRaw);
  if (!q) return base;
  return {
    AND: [
      base,
      {
        OR: [
          { id: { contains: q, mode: "insensitive" } },
          { employee: { name: { contains: q, mode: "insensitive" } } },
          { location: { name: { contains: q, mode: "insensitive" } } },
          { table: { name: { contains: q, mode: "insensitive" } } },
        ],
      },
    ],
  };
}

/**
 * Returns the Prisma filter for the manager's tips, or `where: null` when a filter names an
 * employee/location/table outside this business (the caller returns an empty result).
 */
export async function resolveBusinessTipsWhere(
  business: { id: string; timezone?: string | null },
  f: BusinessTipsFilters,
): Promise<{ tz: string; where: Prisma.TransactionWhereInput | null }> {
  const tz = sanitizeIanaTimezone(business.timezone ?? undefined);

  if (f.employeeId) {
    const owned = await prisma.employee.findFirst({ where: { id: f.employeeId, businessId: business.id }, select: { id: true } });
    if (!owned) return { tz, where: null };
  }
  if (f.locationId) {
    const owned = await prisma.location.findFirst({ where: { id: f.locationId, businessId: business.id }, select: { id: true } });
    if (!owned) return { tz, where: null };
  }
  if (f.tableId) {
    const owned = await prisma.table.findFirst({ where: { id: f.tableId, location: { businessId: business.id } }, select: { id: true } });
    if (!owned) return { tz, where: null };
  }

  const presetRange = f.range ? businessUtcRangeForTimeframe(f.range, tz) : null;
  const customRange = f.rangeRaw === "custom" ? businessUtcRangeForLocalDates(f.customFrom, f.customTo, tz) : null;
  const chosenRange = presetRange ?? customRange;

  const where = withTipTextSearch(
    {
      businessId: business.id,
      ...(f.status ? { status: f.status } : {}),
      ...(f.employeeId ? { employeeId: f.employeeId } : {}),
      ...(f.locationId ? { locationId: f.locationId } : {}),
      ...(f.tableId ? { tableId: f.tableId } : {}),
      ...(chosenRange
        ? { createdAt: { gte: chosenRange.startUtc, lte: chosenRange.endUtc } }
        : f.from || f.to
          ? { createdAt: { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lte: f.to } : {}) } }
          : {}),
    },
    f.q,
  );
  return { tz, where: where as Prisma.TransactionWhereInput };
}
