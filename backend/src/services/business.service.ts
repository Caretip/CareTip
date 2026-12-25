import {
  createEmployeeInviteForManager,
  validateEmployeeInviteCode,
  listInviteHistoryForBusiness,
} from "./employeeInvite.service.js";
import { Prisma, TipStatus, type EmployeeActivationStatus } from "@prisma/client";
import { DateTime } from "luxon";
import { StatsFetchError, logStatsPhase } from "../utils/statsErrors.js";
import { randomBytes } from "node:crypto";
import { generateSlug, ensureUniqueSlug } from "../utils/slug.js";
import { prisma } from "../prisma.js";
import { PUBLIC_BUSINESS_WHERE } from "../lib/publicBusinessAvailability.js";
import { toEmployeePayoutConnectionState } from "../lib/employeePayoutConnectState.js";
import { isSubscriptionBasicDefaultEnabled } from "../config/featureFlags.js";
import { provisionInternalBasicSubscription } from "./subscription.service.js";
import { emitBusinessDataChanged, emitPlatformDataUpdated } from "../socket/socketEmitters.js";
import {
  toManagerBusinessProfileDto,
  toPublicBusinessProfileDto,
  type ManagerBusinessProfileDto,
  type PublicBusinessProfileDto,
} from "./businessProfile.dto.js";
import { listEmployeeGoalsForBusiness } from "./goal.service.js";
import { PUBLIC_APP_RESERVED_SLUGS } from "../utils/publicReservedSlugs.js";
import { absolutizePublicMediaPath } from "../utils/publicMediaUrl.js";
import { resolveSubscriptionEntitlements } from "./subscriptionEntitlement.service.js";
import {
  businessDayKey,
  businessUtcRangeForTimeframe,
  sanitizeIanaTimezone,
} from "../utils/businessTime.js";
import {
  getCachedOrLoad,
  getCachedIfFresh,
  invalidateCacheKey,
  invalidateCacheKeyPrefix,
  primeCachedValue,
} from "../utils/shortLivedCache.js";
import { runSerializedByKey } from "../utils/serializedByKey.js";
import { comparableTipGrowthPercent } from "../lib/analyticsGrowth.js";
import { logDashboardPhase } from "../utils/dashboardTiming.js";
import { inferManagerOnboardingStep } from "./onboardingProgress.service.js";
import { queryEmployeeRatingAggregates } from "./feedback.service.js";
import {
  normalizeOptionalContactPhone,
  normalizeRequiredContactPhone,
  normalizeOptionalWebsiteUrl,
  ProfileFieldValidationError,
} from "../lib/contactFieldValidation.js";
import {
  buildBusinessDailyTipDistribution,
  buildYearChartFromMonthTotals,
  buildAllTimeChartFromYearTotals,
  queryBusinessDashboardMetaAndSummaryMetrics,
  queryBusinessDashboardSqlBundle,
  queryBusinessDashboardSummaryMetrics,
  queryBusinessTipsByEmployee,
  queryPriorPeriodTipTotals,
  type BusinessDashboardSqlBundle,
} from "../utils/tipChartBuckets.js";

const BUSINESS_STATS_CACHE_TTL_MS = 30_000;
/** Business row + roster pulse (split queries, cached). */
const BUSINESS_META_ROSTER_CACHE_TTL_MS = 10 * 60_000;
/** Per-timeframe tips CTE bundle — keep warm for timeframe switching. */
const BUSINESS_SQL_BUNDLE_CACHE_TTL_MS = 90_000;
/** KPI-only summary metrics (no chart/employee aggregates). */
const BUSINESS_SUMMARY_METRICS_CACHE_TTL_MS = 90_000;
/** Manager lookup caching for stats endpoints. */
const BUSINESS_MANAGER_ID_CACHE_TTL_MS = 60_000;
/** Employees + goals — timeframe independent. */
const BUSINESS_ANALYTICS_EXTRAS_CACHE_TTL_MS = 120_000;

/** Avoid collision with SPA routes at `/{slug}` and legacy `/business/{slug}` paths. */
const RESERVED_BUSINESS_SLUGS = new Set([
  ...PUBLIC_APP_RESERVED_SLUGS,
  "qr-management",
  "qr-code-management",
]);

function normalizeBusinessSlugBase(name: string): string {
  let base = generateSlug(name);
  if (RESERVED_BUSINESS_SLUGS.has(base)) {
    base = `${base}-venue`;
  }
  return base;
}

/** Unique slug for a new business name (registration, seeds). */
export async function generateUniqueBusinessSlugForName(name: string): Promise<string> {
  const base = normalizeBusinessSlugBase(name);
  return ensureUniqueSlug(base, async (s) => {
    const hit = await prisma.business.findFirst({ where: { slug: s } });
    return !!hit;
  });
}

/** Backfill missing slugs for legacy rows (run before NOT NULL migrate if needed). */
export async function ensureBusinessHasSlug(businessId: string): Promise<void> {
  const b = await prisma.business.findUnique({ where: { id: businessId } });
  if (!b) return;
  if (b.slug && b.slug.length > 0) return;
  const base = normalizeBusinessSlugBase(b.name);
  const slug = await ensureUniqueSlug(base, async (s) => {
    const hit = await prisma.business.findFirst({ where: { slug: s } });
    return !!hit;
  });
  await prisma.business.update({ where: { id: businessId }, data: { slug } });
}

export async function getBusinessByUserId(userId: string) {
  const existing = await prisma.business.findUnique({ where: { userId } });
  if (existing) return existing;

  // Auto-heal: legacy or inconsistent rows where a MANAGER exists without a Business record.
  // This keeps the app usable and prevents "Business not found" / "Only business owners..." errors.
  const u = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, role: true, isActive: true, isPlatformAdmin: true },
  });
  if (!u || !u.isActive || u.isPlatformAdmin || u.role !== "MANAGER") {
    return null;
  }

  const baseName = (u.email.split("@")[0] || "My").trim();
  const name = `${baseName} venue`;
  const slug = await generateUniqueBusinessSlugForName(name);
  return prisma.$transaction(async (tx) => {
    const business = await tx.business.create({
      data: {
        userId: u.id,
        name,
        slug,
        businessType: null,
        location: null,
      },
    });

    if (isSubscriptionBasicDefaultEnabled()) {
      await provisionInternalBasicSubscription(business.id, {
        source: "auto_heal",
        tx,
      });
    }

    return business;
  });
}

export type BusinessHardDeleteBlocker =
  | "tips"
  | "refunds"
  | "connect_payouts"
  | "physical_qr_orders"
  | "active_stripe_subscription"
  | "stripe_disputes"
  /** Employee or business payout records / payout idempotency ledgers (audit P3-6). */
  | "payout_history";

/** Preflight refused an empty-venue wipe because protected Restrict history exists. */
export class BusinessHardDeleteBlockedError extends Error {
  readonly blocker: BusinessHardDeleteBlocker;
  constructor(blocker: BusinessHardDeleteBlocker, message: string) {
    super(message);
    this.name = "BusinessHardDeleteBlockedError";
    this.blocker = blocker;
  }
}

/** Application deleted the owner User while Business.user_id still referenced them. */
export class BusinessHardDeleteOrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BusinessHardDeleteOrderError";
  }
}

const HARD_DELETE_BLOCKED_MESSAGE: Record<BusinessHardDeleteBlocker, string> = {
  tips: "Cannot hard-delete business with tips; use soft-close/deactivation instead.",
  refunds: "Cannot hard-delete business with tip refunds; use soft-close/deactivation instead.",
  connect_payouts: "Cannot hard-delete business with Connect payouts; use soft-close/deactivation instead.",
  physical_qr_orders:
    "Cannot hard-delete business with physical QR orders; use soft-close/deactivation instead.",
  active_stripe_subscription:
    "Cannot hard-delete business while an active Stripe platform subscription exists. Cancel billing first or use soft-close instead.",
  stripe_disputes:
    "Cannot hard-delete business with Stripe disputes on record; use soft-close/deactivation instead.",
  payout_history:
    "Cannot hard-delete business with payout records (employee payouts or payout requests); use soft-close/deactivation instead.",
};

function prismaFkConstraintName(err: unknown): string {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return "";
  const meta = (err.meta ?? {}) as Record<string, unknown>;
  return String(meta.constraint ?? meta.field_name ?? meta.fieldName ?? err.message ?? "");
}

function isPrismaForeignKeyError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && (err.code === "P2003" || err.code === "P2014");
}

function mentionsBusinessesUserIdFkey(err: unknown): boolean {
  const blob = `${prismaFkConstraintName(err)} ${err instanceof Error ? err.message : ""}`;
  return /businesses_user_id_fkey/i.test(blob);
}

/**
 * Hard-delete a venue with empty protected history only (Slice D / D.1 / T-F02).
 * Order: preflight Restrict children → delete Business (Cascade children) → staff Users → owner User.
 * Never delete the owner User while Business.user_id still references them (Restrict).
 * Do not CASCADE tips, refunds, Connect payouts, or physical QR orders.
 */
export async function deleteBusinessCascadeUsers(
  businessId: string,
  opts?: { actorUserId?: string | null },
): Promise<void> {
  const {
    assessBusinessBillingDeleteGuard,
    recordBusinessDeletionAudit,
  } = await import("./billingLifecycleIntegrity.service.js");

  const billingGuard = await assessBusinessBillingDeleteGuard(businessId);
  if (billingGuard.blocked) {
    await recordBusinessDeletionAudit({
      actorUserId: opts?.actorUserId ?? null,
      businessId,
      deletionType: "hard",
      outcome: "blocked",
      reason: billingGuard.reason ?? "active_stripe_subscription",
      snapshot: billingGuard.snapshot,
    });
    throw new BusinessHardDeleteBlockedError(
      "active_stripe_subscription",
      billingGuard.reason ?? HARD_DELETE_BLOCKED_MESSAGE.active_stripe_subscription,
    );
  }

  try {
    await prisma.$transaction(async (tx) => {
      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: {
          id: true,
          userId: true,
          user: { select: { id: true, role: true, isPlatformAdmin: true } },
        },
      });
      if (!business) {
        throw new Error("Business not found");
      }
      if (business.user.isPlatformAdmin) {
        throw new Error("Cannot delete a business owned by a platform administrator account");
      }
      if (business.user.role !== "MANAGER") {
        throw new Error("Business owner user has unexpected role; delete aborted");
      }

      const [tipCount, refundCount, payoutCount, physicalQrOrderCount, disputeCount] = await Promise.all([
      tx.transaction.count({ where: { businessId } }),
      tx.tipRefund.count({ where: { businessId } }),
      tx.stripeConnectPayout.count({ where: { businessId } }),
        tx.physicalQrOrder.count({ where: { businessId } }),
        tx.stripeDispute.count({ where: { businessId } }),
      ]);
      if (tipCount > 0) {
        throw new BusinessHardDeleteBlockedError("tips", HARD_DELETE_BLOCKED_MESSAGE.tips);
      }
      if (refundCount > 0) {
        throw new BusinessHardDeleteBlockedError("refunds", HARD_DELETE_BLOCKED_MESSAGE.refunds);
      }
      if (payoutCount > 0) {
        throw new BusinessHardDeleteBlockedError(
          "connect_payouts",
          HARD_DELETE_BLOCKED_MESSAGE.connect_payouts,
        );
      }
      if (physicalQrOrderCount > 0) {
        throw new BusinessHardDeleteBlockedError(
          "physical_qr_orders",
          HARD_DELETE_BLOCKED_MESSAGE.physical_qr_orders,
        );
      }
      if (disputeCount > 0) {
        throw new BusinessHardDeleteBlockedError("stripe_disputes", HARD_DELETE_BLOCKED_MESSAGE.stripe_disputes);
      }
      // Payout evidence: employee payouts and payout idempotency ledgers would otherwise be removed
      // (or hit a Restrict FK) through the employee cascade.
      const payoutHistory = (await Promise.all([
        tx.employeeStripePayout.count({ where: { businessId } }),
        tx.employeeInstantPayoutRequest.count({ where: { employee: { businessId } } }),
        tx.employeeStripeScheduledPayoutRequest.count({ where: { employeeStripeAccount: { employee: { businessId } } } }),
        tx.stripeConnectInstantPayoutRequest.count({ where: { businessId } }),
        tx.stripeConnectScheduledPayoutRequest.count({ where: { businessId } }),
      ])).reduce((a, b) => a + b, 0);
      if (payoutHistory > 0) {
        throw new BusinessHardDeleteBlockedError("payout_history", HARD_DELETE_BLOCKED_MESSAGE.payout_history);
      }

      const employees = await tx.employee.findMany({
        where: { businessId },
        select: {
          userId: true,
          user: { select: { role: true, isPlatformAdmin: true } },
        },
      });

      const ownerUserId = business.userId;
      const staffUserIds: string[] = [];
      for (const row of employees) {
        if (!row.userId || row.userId === ownerUserId) {
          continue;
        }
        if (row.user?.isPlatformAdmin) {
          throw new Error("Cannot delete business: a staff account is marked as platform administrator");
        }
        if (row.user && row.user.role !== "EMPLOYEE") {
          throw new Error("Business has a staff user with unexpected role; delete aborted");
        }
        staffUserIds.push(row.userId);
      }

      // 1) Business first — Restrict owner FK forbids deleting User while this row exists.
      // CASCADE children (employees, locations, invites, …) follow. Restrict ledger stays blocked by preflight.
      try {
        await tx.business.delete({ where: { id: businessId } });
      } catch (err) {
        if (isPrismaForeignKeyError(err)) {
          throw new Error(
            `Cannot hard-delete business: unexpected foreign-key constraint (${prismaFkConstraintName(err) || "unknown"}). Use soft-close/deactivation instead.`,
          );
        }
        throw err;
      }

      // 2) Staff Users that belonged only to this venue.
      if (staffUserIds.length > 0) {
        await tx.user.deleteMany({ where: { id: { in: staffUserIds } } });
      }

      // 3) Owner User only after Business is gone (businesses_user_id_fkey Restrict).
      try {
        await tx.user.delete({ where: { id: ownerUserId } });
      } catch (err) {
        if (isPrismaForeignKeyError(err) && mentionsBusinessesUserIdFkey(err)) {
          const { logServerError } = await import("../utils/httpErrors.js");
          logServerError("business.deleteBusinessCascadeUsers.ownerUser", err, {
            businessId,
            ownerUserId,
            constraint: "businesses_user_id_fkey",
            note: "Owner User is being deleted while Business still exists — deletion-order bug. Delete Business first.",
          });
          throw new BusinessHardDeleteOrderError(
            "Deletion-order error: owner User cannot be deleted while Business still references it (businesses_user_id_fkey). Delete the Business first.",
          );
        }
        throw err;
      }
    });

    await recordBusinessDeletionAudit({
      actorUserId: opts?.actorUserId ?? null,
      businessId,
      deletionType: "hard",
      outcome: "succeeded",
      snapshot: billingGuard.snapshot,
    });

    emitBusinessDataChanged(businessId, "business_deleted");
    emitPlatformDataUpdated("business_deleted");
  } catch (err) {
    if (err instanceof BusinessHardDeleteBlockedError) {
      await recordBusinessDeletionAudit({
        actorUserId: opts?.actorUserId ?? null,
        businessId,
        deletionType: "hard",
        outcome: "blocked",
        reason: err.blocker,
        snapshot: billingGuard.snapshot,
      });
    } else {
      await recordBusinessDeletionAudit({
        actorUserId: opts?.actorUserId ?? null,
        businessId,
        deletionType: "hard",
        outcome: "failed",
        snapshot: billingGuard.snapshot,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
    throw err;
  }
}

/** Narrow lookup for dashboard — avoids SELECT * on `businesses` (P2022 when DB lags schema). */
export async function getBusinessIdForManagerUser(userId: string): Promise<{ id: string } | null> {
  return prisma.business.findUnique({
    where: { userId },
    select: { id: true },
  });
}

export async function generateInviteCode(userId: string): Promise<{
  inviteCode: string;
  expiresAt: string;
  inviteId?: string;
}> {
  return createEmployeeInviteForManager(userId);
}

export async function validateInviteCode(
  code: string,
  opts?: { clientKey?: string; ipKey?: string },
): Promise<{
  ok: boolean;
  businessName?: string;
  businessId?: string;
  businessSlug?: string;
  businessLocation?: string | null;
  acceptingMembers?: boolean;
}> {
  return validateEmployeeInviteCode(code, opts);
}

export async function getInviteRedemptionHistory(userId: string, take = 20) {
  const business = await prisma.business.findUnique({
    where: { userId },
    select: { id: true },
  });
  if (!business) throw new Error("Business not found");
  return listInviteHistoryForBusiness(business.id, take);
}

export type BusinessDashboardTimeframe = "week" | "month" | "year" | "all";

function buildDailyTipDistribution(
  tipRows: { amount: unknown; createdAt: Date }[],
  tf: BusinessDashboardTimeframe,
  rangeStartUtc: Date,
  businessTimezone: string,
): { day: string; amount: number }[] {
  const byDay = new Map<string, number>();
  for (const t of tipRows) {
    const key = businessDayKey(t.createdAt, businessTimezone);
    byDay.set(key, (byDay.get(key) ?? 0) + Number(t.amount));
  }

  const tz = sanitizeIanaTimezone(businessTimezone);

  if (tf === "week") {
    const out: { day: string; amount: number }[] = [];
    let cur = DateTime.fromJSDate(rangeStartUtc, { zone: "utc" }).setZone(tz).startOf("day");
    for (let i = 0; i < 7; i++) {
      const key = cur.toFormat("yyyy-LL-dd");
      out.push({ day: cur.toFormat("ccc"), amount: byDay.get(key) ?? 0 });
      cur = cur.plus({ days: 1 });
    }
    return out;
  }

  if (tf === "month") {
    const out: { day: string; amount: number }[] = [];
    const monthStart = DateTime.fromJSDate(rangeStartUtc, { zone: "utc" }).setZone(tz).startOf("month");
    const daysInMonth = monthStart.daysInMonth ?? 31;
    for (let dom = 0; dom < daysInMonth; dom++) {
      const cur = monthStart.plus({ days: dom });
      const key = cur.toFormat("yyyy-LL-dd");
      out.push({ day: String(dom + 1), amount: byDay.get(key) ?? 0 });
    }
    return out;
  }

  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const monthTotals = new Array(12).fill(0);
  for (const t of tipRows) {
    const key = businessDayKey(t.createdAt, businessTimezone);
    const monthIdx = Number(key.slice(5, 7)) - 1;
    if (monthIdx >= 0 && monthIdx < 12) {
      monthTotals[monthIdx] += Number(t.amount);
    }
  }
  return monthNames.map((day, i) => ({ day, amount: monthTotals[i] }));
}

const MONTH_CHART_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Monthly buckets for year/all charts — Prisma-only (avoids PG enum casting issues in raw SQL). */
async function monthlyTipTotalsForRange(
  businessId: string,
  startUtc: Date,
  endUtc: Date,
  businessTimezone: string,
): Promise<number[]> {
  const tz = sanitizeIanaTimezone(businessTimezone);
  const monthTotals = new Array(12).fill(0);
  const tips = await prisma.transaction.findMany({
    where: {
      businessId,
      status: TipStatus.success,
      createdAt: { gte: startUtc, lte: endUtc },
    },
    select: { amount: true, createdAt: true },
  });
  for (const t of tips) {
    const key = businessDayKey(t.createdAt, tz);
    const monthIdx = Number(key.slice(5, 7)) - 1;
    if (monthIdx >= 0 && monthIdx < 12) {
      monthTotals[monthIdx] += Number(t.amount);
    }
  }
  return monthTotals;
}

export type BusinessStatsScope = "summary" | "roster" | "analytics" | "full" | "aboveFold";

/** Full invalidation (roster, employees, goals, all timeframes). */
export function invalidateBusinessStatsCache(businessId: string): void {
  invalidateBusinessStatsTipCaches(businessId);
  invalidateCacheKey(`business-stats-roster:${businessId}`);
  invalidateCacheKey(`biz-dash-context:${businessId}`);
  invalidateCacheKey(`biz-dash-meta-roster:${businessId}`);
  invalidateCacheKey(`biz-dash-tz:${businessId}`);
  invalidateCacheKeyPrefix(`biz-dash-meta-summary:${businessId}:`);
  invalidateCacheKeyPrefix(`biz-dash-extras:${businessId}`);
  invalidateCacheKeyPrefix(`biz-dash-employees:${businessId}:`);
}

/** Tips / charts / period metrics only — keeps roster + employee list warm (5+ min). */
export function invalidateBusinessStatsTipCaches(businessId: string): void {
  invalidateCacheKeyPrefix(`biz-dash-sql:${businessId}:`);
  invalidateCacheKeyPrefix(`biz-dash-summary:${businessId}:`);
  invalidateCacheKey(`biz-dash-goals:${businessId}`);
  invalidateCacheKeyPrefix(`biz-employee-goals:${businessId}:`);
  invalidateCacheKeyPrefix(`business-stats:${businessId}:`);
  invalidateCacheKeyPrefix(`business-stats-summary:${businessId}:`);
  invalidateCacheKeyPrefix(`business-stats-analytics:${businessId}:`);
  invalidateCacheKeyPrefix(`business-stats-aboveFold:${businessId}:`);
}

/** Team page per-employee totals (all time) after a refund or dispute. */
export function invalidateBusinessStatsRosterCache(businessId: string): void {
  invalidateCacheKey(`business-stats-roster:${businessId}`);
  invalidateCacheKey(`business-stats:${businessId}:all`);
}

function runBusinessDashboardDb<T>(businessId: string, fn: () => Promise<T>): Promise<T> {
  return runSerializedByKey(`biz-dash-db:${businessId}`, fn);
}

export function getBusinessStats(
  businessId: string,
  timeframe: BusinessDashboardTimeframe = "month",
  scope: BusinessStatsScope = "full",
): Promise<Awaited<ReturnType<typeof getBusinessStatsImpl>>> {
  if (scope === "summary") {
    const cacheKey = `business-stats-summary:${businessId}:${timeframe}`;
    return runSerializedByKey(`biz-stats-summary:${businessId}:${timeframe}`, () =>
      getCachedOrLoad(cacheKey, BUSINESS_STATS_CACHE_TTL_MS, () =>
        getBusinessStatsSummaryImpl(businessId, timeframe),
      ),
    ) as Promise<Awaited<ReturnType<typeof getBusinessStatsImpl>>>;
  }
  if (scope === "aboveFold") {
    const cacheKey = `business-stats-aboveFold:${businessId}:${timeframe}`;
    return runSerializedByKey(`biz-stats-aboveFold:${businessId}:${timeframe}`, () =>
      getCachedOrLoad(cacheKey, BUSINESS_STATS_CACHE_TTL_MS, () =>
        getBusinessStatsAboveFoldImpl(businessId, timeframe),
      ),
    ) as Promise<Awaited<ReturnType<typeof getBusinessStatsImpl>>>;
  }
  if (scope === "analytics") {
    const cacheKey = `business-stats-analytics:${businessId}:${timeframe}`;
    return runSerializedByKey(`biz-stats-analytics:${businessId}:${timeframe}`, () =>
      getCachedOrLoad(cacheKey, BUSINESS_STATS_CACHE_TTL_MS, () =>
        getBusinessStatsAnalyticsImpl(businessId, timeframe),
      ),
    ) as Promise<Awaited<ReturnType<typeof getBusinessStatsImpl>>>;
  }
  if (scope === "roster") {
    const cacheKey = `business-stats-roster:${businessId}`;
    return runSerializedByKey(`biz-stats-roster:${businessId}`, () =>
      getCachedOrLoad(cacheKey, BUSINESS_STATS_CACHE_TTL_MS, () =>
        getBusinessStatsRosterImpl(businessId),
      ),
    ) as Promise<Awaited<ReturnType<typeof getBusinessStatsImpl>>>;
  }
  const cacheKey = `business-stats:${businessId}:${timeframe}`;
  return runSerializedByKey(`biz-stats-full:${businessId}:${timeframe}`, () =>
    getCachedOrLoad(cacheKey, BUSINESS_STATS_CACHE_TTL_MS, () =>
      getBusinessStatsImpl(businessId, timeframe),
    ),
  );
}

type BusinessRosterPulse = {
  roster_total: number;
  tipping_ready: number;
  missing_qr: number;
};

type BusinessDashboardContext = {
  business: {
    id: string;
    name: string;
    slug: string | null;
    onboardingVerificationStatus: string;
    kycVerificationStatus: string;
    timezone: string | null;
  };
  tz: string;
  roster: BusinessRosterPulse;
};

type BusinessSqlBundleSlice = {
  bundle: BusinessDashboardSqlBundle;
  rangeStart: Date;
  rangeEnd: Date;
  timeframe: BusinessDashboardTimeframe;
  ctx: { businessId: string; timeframe: BusinessDashboardTimeframe };
};

type BusinessSqlBundleCache = BusinessDashboardContext & BusinessSqlBundleSlice;

type BusinessRosterCountsRow = {
  roster_total: number;
  tipping_ready: number;
  missing_qr: number;
};

/** Business row + roster pulse — one cache entry per venue (shared across timeframes). */
async function loadBusinessDashboardContextImpl(businessId: string): Promise<BusinessDashboardContext> {
  if (!businessId?.trim()) {
    throw new StatsFetchError("Business not found", { businessId, reason: "missing_business_id" });
  }

  // Parallel: transaction pooler uses connection_limit=5 (independent meta queries).
  const [business, countsRows] = await Promise.all([
    logDashboardPhase("business.myStats.summary", "metaBusinessRow", () =>
      prisma.business.findUnique({
        where: { id: businessId },
        select: {
          id: true,
          name: true,
          slug: true,
          onboardingVerificationStatus: true,
          kycVerificationStatus: true,
          timezone: true,
        },
      }),
    ),
    logDashboardPhase("business.myStats.summary", "metaRosterSql", () =>
      prisma.$queryRaw<BusinessRosterCountsRow[]>(Prisma.sql`
    SELECT
      (SELECT COUNT(*)::int FROM employees e WHERE e.business_id = ${businessId} AND e.is_deleted = false) AS roster_total,
      (SELECT COUNT(*)::int
       FROM employees e
       INNER JOIN "User" u ON u.id = e.user_id
       WHERE e.business_id = ${businessId}
         AND e.is_deleted = false
         AND e.is_active = true
         AND e.activation_status = 'active'
         AND u.email_verified = true
      ) AS tipping_ready,
      (SELECT COUNT(*)::int
       FROM employees e
       WHERE e.business_id = ${businessId}
         AND e.is_deleted = false
         AND (e.slug IS NULL OR TRIM(e.slug) = '')
      ) AS missing_qr
  `),
    ),
  ]);

  if (!business) {
    throw new StatsFetchError("Business not found", { businessId, reason: "business_row_missing" });
  }

  const [counts] = countsRows;
  const roster = counts ?? { roster_total: 0, tipping_ready: 0, missing_qr: 0 };

  return {
    business: {
      id: business.id,
      name: business.name,
      slug: business.slug,
      onboardingVerificationStatus: business.onboardingVerificationStatus,
      kycVerificationStatus: business.kycVerificationStatus,
      timezone: business.timezone,
    },
    tz: sanitizeIanaTimezone(business.timezone),
    roster: {
      roster_total: Number(roster.roster_total ?? 0),
      tipping_ready: Number(roster.tipping_ready ?? 0),
      missing_qr: Number(roster.missing_qr ?? 0),
    },
  };
}

function loadBusinessDashboardContextCached(businessId: string): Promise<BusinessDashboardContext> {
  return getCachedOrLoad(`biz-dash-context:${businessId}`, BUSINESS_META_ROSTER_CACHE_TTL_MS, () =>
    runBusinessDashboardDb(businessId, () => loadBusinessDashboardContextImpl(businessId)),
  );
}

/** @deprecated Use loadBusinessDashboardContextCached — same cache key as context loader. */
function loadBusinessDashboardMetaAndRoster(businessId: string): Promise<BusinessDashboardContext> {
  return loadBusinessDashboardContextCached(businessId);
}

async function loadBusinessSqlBundleSlice(
  businessId: string,
  timeframe: BusinessDashboardTimeframe,
  meta: BusinessDashboardContext,
): Promise<BusinessSqlBundleSlice> {
  const { tz } = meta;
  const ctx = { businessId, timeframe };
  const now = new Date();
  const range = businessUtcRangeForTimeframe(timeframe === "all" ? "all" : timeframe, tz);
  const rangeStart = range?.startUtc ?? new Date(0);
  const rangeEnd = range?.endUtc ?? now;
  const scanStart = timeframe === "all" ? new Date(0) : rangeStart;
  const scanEnd = rangeEnd;
  const todayRange = businessUtcRangeForTimeframe("today", tz) ?? {
    startUtc: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())),
    endUtc: now,
  };
  const sixtyAgo = new Date(Date.now() - 60 * 60 * 1000);

  const bundle = await logDashboardPhase("business.myStats.summary", "sqlBundle", () =>
    queryBusinessDashboardSqlBundle({
      businessId,
      timeframe,
      rangeStart,
      rangeEnd,
      scanStart,
      scanEnd,
      sixtyAgo,
      todayStart: todayRange.startUtc,
      todayEnd: todayRange.endUtc,
      timezone: tz,
    }),
  );

  return { bundle, rangeStart, rangeEnd, timeframe, ctx };
}

/** Per-timeframe tips CTE bundle (meta loaded once, shared across scopes). */
function loadBusinessSqlBundleSliceCached(
  businessId: string,
  timeframe: BusinessDashboardTimeframe,
): Promise<BusinessSqlBundleSlice> {
  return getCachedOrLoad(
    `biz-dash-sql:${businessId}:${timeframe}`,
    BUSINESS_SQL_BUNDLE_CACHE_TTL_MS,
    async () => {
      const meta = await loadBusinessDashboardContextCached(businessId);
      return runBusinessDashboardDb(businessId, () =>
        loadBusinessSqlBundleSlice(businessId, timeframe, meta),
      );
    },
  );
}

type BusinessSummaryMetricsSlice = {
  summary: BusinessDashboardSqlBundle["summary"];
  timeframe: BusinessDashboardTimeframe;
  ctx: { businessId: string; timeframe: BusinessDashboardTimeframe };
};

/**
 * KPI-only path: period + pulse totals without tipsByEmployee / chart buckets.
 * Used by scope=summary so first KPI is not blocked on analytics SQL.
 */
async function loadBusinessSummaryMetricsSlice(
  businessId: string,
  timeframe: BusinessDashboardTimeframe,
  meta: BusinessDashboardContext,
): Promise<BusinessSummaryMetricsSlice> {
  const { tz } = meta;
  const ctx = { businessId, timeframe };
  const now = new Date();
  const range = businessUtcRangeForTimeframe(timeframe === "all" ? "all" : timeframe, tz);
  const rangeStart = range?.startUtc ?? new Date(0);
  const rangeEnd = range?.endUtc ?? now;
  const scanStart = timeframe === "all" ? new Date(0) : rangeStart;
  const scanEnd = rangeEnd;
  const todayRange = businessUtcRangeForTimeframe("today", tz) ?? {
    startUtc: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())),
    endUtc: now,
  };
  const sixtyAgo = new Date(Date.now() - 60 * 60 * 1000);

  const summary = await logDashboardPhase("business.myStats.summary", "summarySqlOnly", () =>
    queryBusinessDashboardSummaryMetrics({
      businessId,
      timeframe,
      rangeStart,
      rangeEnd,
      scanStart,
      scanEnd,
      sixtyAgo,
      todayStart: todayRange.startUtc,
      todayEnd: todayRange.endUtc,
    }),
  );

  return { summary, timeframe, ctx };
}

function loadBusinessSummaryMetricsSliceCached(
  businessId: string,
  timeframe: BusinessDashboardTimeframe,
): Promise<BusinessSummaryMetricsSlice> {
  return getCachedOrLoad(
    `biz-dash-summary:${businessId}:${timeframe}`,
    BUSINESS_SUMMARY_METRICS_CACHE_TTL_MS,
    async () => {
      const meta = await loadBusinessDashboardContextCached(businessId);
      return runBusinessDashboardDb(businessId, () =>
        loadBusinessSummaryMetricsSlice(businessId, timeframe, meta),
      );
    },
  );
}

async function loadBusinessSqlBundleCached(
  businessId: string,
  timeframe: BusinessDashboardTimeframe,
): Promise<BusinessSqlBundleCache> {
  const meta = await loadBusinessDashboardContextCached(businessId);
  const slice = await loadBusinessSqlBundleSliceCached(businessId, timeframe);
  return { ...meta, ...slice };
}

function assertBusinessChartKpiSsot(opts: {
  businessId: string;
  timeframe: BusinessDashboardTimeframe;
  tz: string;
  rangeStart: Date;
  dailyTipDistribution: { day: string; amount: number }[];
  periodAmount: number;
  todayAmount?: number;
  todayCount?: number;
}): void {
  if (
    process.env.NODE_ENV === "production" &&
    process.env.DASHBOARD_TIMING !== "1" &&
    process.env.SSOT_CHART_ASSERT !== "1"
  ) {
    return;
  }
  const chartSum = opts.dailyTipDistribution.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  const kpi = Number(opts.periodAmount) || 0;
  const delta = Math.abs(chartSum - kpi);
  console.info("[SSOT] business.chart↔kpi", {
    businessId: opts.businessId,
    timeframe: opts.timeframe,
    tz: opts.tz,
    periodStartIso: opts.rangeStart.toISOString(),
    chartBuckets: opts.dailyTipDistribution.length,
    chartSum,
    periodAmount: kpi,
    delta,
    todayAmount: opts.todayAmount,
    todayCount: opts.todayCount,
  });
  if (opts.dailyTipDistribution.length > 0 && delta > 0.05) {
    console.warn(
      `[SSOT] chart sum ≠ period KPI (${opts.timeframe}): chartSum=${chartSum} periodAmount=${kpi} Δ=${delta}`,
    );
  }
}

function buildChartFromSqlBundle(
  timeframe: BusinessDashboardTimeframe,
  rangeStart: Date,
  tz: string,
  bundle: BusinessDashboardSqlBundle,
): { day: string; amount: number }[] {
  if (timeframe === "year" && bundle.monthTotals) return buildYearChartFromMonthTotals(bundle.monthTotals);
  if (timeframe === "all") {
    return buildAllTimeChartFromYearTotals(bundle.yearTotals ?? []);
  }
  if (timeframe === "week" || timeframe === "month") {
    return buildBusinessDailyTipDistribution(timeframe, bundle.dailyByYmd, rangeStart, tz);
  }
  return [];
}

/** Soft-deleted staff must not appear in Team Management or dashboard roster analytics. */
const STAFF_ROSTER_EMPLOYEE_WHERE = { isDeleted: false } as const;

async function loadBusinessAnalyticsEmployees(
  businessId: string,
  opts?: { includeAssignments?: boolean },
) {
  const legacyEmployeeSelect = {
    id: true,
    slug: true,
    name: true,
    jobTitle: true,
    avatar: true,
    phone: true,
    isActive: true,
    activationStatus: true,
    monthlyGoal: true,
    stripeAccount: {
      select: {
        stripeConnectStatus: true,
        stripeAccountId: true,
        stripePayoutsEnabled: true,
      },
    },
    user: {
      select: {
        email: true,
        emailVerified: true,
        passwordHash: true,
        oauthAccounts: { select: { id: true }, take: 1 },
      },
    },
  } as const;

  const includeAssignments = opts?.includeAssignments === true;

  const extendedEmployeeSelect = {
    ...legacyEmployeeSelect,
    locationId: true,
    ...(includeAssignments
      ? { tableAssignments: { select: { table: { select: { id: true } } } } }
      : {}),
  } as const;

  const minimalEmployeeSelect = {
    id: true,
    slug: true,
    name: true,
    jobTitle: true,
    avatar: true,
    phone: true,
    isActive: true,
    activationStatus: true,
    monthlyGoal: true,
    stripeAccount: {
      select: {
        stripeConnectStatus: true,
        stripeAccountId: true,
        stripePayoutsEnabled: true,
      },
    },
    user: {
      select: {
        email: true,
        emailVerified: true,
        passwordHash: true,
        oauthAccounts: { select: { id: true }, take: 1 },
      },
    },
  } as const;

  try {
      return await prisma.employee.findMany({
      where: { businessId, ...STAFF_ROSTER_EMPLOYEE_WHERE },
      orderBy: [{ isActive: "desc" }, { name: "asc" }],
      select: extendedEmployeeSelect,
    });
  } catch (extendedErr) {
    try {
      const rows = await prisma.employee.findMany({
        where: { businessId, ...STAFF_ROSTER_EMPLOYEE_WHERE },
        orderBy: [{ isActive: "desc" }, { name: "asc" }],
        select: legacyEmployeeSelect,
      });
      console.warn(
        "[getBusinessStats] Extended employee select failed (DB may need migration); using legacy columns.",
        extendedErr instanceof Error ? extendedErr.message : extendedErr,
      );
      return rows;
    } catch (legacyErr) {
      console.warn(
        "[getBusinessStats] Legacy employee select failed; using minimal columns.",
        legacyErr instanceof Error ? legacyErr.message : legacyErr,
      );
      return prisma.employee.findMany({
        where: { businessId, ...STAFF_ROSTER_EMPLOYEE_WHERE },
        orderBy: [{ isActive: "desc" }, { name: "asc" }],
        select: minimalEmployeeSelect,
      });
    }
  }
}

type BusinessAnalyticsExtras = {
  employees: Awaited<ReturnType<typeof loadBusinessAnalyticsEmployees>>;
  employeeGoals: Awaited<ReturnType<typeof listEmployeeGoalsForBusiness>>;
};

function loadBusinessAnalyticsEmployeesCached(
  businessId: string,
  includeAssignments: boolean,
): Promise<BusinessAnalyticsExtras["employees"]> {
  const cacheKey = includeAssignments
    ? `biz-dash-employees:${businessId}:withAssignments`
    : `biz-dash-employees:${businessId}:noAssignments`;
  return getCachedOrLoad(cacheKey, BUSINESS_ANALYTICS_EXTRAS_CACHE_TTL_MS, () =>
    runSerializedByKey(
      `biz-dash-employees:${businessId}:${includeAssignments ? "withAssignments" : "noAssignments"}`,
      () =>
        logDashboardPhase("business.myStats.analytics", "employeesSql", () =>
          loadBusinessAnalyticsEmployees(businessId, { includeAssignments }),
        ),
    ),
  );
}

function loadBusinessAnalyticsGoalsCached(
  businessId: string,
): Promise<BusinessAnalyticsExtras["employeeGoals"]> {
  return getCachedOrLoad(`biz-dash-goals:${businessId}`, BUSINESS_ANALYTICS_EXTRAS_CACHE_TTL_MS, () =>
    runSerializedByKey(`biz-dash-goals:${businessId}`, () =>
      logDashboardPhase("business.myStats.analytics", "goalsSql", () =>
        listEmployeeGoalsForBusiness(businessId, { maxGoals: 25 }).catch((goalsErr) => {
          console.warn(
            "[getBusinessStats] employee goals omitted",
            goalsErr instanceof Error ? goalsErr.message : goalsErr,
          );
          return [] as Awaited<ReturnType<typeof listEmployeeGoalsForBusiness>>;
        }),
      ),
    ),
  );
}

async function loadBusinessAnalyticsExtras(
  businessId: string,
  opts?: { includeAssignments?: boolean },
): Promise<BusinessAnalyticsExtras> {
  const includeAssignments = opts?.includeAssignments === true;
  // Parallel: pooler connection_limit=5 supports concurrent independent reads.
  const [employees, employeeGoals] = await Promise.all([
    loadBusinessAnalyticsEmployeesCached(businessId, includeAssignments),
    loadBusinessAnalyticsGoalsCached(businessId),
  ]);
  return { employees, employeeGoals };
}

function mapEmployeesToStats(
  employees: Awaited<ReturnType<typeof loadBusinessAnalyticsEmployees>>,
  tipsByEmployee: Map<string, { total: number; count: number }>,
  ratingsByEmployee: Map<string, { average: number; count: number }>,
) {
  return employees.map((emp) => {
    const agg = tipsByEmployee.get(emp.id) ?? { total: 0, count: 0 };
    const ratingAgg = ratingsByEmployee.get(emp.id);
    const account = emp.user ?? {
      email: "",
      emailVerified: false,
      passwordHash: null as string | null,
      oauthAccounts: [] as { id: string }[],
    };
    const passwordIsSet =
      (account.passwordHash != null && account.passwordHash.length > 0) ||
      (("oauthAccounts" in account &&
        Array.isArray(account.oauthAccounts) &&
        account.oauthAccounts.length > 0) ||
        false);
    return {
      id: emp.id,
      slug: emp.slug ?? null,
      name: emp.name ?? "Staff",
      jobTitle: emp.jobTitle ?? "",
      avatar: absolutizePublicMediaPath(emp.avatar),
      phone: emp.phone ?? null,
      isActive: emp.isActive ?? false,
      activationStatus: emp.activationStatus ?? "active",
      email: account.email,
      emailVerified: account.emailVerified === true,
      passwordIsSet,
      monthlyGoal: emp.monthlyGoal != null ? Number(emp.monthlyGoal) : null,
      locationId: "locationId" in emp ? (emp.locationId ?? null) : null,
      assignedTableIds:
        "tableAssignments" in emp && Array.isArray(emp.tableAssignments)
          ? emp.tableAssignments.map((ta: { table: { id: string } }) => ta.table.id)
          : [],
      payoutConnectState: toEmployeePayoutConnectionState(
        "stripeAccount" in emp && emp.stripeAccount
          ? emp.stripeAccount.stripeConnectStatus
          : null,
        Boolean(
          "stripeAccount" in emp &&
            emp.stripeAccount &&
            typeof emp.stripeAccount.stripeAccountId === "string" &&
            emp.stripeAccount.stripeAccountId.trim(),
        ),
        "stripeAccount" in emp && emp.stripeAccount
          ? emp.stripeAccount.stripePayoutsEnabled === true
          : undefined,
      ),
      tipsTotal: agg.total,
      tipCount: agg.count,
      rating: ratingAgg && ratingAgg.count > 0 ? ratingAgg.average : null,
    };
  });
}

function composeBusinessStatsSummaryPayload(
  business: BusinessDashboardContext["business"],
  roster: BusinessDashboardContext["roster"],
  timeframe: BusinessDashboardTimeframe,
  summaryMetrics: BusinessDashboardSqlBundle["summary"],
) {
  return {
    id: business.id,
    name: business.name,
    slug: business.slug,
    onboardingVerificationStatus: business.onboardingVerificationStatus,
    kycVerificationStatus: business.kycVerificationStatus,
    timeframe,
    totalTips: summaryMetrics.periodAmount,
    tipCount: summaryMetrics.periodCount,
    employeeCount: roster.tipping_ready,
    operationalPulse: {
      tipsLast60m: { amount: summaryMetrics.last60Amount, count: summaryMetrics.last60Count },
      tipsToday: { amount: summaryMetrics.todayAmount, count: summaryMetrics.todayCount },
      tippingReadyEmployees: roster.tipping_ready,
      rosterTotal: roster.roster_total,
      employeesMissingQr: roster.missing_qr,
      goalsTracked: 0,
      goalsOnTrackOrBetter: 0,
    },
  };
}

/**
 * Cold KPI path: one SQL round trip for business + roster + period/pulse totals.
 * Primes context + summary metric caches for subsequent scopes/timeframes.
 */
async function loadBusinessStatsSummaryColdCombined(
  businessId: string,
  timeframe: BusinessDashboardTimeframe,
) {
  const now = new Date();
  const sixtyAgo = new Date(Date.now() - 60 * 60 * 1000);

  const row = await logDashboardPhase("business.myStats.summary", "metaSummarySql", () =>
    queryBusinessDashboardMetaAndSummaryMetrics({
      businessId,
      timeframe,
      sixtyAgo,
      todayEnd: now,
    }),
  );

  const tz = sanitizeIanaTimezone(row.timezone);
  const summaryMetrics: BusinessDashboardSqlBundle["summary"] = {
    periodAmount: Number(row.period_amount ?? 0),
    periodCount: Number(row.period_count ?? 0),
    last60Amount: Number(row.last60_amount ?? 0),
    last60Count: Number(row.last60_count ?? 0),
    todayAmount: Number(row.today_amount ?? 0),
    todayCount: Number(row.today_count ?? 0),
  };

  const ctx: BusinessDashboardContext = {
    business: {
      id: row.id,
      name: row.name,
      slug: row.slug,
      onboardingVerificationStatus: row.onboarding_verification_status,
      kycVerificationStatus: row.kyc_verification_status,
      timezone: row.timezone,
    },
    tz,
    roster: {
      roster_total: Number(row.roster_total ?? 0),
      tipping_ready: Number(row.tipping_ready ?? 0),
      missing_qr: Number(row.missing_qr ?? 0),
    },
  };

  primeCachedValue(`biz-dash-context:${businessId}`, BUSINESS_META_ROSTER_CACHE_TTL_MS, ctx);
  primeCachedValue(
    `biz-dash-summary:${businessId}:${timeframe}`,
    BUSINESS_SUMMARY_METRICS_CACHE_TTL_MS,
    {
      summary: summaryMetrics,
      timeframe,
      ctx: { businessId, timeframe },
    } satisfies BusinessSummaryMetricsSlice,
  );

  return composeBusinessStatsSummaryPayload(ctx.business, ctx.roster, timeframe, summaryMetrics);
}

async function getBusinessStatsSummaryImpl(
  businessId: string,
  timeframe: BusinessDashboardTimeframe = "month",
) {
  const warmCtx = getCachedIfFresh<BusinessDashboardContext>(`biz-dash-context:${businessId}`);
  if (!warmCtx) {
    // Cold: one round trip for KPI cards (business + roster + tip totals).
    const payload = await runBusinessDashboardDb(businessId, () =>
      loadBusinessStatsSummaryColdCombined(businessId, timeframe),
    );
    logStatsPhase("summary_ok", {
      businessId,
      timeframe,
      totalTips: payload.totalTips,
      tipCount: payload.tipCount,
      employeeCount: payload.employeeCount,
      path: "metaSummaryCombined",
    });
    return payload;
  }

  const { summary: summaryMetrics, ctx } = await loadBusinessSummaryMetricsSliceCached(
    businessId,
    timeframe,
  );
  logStatsPhase("summary_start", ctx);
  const payload = composeBusinessStatsSummaryPayload(
    warmCtx.business,
    warmCtx.roster,
    timeframe,
    summaryMetrics,
  );
  logStatsPhase("summary_ok", {
    ...ctx,
    totalTips: payload.totalTips,
    tipCount: payload.tipCount,
    employeeCount: payload.employeeCount,
    path: "summarySqlOnly",
  });
  return payload;
}

/**
 * Above-fold analytics — summary KPIs + prior/growth + per-employee period tips + roster.
 * Skips chart buckets, rankings, shifts, goals, and ratings (deferred via scope=analytics).
 */
async function getBusinessStatsAboveFoldImpl(
  businessId: string,
  timeframe: BusinessDashboardTimeframe = "month",
) {
  const aboveFoldT0 = performance.now();
  const { business, roster, tz } = await loadBusinessDashboardContextCached(businessId);
  const { summary: summaryMetrics } = await loadBusinessSummaryMetricsSliceCached(
    businessId,
    timeframe,
  );

  const now = new Date();
  const range = businessUtcRangeForTimeframe(timeframe === "all" ? "all" : timeframe, tz);
  const periodStart = range?.startUtc ?? new Date(0);
  const periodEnd = range?.endUtc ?? now;

  const [tipsByEmployee, prior, employees] = await Promise.all([
    logDashboardPhase("business.myStats.aboveFold", "tipsByEmployee", () =>
      queryBusinessTipsByEmployee({
        businessId,
        startUtc: periodStart,
        endUtc: periodEnd,
      }),
    ),
    timeframe === "all"
      ? Promise.resolve({ totalTips: 0, tipCount: 0 })
      : logDashboardPhase("business.myStats.aboveFold", "priorPeriod", () =>
          queryPriorPeriodTipTotals({
            businessId,
            rangeStart: periodStart,
            rangeEnd: periodEnd,
          }),
        ),
    logDashboardPhase("business.myStats.aboveFold", "employees", () =>
      loadBusinessAnalyticsEmployeesCached(businessId, false),
    ),
  ]);

  const employeeStats = mapEmployeesToStats(employees, tipsByEmployee, new Map());
  const growthPercent = comparableTipGrowthPercent(summaryMetrics.periodAmount, prior.totalTips);

  const payload = {
    ...composeBusinessStatsSummaryPayload(business, roster, timeframe, summaryMetrics),
    employees: employeeStats,
    priorPeriod: prior,
    growthPercent,
  };
  if (process.env.NODE_ENV !== "production" || process.env.DASHBOARD_TIMING === "1") {
    console.info(
      `[dashboard.timing] business.myStats.${timeframe}.aboveFold ${Math.round(performance.now() - aboveFoldT0)}ms`,
      { businessId },
    );
  }
  logStatsPhase("aboveFold_ok", {
    businessId,
    timeframe,
    totalTips: payload.totalTips,
    tipCount: payload.tipCount,
    employeeCount: payload.employeeCount,
    path: "aboveFoldNarrow",
  });
  return payload;
}

async function getBusinessStatsAnalyticsImpl(
  businessId: string,
  timeframe: BusinessDashboardTimeframe = "month",
) {
  const { business, tz } = await loadBusinessDashboardContextCached(businessId);
  const { bundle, rangeStart, ctx } = await loadBusinessSqlBundleSliceCached(businessId, timeframe);
  logStatsPhase("analytics_start", ctx);

  const deferredT0 = performance.now();

  // Table assignments are only needed for staff management views (timeframe=all).
  const { employees, employeeGoals } = await runSerializedByKey(
    `biz-dash-analytics-extras:${businessId}:${timeframe === "all" ? "all" : "charts"}`,
    () => loadBusinessAnalyticsExtras(businessId, { includeAssignments: timeframe === "all" }),
  );
  const goalsMs = Math.round(performance.now() - deferredT0);
  const dailyTipDistribution = buildChartFromSqlBundle(timeframe, rangeStart, tz, bundle);
  console.info("[SSOT:13.7] business.dailyTipDistribution", {
    businessId,
    timeframe,
    tz,
    rangeStartIso: rangeStart.toISOString(),
    todayAmount: bundle.summary.todayAmount,
    todayCount: bundle.summary.todayCount,
    periodAmount: bundle.summary.periodAmount,
    distribution: dailyTipDistribution,
  });
  assertBusinessChartKpiSsot({
    businessId,
    timeframe,
    tz,
    rangeStart,
    dailyTipDistribution,
    periodAmount: bundle.summary.periodAmount,
    todayAmount: bundle.summary.todayAmount,
    todayCount: bundle.summary.todayCount,
  });
  const ratingsT0 = performance.now();
  const ratingsByEmployee = await logDashboardPhase(
    "business.myStats.analytics",
    "ratingsSql",
    () => queryEmployeeRatingAggregates(businessId),
  );
  const ratingsMs = Math.round(performance.now() - ratingsT0);
  const employeeStats = mapEmployeesToStats(employees, bundle.tipsByEmployee, ratingsByEmployee);

  const goalsTracked = employeeGoals.length;
  const goalsOnTrackOrBetter = employeeGoals.filter(
    (g) => g.status === "on_track" || g.status === "achieved",
  ).length;

  const periodTotalTips = bundle.summary.periodAmount;
  const prior = bundle.priorPeriod;
  const growthPercent = comparableTipGrowthPercent(periodTotalTips, prior.totalTips);

  const deferredAnalyticsMs = Math.round(performance.now() - deferredT0);
  if (process.env.NODE_ENV !== "production" || process.env.DASHBOARD_TIMING === "1") {
    console.info(
      `[dashboard.timing] business.myStats.${timeframe}.deferredAnalytics ${deferredAnalyticsMs}ms`,
      {
        businessId,
        goalsMs,
        ratingsMs,
        chartPoints: dailyTipDistribution.length,
      },
    );
  }

  logStatsPhase("analytics_ok", {
    ...ctx,
    employeeCount: employees.length,
    chartPoints: dailyTipDistribution.length,
  });

  return {
    id: business.id,
    timeframe,
    dailyTipDistribution,
    employees: employeeStats,
    employeeGoals,
    operationalPulse: { goalsTracked, goalsOnTrackOrBetter },
    locationRankings: bundle.locationRankings,
    tableRankings: bundle.tableRankings,
    priorPeriod: prior,
    growthPercent,
    peakHour: bundle.shiftAggregate.peakHour,
    bestShift: bundle.shiftAggregate.bestShift,
    avgTipsPerShift: bundle.shiftAggregate.avgTipsPerShift,
    completedShifts: bundle.shiftAggregate.completedShifts,
  };
}

async function getBusinessStatsRosterImpl(businessId: string) {
  const { business } = await loadBusinessDashboardContextCached(businessId);
  const { bundle } = await loadBusinessSqlBundleSliceCached(businessId, "all");
  const employees = await loadBusinessAnalyticsEmployeesCached(businessId, true);
  const ratingsByEmployee = await queryEmployeeRatingAggregates(businessId);
  const employeeStats = mapEmployeesToStats(employees, bundle.tipsByEmployee, ratingsByEmployee);

  return {
    id: business.id,
    name: business.name,
    slug: business.slug,
    onboardingVerificationStatus: business.onboardingVerificationStatus,
    kycVerificationStatus: business.kycVerificationStatus,
    timeframe: "all" as const,
    employees: employeeStats,
  };
}

async function getBusinessStatsImpl(
  businessId: string,
  timeframe: BusinessDashboardTimeframe = "month",
) {
  const ctx = { businessId, timeframe };
  logStatsPhase("start", ctx);
  try {
    // Single sql-bundle load for full scope (avoids summary→analytics double tips scans).
    const { business, roster, tz, bundle, rangeStart } = await loadBusinessSqlBundleCached(
      businessId,
      timeframe,
    );
    const summaryMetrics = bundle.summary;
    const totalTips = summaryMetrics.periodAmount;
    const tipCount = summaryMetrics.periodCount;

    const { employees, employeeGoals } = await runSerializedByKey(
      `biz-dash-analytics-extras:${businessId}:${timeframe === "all" ? "all" : "charts"}`,
      () => loadBusinessAnalyticsExtras(businessId, { includeAssignments: timeframe === "all" }),
    );
    const dailyTipDistribution = buildChartFromSqlBundle(timeframe, rangeStart, tz, bundle);
    assertBusinessChartKpiSsot({
      businessId,
      timeframe,
      tz,
      rangeStart,
      dailyTipDistribution,
      periodAmount: summaryMetrics.periodAmount,
      todayAmount: summaryMetrics.todayAmount,
      todayCount: summaryMetrics.todayCount,
    });
    const ratingsByEmployee = await queryEmployeeRatingAggregates(businessId);
    const employeeStats = mapEmployeesToStats(employees, bundle.tipsByEmployee, ratingsByEmployee);

    const goalsTracked = employeeGoals.length;
    const goalsOnTrackOrBetter = employeeGoals.filter(
      (g) => g.status === "on_track" || g.status === "achieved",
    ).length;

    const prior = bundle.priorPeriod;
    const growthPercent = comparableTipGrowthPercent(totalTips, prior.totalTips);

    const payload = {
      id: business.id,
      name: business.name,
      slug: business.slug,
      onboardingVerificationStatus: business.onboardingVerificationStatus,
      kycVerificationStatus: business.kycVerificationStatus,
      timeframe,
      totalTips,
      tipCount,
      employeeCount: roster.tipping_ready,
      dailyTipDistribution,
      employees: employeeStats,
      employeeGoals,
      locationRankings: bundle.locationRankings,
      tableRankings: bundle.tableRankings,
      priorPeriod: prior,
      growthPercent,
      peakHour: bundle.shiftAggregate.peakHour,
      bestShift: bundle.shiftAggregate.bestShift,
      avgTipsPerShift: bundle.shiftAggregate.avgTipsPerShift,
      completedShifts: bundle.shiftAggregate.completedShifts,
      operationalPulse: {
        tipsLast60m: { amount: summaryMetrics.last60Amount, count: summaryMetrics.last60Count },
        tipsToday: { amount: summaryMetrics.todayAmount, count: summaryMetrics.todayCount },
        tippingReadyEmployees: roster.tipping_ready,
        rosterTotal: roster.roster_total,
        employeesMissingQr: roster.missing_qr,
        goalsTracked,
        goalsOnTrackOrBetter,
      },
    };
    logStatsPhase("ok", {
      ...ctx,
      totalTips: payload.totalTips,
      tipCount: payload.tipCount,
      employeeCount: payload.employeeCount,
      chartPoints: payload.dailyTipDistribution?.length ?? 0,
    });
    return payload;
  } catch (err) {
    logStatsPhase("failed", ctx, err);
    if (err instanceof StatsFetchError) throw err;
    if (err instanceof Error && err.message === "Business not found") {
      throw new StatsFetchError(err.message, ctx, { cause: err });
    }
    throw new StatsFetchError("Unable to load stats", ctx, { cause: err });
  }
}

/** All tips for a business (export); caller must ensure businessId is authorized. */
export async function getTipsForExport(
  businessId: string,
  options?: {
    range?: "week" | "month" | "year";
    timezone?: string;
  },
) {
  const where: Prisma.TransactionWhereInput = { businessId };
  if (options?.range) {
    const tz = sanitizeIanaTimezone(options.timezone);
    const bounds = businessUtcRangeForTimeframe(options.range, tz);
    if (bounds) {
      where.createdAt = { gte: bounds.startUtc, lte: bounds.endUtc };
    }
  }
  // Complete by design: a capped financial export would silently drop rows.
  return prisma.transaction.findMany({
    where,
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      amount: true,
      status: true,
      createdAt: true,
      employeeId: true,
      stripePaymentIntentId: true,
      employee: { select: { id: true, name: true, jobTitle: true } },
    },
  });
}

/** Manager JWT: own venue only (full profile). */
export async function getManagerBusinessProfile(userId: string) {
  const b = await getBusinessByUserId(userId);
  if (!b) return null;
  const profile = await getManagerBusinessProfileById(b.id);
  if (!profile) return null;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { hasCompletedOnboarding: true, onboardingCompletedAt: true },
  });
  const onboardingCompleted =
    user?.hasCompletedOnboarding === true && user.onboardingCompletedAt != null;
  const onboardingStep = onboardingCompleted
    ? 3
    : inferManagerOnboardingStep({
        name: profile.name,
        businessType: profile.type,
        registeredAddress: profile.registeredAddress,
        contactPhone: profile.contactPhone,
      });

  return {
    ...profile,
    onboardingCompleted,
    onboardingStep,
  };
}

const BUSINESS_PROFILE_SELECT = {
  id: true,
  name: true,
  slug: true,
  businessType: true,
  location: true,
  registeredAddress: true,
  timezone: true,
  onboardingVerificationStatus: true,
  kycVerificationStatus: true,
  subscriptionTier: true,
  contactPhone: true,
  legalContactName: true,
  contactEmail: true,
  website: true,
  logoPath: true,
  bannerImagePath: true,
  brandPrimaryColor: true,
  brandSecondaryColor: true,
  welcomeMessage: true,
  thankYouMessage: true,
  brandDisplayName: true,
  brandTagline: true,
  qrTemplate: true,
  qrBorderStyle: true,
  qrShape: true,
  qrAccentColor: true,
  qrBackgroundColor: true,
} as const;

async function countActivePublicEmployees(businessId: string): Promise<number> {
  return prisma.employee.count({
    where: {
      businessId,
      isActive: true,
      activationStatus: "active",
      user: { is: { emailVerified: true } },
    },
  });
}

/** Public tipping / QR — no KYC tier, contact, or staff counts. */
export async function getPublicBusinessById(id: string): Promise<PublicBusinessProfileDto | null> {
  // SEC-04: suspended / closed businesses are indistinguishable from unknown ones on public routes.
  const business = await prisma.business.findFirst({
    where: { id, ...PUBLIC_BUSINESS_WHERE },
    select: BUSINESS_PROFILE_SELECT,
  });
  if (!business) return null;
  const entitlements = await resolveSubscriptionEntitlements(business.id);
  return toPublicBusinessProfileDto(business, entitlements.subscriptionTier);
}

/** Manager profile + authenticated consumers — includes operational fields. */
export async function getManagerBusinessProfileById(
  id: string,
): Promise<ManagerBusinessProfileDto | null> {
  // All three need only the id: one round trip instead of three (the dashboard loads this first).
  const [business, employeeCount, entitlements] = await Promise.all([
    prisma.business.findUnique({
      where: { id },
      select: BUSINESS_PROFILE_SELECT,
    }),
    countActivePublicEmployees(id),
    resolveSubscriptionEntitlements(id),
  ]);
  if (!business) return null;
  return toManagerBusinessProfileDto(
    { ...business, subscriptionTier: entitlements.subscriptionTier },
    employeeCount,
    entitlements,
  );
}

/** @deprecated Use getPublicBusinessById or getManagerBusinessProfileById. */
export async function getBusinessById(id: string) {
  return getManagerBusinessProfileById(id);
}

const MAX_LOCATION_LEN = 2000;

export async function updateManagerBusinessProfile(
  userId: string,
  data: {
    /** Preferred public / display name (same column as `legalBusinessName` legacy). */
    name?: string;
    legalBusinessName?: string;
    businessType?: string | null;
    /** Short venue location (separate from registered address). */
    location?: string | null;
    registeredAddress?: string | null;
    contactPhone?: string | null;
    contactPhoneCountry?: string | null;
    website?: string | null;
  }
): Promise<{ id: string }> {
  const b = await getBusinessByUserId(userId);
  if (!b) {
    throw new Error("Business not found");
  }

  const userRow = await prisma.user.findUnique({
    where: { id: userId },
    select: { hasCompletedOnboarding: true, onboardingCompletedAt: true },
  });

  const nameSource = data.name !== undefined ? data.name : data.legalBusinessName;
  const nextName =
    nameSource !== undefined ? String(nameSource).trim() : undefined;
  if (nextName !== undefined && nextName.length === 0) {
    throw new Error("Business name is required");
  }
  const nextType = data.businessType !== undefined ? (data.businessType?.trim() || null) : undefined;
  const nextLocation =
    data.location !== undefined
      ? data.location == null
        ? null
        : (() => {
            const t = String(data.location).trim();
            if (t.length > MAX_LOCATION_LEN) {
              throw new Error(`Location must be at most ${MAX_LOCATION_LEN} characters`);
            }
            return t || null;
          })()
      : undefined;
  const nextAddress =
    data.registeredAddress !== undefined ? (data.registeredAddress?.trim() || null) : undefined;
  const nextPhone = (() => {
    if (data.contactPhone === undefined) return undefined;
    const onboardingIncomplete = !(
      userRow?.hasCompletedOnboarding === true && userRow.onboardingCompletedAt != null
    );
    const result = onboardingIncomplete
      ? normalizeRequiredContactPhone(data.contactPhone, data.contactPhoneCountry)
      : normalizeOptionalContactPhone(data.contactPhone, data.contactPhoneCountry);
    if (!result.ok) {
      throw new ProfileFieldValidationError(
        result.code === "INVALID_CONTACT_COUNTRY" || result.code === "REQUIRED_CONTACT_COUNTRY"
          ? "contactPhoneCountry"
          : "contactPhone",
        result.code,
      );
    }
    return result.e164;
  })();
  const nextWebsite = (() => {
    if (data.website === undefined) return undefined;
    const result = normalizeOptionalWebsiteUrl(data.website);
    if (!result.ok) {
      throw new ProfileFieldValidationError("website", result.code);
    }
    return result.value;
  })();

  await prisma.business.update({
    where: { id: b.id },
    data: {
      ...(nextName !== undefined ? { name: nextName } : {}),
      ...(nextType !== undefined ? { businessType: nextType } : {}),
      ...(nextLocation !== undefined ? { location: nextLocation } : {}),
      ...(nextAddress !== undefined ? { registeredAddress: nextAddress } : {}),
      ...(nextPhone !== undefined ? { contactPhone: nextPhone } : {}),
      ...(nextWebsite !== undefined ? { website: nextWebsite } : {}),
    },
    select: { id: true },
  });

  emitBusinessDataChanged(b.id, "business_profile_updated");
  return { id: b.id };
}

/** Rotate the public business slug so storefront QR becomes a new link. */
export async function regenerateManagerBusinessSlug(userId: string): Promise<{ slug: string }> {
  const b = await getBusinessByUserId(userId);
  if (!b) {
    throw new Error("Business not found");
  }
  const base = normalizeBusinessSlugBase(b.name);
  const seed = `${base}-${randomBytes(2).toString("hex")}`;
  const slug = await ensureUniqueSlug(seed, async (s) => {
    const hit = await prisma.business.findFirst({ where: { slug: s, NOT: { id: b.id } } });
    return !!hit;
  });
  await prisma.business.update({ where: { id: b.id }, data: { slug } });
  emitBusinessDataChanged(b.id, "business_profile_updated");
  return { slug };
}
