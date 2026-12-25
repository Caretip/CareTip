import type { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma.js";
import * as goalService from "../services/goal.service.js";
import * as businessService from "../services/business.service.js";
import {
  getEmployeeTipsContext,
  employeeAccountSummaryApiFields,
  loadEmployeeAccountSummary,
  loadEmployeeCurrentMonthTotal,
  loadEmployeeDashboardSummaryBundle,
  loadEmployeePeriodAnalytics,
  loadEmployeeTipsDashboardForTimeframe,
} from "../services/employeeTipsDashboard.service.js";
import { logServerError, clientSafeMessage, CLIENT_FALLBACK } from "../utils/httpErrors.js";
import { logDashboardTiming } from "../utils/dashboardTiming.js";
import { logDashboardTenant } from "../utils/dashboardTenantLog.js";
import { parseBoundedSkip } from "../utils/paginationLimits.js";
import { runSerializedByKey } from "../utils/serializedByKey.js";
import { businessUtcRangeForLocalDates, businessUtcRangeForTimeframe, sanitizeIanaTimezone } from "../utils/businessTime.js";
import {
  parseBusinessTipsFilters,
  resolveBusinessTipsWhere,
  withTipTextSearch,
} from "../services/businessTipsQuery.service.js";
import { businessTipsQueryRequiresAdvancedAnalytics, employeeTipsListQueryRequiresAdvancedAnalytics } from "../config/subscriptionCapabilities.js";
import {
  hasFeature,
  maskEmployeeGoalsInResponse,
  subscriptionBypass,
  featureAccessDeniedPayloadForBusiness,
} from "../services/subscriptionEntitlement.service.js";

function tipsErrorHttpStatus(err: unknown): number {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === "P2024" || err.code === "P2021" || err.code === "P2022") return 503;
    if (["P1001", "P1002", "P1008", "P1017"].includes(err.code)) return 503;
  }
  return 400;
}

/**
 * Employee self-service (own goals, own analytics) is not tied to the employer's plan: employees have
 * no subscription and cannot buy one. Manager-side features (team goal progress, setting a staff
 * member's goal, business analytics, CSV export) keep their business plan checks unchanged.
 */
const EMPLOYEE_OWN_GOALS_ENABLED = true;

export async function getByEmployee(req: Request, res: Response) {
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const employee = await getEmployeeTipsContext(userId);
    if (!employee) {
      return res.status(403).json({ message: "Insufficient permissions" });
    }
    logDashboardTenant("tips.getByEmployee", {
      userId,
      employeeId: employee.id,
      businessId: employee.businessId,
      role: req.user?.role ?? null,
      scope: typeof req.query.scope === "string" ? req.query.scope : "full",
      timeframe: typeof req.query.timeframe === "string" ? req.query.timeframe : null,
    });
    const timeframeRaw = typeof req.query.timeframe === "string" ? req.query.timeframe.trim() : "";
    const timeframe =
      timeframeRaw === "today" || timeframeRaw === "week" || timeframeRaw === "month"
        ? (timeframeRaw as "today" | "week" | "month")
        : null;
    const scopeRaw = typeof req.query.scope === "string" ? req.query.scope.trim() : "";
    const scope =
      scopeRaw === "account" || scopeRaw === "summary" || scopeRaw === "analytics"
        ? scopeRaw
        : "full";

    if (scope === "account") {
      const accountSummary = await logDashboardTiming(
        "employee.tips.account",
        { employeeId: employee.id, scope },
        () => loadEmployeeAccountSummary(employee.id),
      );
      const goalsEnabled = EMPLOYEE_OWN_GOALS_ENABLED;
      return res.json(
        maskEmployeeGoalsInResponse(
          {
            tips: [],
            monthlyGoal: employee.monthlyGoal,
            currentMonthTotal: 0,
            businessTimezone: employee.businessTimezone,
            periodAmountEur: 0,
            periodTipCount: 0,
            chartSeries: [],
            goal: null,
            ...employeeAccountSummaryApiFields(accountSummary),
          },
          goalsEnabled,
        ),
      );
    }

    // The employee's own analytics (all scopes) are not tied to the employer's plan; the data is
    // always scoped to this employee (getEmployeeTipsContext above).

    if (timeframe == null) {
      const goalsEnabled = EMPLOYEE_OWN_GOALS_ENABLED;
      const [accountSummary, currentMonthTotal, goal] = await Promise.all([
        loadEmployeeAccountSummary(employee.id),
        loadEmployeeCurrentMonthTotal(employee.id, employee.businessTimezone),
        goalsEnabled ? goalService.getMyGoalWithProgress(userId).catch(() => null) : Promise.resolve(null),
      ]);
      return res.json(
        maskEmployeeGoalsInResponse(
          {
            tips: [],
            monthlyGoal: employee.monthlyGoal,
            currentMonthTotal,
            businessTimezone: employee.businessTimezone,
            periodAmountEur: 0,
            periodTipCount: 0,
            chartSeries: [],
            goal,
            ...employeeAccountSummaryApiFields(accountSummary),
          },
          goalsEnabled,
        ),
      );
    }

    if (scope === "summary") {
      const { summary, accountSummary } = await logDashboardTiming(
        "employee.tips.summary",
        { employeeId: employee.id, timeframe, scope },
        () =>
          runSerializedByKey(`emp-stats-summary:${employee.id}:${timeframe}`, async () => {
            const [summaryResult, accountResult] = await Promise.all([
              loadEmployeeDashboardSummaryBundle({
                employeeId: employee.id,
                userId,
                businessTimezone: employee.businessTimezone,
                timeframe,
                activeGoal: employee.activeGoal,
              }),
              loadEmployeeAccountSummary(employee.id),
            ]);
            return { summary: summaryResult, accountSummary: accountResult };
          }),
      );
      const goalsEnabled = EMPLOYEE_OWN_GOALS_ENABLED;
      return res.json(
        maskEmployeeGoalsInResponse(
          {
            tips: summary.tips,
            monthlyGoal: employee.monthlyGoal,
            currentMonthTotal: summary.currentMonthTotal,
            businessTimezone: employee.businessTimezone,
            periodAmountEur: summary.periodAmountEur,
            periodTipCount: summary.periodTipCount,
            averageRating: summary.averageRating,
            ratingCount: summary.ratingCount,
            chartSeries: summary.chartSeries,
            goal: summary.goal,
            analyticsBundled: true,
            ...employeeAccountSummaryApiFields(accountSummary),
          },
          goalsEnabled,
        ),
      );
    }

    if (scope === "analytics") {
      const analytics = await logDashboardTiming(
        "employee.tips.analytics",
        { employeeId: employee.id, timeframe, scope },
        () =>
          runSerializedByKey(`emp-stats-summary:${employee.id}:${timeframe}`, () =>
            loadEmployeePeriodAnalytics({
              employeeId: employee.id,
              businessTimezone: employee.businessTimezone,
              timeframe,
            }),
          ),
      );
      return res.json({
        tips: analytics.tips,
        businessTimezone: employee.businessTimezone,
        periodAmountEur: 0,
        periodTipCount: 0,
        chartSeries: analytics.chartSeries,
      });
    }

    // The service serialises on `emp-stats-full:<employee>:<timeframe>` itself. Wrapping it again
    // under the same key here made the inner call wait on the outer one forever (deadlock).
    const dash = await loadEmployeeTipsDashboardForTimeframe({
      employeeId: employee.id,
      businessTimezone: employee.businessTimezone,
      timeframe,
    });
    const goalsEnabled = EMPLOYEE_OWN_GOALS_ENABLED;
    const [accountSummary, currentMonthTotal, goal] = await Promise.all([
      loadEmployeeAccountSummary(employee.id),
      loadEmployeeCurrentMonthTotal(employee.id, employee.businessTimezone),
      goalsEnabled ? goalService.getMyGoalWithProgress(userId).catch(() => null) : Promise.resolve(null),
    ]);

    return res.json(
      maskEmployeeGoalsInResponse(
        {
          monthlyGoal: employee.monthlyGoal,
          currentMonthTotal,
          businessTimezone: employee.businessTimezone,
          goal,
          ...employeeAccountSummaryApiFields(accountSummary),
          tips: dash.tips,
          periodAmountEur: dash.periodAmountEur,
          periodTipCount: dash.periodTipCount,
          chartSeries: dash.chartSeries,
        },
        goalsEnabled,
      ),
    );
  } catch (err) {
    logServerError("tips.getByEmployee", err);
    return res.status(tipsErrorHttpStatus(err)).json({
      message: clientSafeMessage(err, CLIENT_FALLBACK.tips),
    });
  }
}

type TipStatus = "success" | "pending" | "failed";

function parseTakeSkip(req: Request): { take: number; skip: number } {
  const takeRaw = req.query.take;
  const skipRaw = req.query.skip;
  const take = Math.max(1, Math.min(200, Number(takeRaw ?? 50) || 50));
  const skip = parseBoundedSkip(skipRaw);
  return { take, skip };
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function parseStatus(value: unknown): TipStatus | null {
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (s === "success" || s === "pending" || s === "failed") return s;
  return null;
}

function toTipRow(t: {
  id: string;
  amount: unknown;
  status: string;
  createdAt: Date;
  employeeId: string | null;
  locationId: string | null;
  tableId: string | null;
  employee?: { id: string; name: string } | null;
  location?: { id: string; name: string } | null;
  table?: { id: string; name: string } | null;
}) {
  return {
    id: t.id,
    amount: Number(t.amount),
    status: t.status,
    createdAt: t.createdAt.toISOString(),
    employeeId: t.employeeId,
    locationId: t.locationId,
    tableId: t.tableId,
    staffName: t.employee?.name ?? null,
    locationName: t.location?.name ?? null,
    tableName: t.table?.name ?? null,
  };
}

/** Only the columns toTipRow reads (the full transaction row carries Stripe and payout fields). */
const TIP_ROW_SELECT = {
  id: true,
  amount: true,
  status: true,
  createdAt: true,
  employeeId: true,
  locationId: true,
  tableId: true,
} as const;

/**
 * Display names for a page of tips in ONE round trip. With `include`, Prisma loads the employee,
 * location and table relations one after another (three round trips after the page itself).
 * Same rows: each name is looked up by the tip's own foreign key, as the include did.
 */
async function withTipRelationNames<
  T extends { employeeId: string | null; locationId: string | null; tableId: string | null },
>(rows: T[]) {
  const ids = (key: "employeeId" | "locationId" | "tableId") =>
    [...new Set(rows.map((r) => r[key]).filter((v): v is string => Boolean(v)))];
  const [employeeIds, locationIds, tableIds] = [ids("employeeId"), ids("locationId"), ids("tableId")];
  const nameSelect = { id: true, name: true } as const;
  const [employees, locations, tables] = await Promise.all([
    employeeIds.length ? prisma.employee.findMany({ where: { id: { in: employeeIds } }, select: nameSelect }) : [],
    locationIds.length ? prisma.location.findMany({ where: { id: { in: locationIds } }, select: nameSelect }) : [],
    tableIds.length ? prisma.table.findMany({ where: { id: { in: tableIds } }, select: nameSelect }) : [],
  ]);
  const byId = <R extends { id: string }>(list: R[]) => new Map(list.map((r) => [r.id, r]));
  const [employeeMap, locationMap, tableMap] = [byId(employees), byId(locations), byId(tables)];
  return rows.map((r) => ({
    ...r,
    employee: r.employeeId ? employeeMap.get(r.employeeId) ?? null : null,
    location: r.locationId ? locationMap.get(r.locationId) ?? null : null,
    table: r.tableId ? tableMap.get(r.tableId) ?? null : null,
  }));
}

// withTipTextSearch: shared with the CSV export (services/businessTipsQuery.service.ts).

export async function getByBusiness(req: Request, res: Response) {
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) return res.status(401).json({ message: "Authentication required" });
    const b = await businessService.getBusinessByUserId(userId);
    if (!b) return res.status(404).json({ message: "Business not found" });
    logDashboardTenant("tips.getByBusiness", {
      userId,
      businessId: b.id,
      role: req.user?.role ?? null,
    });

    const { take, skip } = parseTakeSkip(req);
    const filters = parseBusinessTipsFilters(req.query as Record<string, unknown>);

    if (
      !subscriptionBypass(req) &&
      businessTipsQueryRequiresAdvancedAnalytics({
        scope: filters.scope || undefined,
        employeeId: filters.employeeId || undefined,
        locationId: filters.locationId || undefined,
        tableId: filters.tableId || undefined,
        range: filters.rangeRaw || undefined,
        from: filters.from,
        to: filters.to,
      }) &&
      !(await hasFeature(b.id, "advancedAnalytics"))
    ) {
      return res.status(403).json(await featureAccessDeniedPayloadForBusiness(b.id, "advancedAnalytics"));
    }

    // Same row set as the CSV export (services/businessTipsQuery.service.ts).
    const { tz, where } = await resolveBusinessTipsWhere(b as { id: string; timezone?: string | null }, filters);
    if (!where) {
      return res.json({ timezone: tz, total: 0, items: [] });
    }

    const [total, rows] = await Promise.all([
      prisma.transaction.count({ where: where as never }),
      prisma.transaction.findMany({
        where: where as never,
        orderBy: { createdAt: "desc" },
        take,
        skip,
        select: TIP_ROW_SELECT,
      }),
    ]);

    return res.json({ timezone: tz, total, items: (await withTipRelationNames(rows)).map(toTipRow) });
  } catch (err) {
    logServerError("tips.getByBusiness", err);
    return res.status(500).json({ message: clientSafeMessage(err, CLIENT_FALLBACK.employee) });
  }
}

export async function listByEmployee(req: Request, res: Response) {
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) return res.status(401).json({ message: "Authentication required" });
    const employee = await getEmployeeTipsContext(userId);
    if (!employee) return res.status(403).json({ message: "Insufficient permissions" });

    const { take, skip } = parseTakeSkip(req);
    const status = parseStatus(req.query.status);
    const rangeRaw = typeof req.query.range === "string" ? req.query.range.trim() : "";
    const range =
      rangeRaw === "today" || rangeRaw === "week" || rangeRaw === "month"
        ? (rangeRaw as "today" | "week" | "month")
        : null;
    const customFrom = typeof req.query.fromDate === "string" ? req.query.fromDate.trim() : undefined;
    const customTo = typeof req.query.toDate === "string" ? req.query.toDate.trim() : undefined;
    const from = parseDate(req.query.from); // legacy
    const to = parseDate(req.query.to); // legacy
    const searchQ = typeof req.query.q === "string" ? req.query.q : undefined;

    if (
      !subscriptionBypass(req) &&
      employeeTipsListQueryRequiresAdvancedAnalytics({
        range: rangeRaw || undefined,
        from,
        to,
      }) &&
      !(await hasFeature(employee.businessId, "advancedAnalytics"))
    ) {
      return res.status(403).json(await featureAccessDeniedPayloadForBusiness(employee.businessId, "advancedAnalytics"));
    }

    const tz = employee.businessTimezone;
    const presetRange = range ? businessUtcRangeForTimeframe(range, tz) : null;
    const customRange = rangeRaw === "custom" ? businessUtcRangeForLocalDates(customFrom, customTo, tz) : null;
    const chosenRange = presetRange ?? customRange;

    const where = withTipTextSearch(
      {
        employeeId: employee.id,
        ...(status ? { status } : {}),
        ...(chosenRange
          ? {
              createdAt: {
                gte: chosenRange.startUtc,
                lte: chosenRange.endUtc,
              },
            }
          : from || to
            ? {
                createdAt: {
                  ...(from ? { gte: from } : {}),
                  ...(to ? { lte: to } : {}),
                },
              }
            : {}),
      },
      searchQ,
    );

    const [total, rows] = await Promise.all([
      prisma.transaction.count({ where: where as never }),
      prisma.transaction.findMany({
        where: where as never,
        orderBy: { createdAt: "desc" },
        take,
        skip,
        select: TIP_ROW_SELECT,
      }),
    ]);

    return res.json({ timezone: tz, total, items: (await withTipRelationNames(rows)).map(toTipRow) });
  } catch (err) {
    logServerError("tips.listByEmployee", err);
    return res.status(500).json({ message: clientSafeMessage(err, CLIENT_FALLBACK.employee) });
  }
}
