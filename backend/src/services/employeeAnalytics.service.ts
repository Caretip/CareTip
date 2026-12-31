/**
 * Employee Analytics bundle — CareTip ledger + read-only Stripe summary.
 */
import { sqlUtcTimestamp } from "../utils/sqlUtcTimestamp.js";
import { EmployeeTipPayoutMode, Prisma, TipStatus } from "@prisma/client";
import type Stripe from "stripe";
import { prisma } from "../prisma.js";
import { businessUtcRangeForTimeframe, sanitizeIanaTimezone } from "../utils/businessTime.js";
import { sqlNaiveUtcColumnAsLocal } from "../utils/sqlNaiveUtcToLocal.js";
import { loadEmployeeFinancialMetrics } from "./employeeFinancialMetrics.service.js";
import { reconcileEmployeeDirectPayables } from "./employeePayoutReconciliation.service.js";
import { listEmployeeStripeBankPayoutsForUser } from "./employeeStripeBankPayouts.service.js";
import { getEmployeeInstantPayoutEligibilityForStripeAccount } from "./employeeInstantPayout.service.js";
import { getStripeClient, isStripeConfigured } from "./stripe.service.js";
import type { PendingReleaseDto } from "./stripePendingReleases.service.js";
import { resolveActiveEmployeeForConnect } from "./employeeStripeConnect.service.js";
import { timeStage } from "../lib/requestTiming.js";

export type EmployeeAnalyticsPeriod = "today" | "week" | "month" | "year" | "all";

export type EmployeeAnalyticsTipRecord = {
  id: string;
  createdAt: string;
  receiptNumber: string | null;
  grossEur: number;
  platformFeeEur: number | null;
  employeeEarningsEur: number | null;
  routingMode: string | null;
  chargeModel: string | null;
  payoutStatus: string;
  payoutStatusLabel: string;
  hasPayable: boolean;
};

export type EmployeeAnalyticsStripeTransfer = {
  id: string;
  createdAt: string;
  amountCents: number;
  currency: string;
  destination: string | null;
  caretipPayableId: string | null;
  reversed: boolean;
};

export type EmployeeAnalyticsBundle = {
  period: EmployeeAnalyticsPeriod;
  periodStart: string;
  periodEnd: string;
  periodBasis: string;
  /** IANA timezone used for period boundaries and chart buckets (from Business.timezone). */
  businessTimezone: string;
  metrics: {
    /** Period-scoped metrics only — see lifetimeMetrics for lifetime balances. */
    scope: "period";
    grossTipsEur: number;
    employeeEarningsEur: number;
    totalSupporters: number;
    caretipFeesFromPayablesEur: number | null;
    feesExact: boolean;
    tipCount: number;
    averageTipEur: number;
    largestTipEur: number;
  };
  lifetimeMetrics: Awaited<ReturnType<typeof loadEmployeeFinancialMetrics>>;
  tipRecords: EmployeeAnalyticsTipRecord[];
  chartSeries: Array<{ label: string; grossEur: number; earningsEur: number }>;
  reconciliation: Awaited<ReturnType<typeof reconcileEmployeeDirectPayables>>;
  stripe: {
    readable: boolean;
    availableCents: number | null;
    pendingCents: number | null;
    /** Stripe available_on per day for pendingCents; null when Stripe could not be read. */
    pendingReleases: PendingReleaseDto[] | null;
    pendingReleasesComplete: boolean;
    /** Present (true) only when release dates were deferred to /pending-releases and funds are pending. */
    pendingReleasesDeferred?: boolean;
    instantAvailableCents: number | null;
    currency: string | null;
    transfers: EmployeeAnalyticsStripeTransfer[];
    bankPayouts: Awaited<ReturnType<typeof listEmployeeStripeBankPayoutsForUser>>;
  };
};

/** Stripe-backed parts of the analytics bundle (reconciliation + balances/transfers/bank payouts). */
export type EmployeeAnalyticsStripeSections = Pick<EmployeeAnalyticsBundle, "reconciliation" | "stripe">;

/** Database-only analytics: KPIs, chart, tip records, lifetime metrics. Stripe parts load separately. */
export type EmployeeAnalyticsCoreBundle = Omit<EmployeeAnalyticsBundle, "reconciliation" | "stripe"> & {
  reconciliation: null;
  stripe: null;
  /** Tells the client to read /analytics/stripe for reconciliation and Stripe figures. */
  stripeSections: "separate";
};

type AnalyticsActor = Awaited<ReturnType<typeof resolveActiveEmployeeForConnect>>;

type ListAnalyticsTransfersFn = (params: { destination: string; limit: number }) => Promise<{ data: Stripe.Transfer[] }>;
let listAnalyticsTransfersFnForTests: ListAnalyticsTransfersFn | null = null;

/** Tests only: replace the Stripe transfers read used by the analytics Stripe section. */
export function __setEmployeeAnalyticsTransferListFnForTests(fn: ListAnalyticsTransfersFn | null): void {
  listAnalyticsTransfersFnForTests = fn;
}

export function payoutStatusLabel(
  routingMode: string | null,
  status: string | null,
  hasPayable: boolean,
): string {
  // A refunded tip says so first, whatever its routing (audit P3-5: never shown as completed).
  if (status === "refunded") return "refunded";
  // Business distribution: CareTip paid the employer, who distributes it off-platform. Not "paid to
  // the employee" — the label says where the money is.
  if (routingMode === "business_distribution") return "paid_to_business";
  if (!hasPayable) return "legacy_no_payable";
  if (status === "transferred" || status === "destination_settled") return "transferred";
  if (status === "transfer_failed") return "release_failed";
  if (status === "held_platform" || status === "transferring") return "pending_release";
  return status ?? "unknown";
}

function periodToTimeframe(period: EmployeeAnalyticsPeriod): "today" | "week" | "month" | "year" | "all" {
  return period;
}

type EmployeeAnalyticsPeriodKpiRow = {
  tip_count: number;
  gross_eur: number;
  largest_eur: number;
  fee_cents: number;
  payable_count: number;
  earnings_cents: number;
};

const EMPTY_PERIOD_KPIS: EmployeeAnalyticsPeriodKpiRow = {
  tip_count: 0,
  gross_eur: 0,
  largest_eur: 0,
  fee_cents: 0,
  payable_count: 0,
  earnings_cents: 0,
};

/** Full-period KPI aggregate — never limited to recent tip rows. */
async function queryEmployeeAnalyticsPeriodKpis(opts: {
  employeeId: string;
  periodStart: Date;
  periodEnd: Date;
}): Promise<EmployeeAnalyticsPeriodKpiRow> {
  const [row] = await prisma.$queryRaw<EmployeeAnalyticsPeriodKpiRow[]>(Prisma.sql`
    SELECT
      COUNT(*)::int AS tip_count,
      COALESCE(SUM(t.amount), 0)::float AS gross_eur,
      COALESCE(MAX(t.amount), 0)::float AS largest_eur,
      COALESCE(SUM(p.platform_fee_cents - p.fee_refunded_cents), 0)::int AS fee_cents,
      COUNT(p.id)::int AS payable_count,
      COALESCE(SUM(
        CASE
          WHEN p.routing_mode::text = 'direct_to_employee'
            THEN GREATEST(0, p.payable_cents - p.refunded_cents)
          ELSE 0
        END
      ), 0)::int AS earnings_cents
    FROM tips t
    LEFT JOIN employee_tip_payables p ON p.transaction_id = t.id
    WHERE t.employee_id = ${opts.employeeId}
      AND t.status = 'success'
      AND t.created_at >= ${sqlUtcTimestamp(opts.periodStart)}
      AND t.created_at <= ${sqlUtcTimestamp(opts.periodEnd)}
  `);
  return row ?? EMPTY_PERIOD_KPIS;
}

/** Direct employee entitlement for analytics — matches lifetime metrics semantics. */
function directEmployeeEarningsEur(
  payable: {
    payableCents: number;
    refundedCents: number;
    routingMode: EmployeeTipPayoutMode;
  } | null,
): number | null {
  if (!payable) return null;
  if (payable.routingMode === EmployeeTipPayoutMode.business_distribution) return null;
  return Math.max(0, payable.payableCents - payable.refundedCents) / 100;
}

function mapTipToAnalyticsRecord(tip: {
  id: string;
  amount: unknown;
  createdAt: Date;
  receiptNumber: string | null;
  employeeTipPayable: {
    grossCents: number;
    platformFeeCents: number;
    feeRefundedCents: number;
    payableCents: number;
    refundedCents: number;
    routingMode: EmployeeTipPayoutMode;
    chargeModel: string;
    status: string;
  } | null;
}): EmployeeAnalyticsTipRecord {
  const payable = tip.employeeTipPayable;
  const grossCents = Math.round(Number(tip.amount) * 100);
  return {
    id: tip.id,
    createdAt: tip.createdAt.toISOString(),
    receiptNumber: tip.receiptNumber,
    grossEur: grossCents / 100,
    // CareTip fee net of its share of refunds (partial-refund policy).
    platformFeeEur: payable ? (payable.platformFeeCents - payable.feeRefundedCents) / 100 : null,
    employeeEarningsEur: directEmployeeEarningsEur(payable),
    routingMode: payable?.routingMode ?? null,
    chargeModel: payable?.chargeModel ?? null,
    payoutStatus: payable?.status ?? "no_payable",
    payoutStatusLabel: payoutStatusLabel(
      payable?.routingMode ?? null,
      payable?.status ?? null,
      Boolean(payable),
    ),
    hasPayable: Boolean(payable),
  };
}

async function resolveAnalyticsActor(userId: string) {
  return timeStage("db_employee", async () => {
    const actor = await resolveActiveEmployeeForConnect(userId);
    const businessRow = await prisma.business.findUnique({
      where: { id: actor.businessId },
      select: { timezone: true },
    });
    return { actor, businessRow };
  });
}

/** Database-only figures for one period. Never calls Stripe. */
async function buildAnalyticsCore(
  actor: AnalyticsActor,
  businessRow: { timezone: string | null } | null,
  opts: { period?: EmployeeAnalyticsPeriod; businessTimezone?: string },
): Promise<Omit<EmployeeAnalyticsBundle, "reconciliation" | "stripe">> {
  const period = opts.period ?? "month";
  const tz = sanitizeIanaTimezone(opts.businessTimezone ?? businessRow?.timezone);
  const range = businessUtcRangeForTimeframe(periodToTimeframe(period), tz);
  const periodStart = range?.startUtc ?? new Date(0);
  const periodEnd = range?.endUtc ?? new Date();

  const [lifetimeMetrics, periodKpis, recentTips] = await timeStage("db_metrics", () => Promise.all([
    loadEmployeeFinancialMetrics(actor.employeeId),
    period === "all"
      ? Promise.resolve(null)
      : queryEmployeeAnalyticsPeriodKpis({
          employeeId: actor.employeeId,
          periodStart,
          periodEnd,
        }),
    prisma.transaction.findMany({
      where: {
        employeeId: actor.employeeId,
        status: TipStatus.success,
        createdAt: period === "all" ? undefined : { gte: periodStart, lte: periodEnd },
      },
      orderBy: { createdAt: "desc" },
      take: 100,
      select: {
        id: true,
        amount: true,
        createdAt: true,
        receiptNumber: true,
        employeeTipPayable: {
          select: {
            grossCents: true,
            platformFeeCents: true,
            feeRefundedCents: true,
            payableCents: true,
            refundedCents: true,
            routingMode: true,
            chargeModel: true,
            status: true,
          },
        },
      },
    }),
  ]));

  const tipRecords: EmployeeAnalyticsTipRecord[] = recentTips.map(mapTipToAnalyticsRecord);

  const tipCount = periodKpis?.tip_count ?? 0;
  const periodGrossEur = periodKpis?.gross_eur ?? 0;
  const periodEarningsEur = (periodKpis?.earnings_cents ?? 0) / 100;
  const feesExact = tipCount > 0 && (periodKpis?.payable_count ?? 0) === tipCount;
  const feePeriodCents = periodKpis?.fee_cents ?? 0;
  const largestTipEur = periodKpis?.largest_eur ?? 0;

  const chartRows = await timeStage("db_chart", () => prisma.$queryRaw<
    Array<{ day: string; gross: number; earnings: number }>
  >(Prisma.sql`
    SELECT
      to_char(date_trunc('day', ${sqlNaiveUtcColumnAsLocal(Prisma.sql`t.created_at`, tz)}), 'YYYY-MM-DD') AS day,
      COALESCE(SUM(t.amount), 0)::float AS gross,
      COALESCE(SUM(
        CASE
          WHEN p.routing_mode::text = 'direct_to_employee'
            THEN GREATEST(0, p.payable_cents - p.refunded_cents) / 100.0
          ELSE 0
        END
      ), 0)::float AS earnings
    FROM tips t
    LEFT JOIN employee_tip_payables p ON p.transaction_id = t.id
    WHERE t.employee_id = ${actor.employeeId}
      AND t.status = 'success'
      AND t.created_at >= ${sqlUtcTimestamp(periodStart)}
      AND t.created_at <= ${sqlUtcTimestamp(periodEnd)}
    GROUP BY 1
    ORDER BY 1 ASC
  `));

  const chartSeries = chartRows.map((r) => ({
    label: r.day,
    grossEur: Number(r.gross ?? 0),
    earningsEur: Number(r.earnings ?? 0),
  }));


  return {
    period,
    periodStart: periodStart.toISOString(),
    periodEnd: periodEnd.toISOString(),
    periodBasis: "tip_created_at",
    businessTimezone: tz,
    metrics: {
      scope: "period",
      grossTipsEur: period === "all" ? lifetimeMetrics.grossTipsEur : periodGrossEur,
      employeeEarningsEur: period === "all" ? lifetimeMetrics.employeeEarningsEur : periodEarningsEur,
      totalSupporters: period === "all" ? lifetimeMetrics.totalSupporters : tipCount,
      caretipFeesFromPayablesEur: feesExact ? feePeriodCents / 100 : null,
      feesExact,
      tipCount,
      averageTipEur: tipCount > 0 ? periodGrossEur / tipCount : 0,
      largestTipEur,
    },
    lifetimeMetrics,
    tipRecords,
    chartSeries,
  };
}

/**
 * Stripe-backed sections. They do not depend on the analytics period, so a period switch never needs them.
 * `deferPendingReleases`: balances without the release-date scan (the client reads /pending-releases).
 */
async function buildAnalyticsStripeSections(
  actor: AnalyticsActor,
  userId: string,
  opts: { deferPendingReleases?: boolean },
): Promise<EmployeeAnalyticsStripeSections> {
  const [reconciliation, stripe] = await Promise.all([
    timeStage("reconciliation", () => reconcileEmployeeDirectPayables(actor.employeeId)),
    (async (): Promise<EmployeeAnalyticsBundle["stripe"]> => {
      const account = await prisma.employeeStripeAccount.findUnique({
        where: { employeeId: actor.employeeId },
        select: { stripeAccountId: true, stripePayoutsEnabled: true },
      });
      const stripeAccountId = account?.stripeAccountId?.trim() ?? "";
      let stripeReadable = false;
      let availableCents: number | null = null;
      let pendingCents: number | null = null;
      let pendingReleases: PendingReleaseDto[] | null = null;
      let pendingReleasesComplete = false;
      let pendingReleasesDeferred = false;
      let instantAvailableCents: number | null = null;
      let currency: string | null = null;
      const transfers: EmployeeAnalyticsStripeTransfer[] = [];

      const stripeWork =
        stripeAccountId.startsWith("acct_") && (isStripeConfigured() || listAnalyticsTransfersFnForTests) && account
          ? (async () => {
              try {
                const listTransfers: ListAnalyticsTransfersFn =
                  listAnalyticsTransfersFnForTests ?? ((params) => getStripeClient().transfers.list(params));
                const [trList, instant] = await Promise.all([
                  listTransfers({ destination: stripeAccountId, limit: 25 }),
                  getEmployeeInstantPayoutEligibilityForStripeAccount(actor.employeeId, account, {
                    deferPendingReleases: opts.deferPendingReleases === true,
                  }).catch(
                    () => null,
                  ),
                ]);
                for (const tr of trList.data) {
                  transfers.push({
                    id: tr.id,
                    createdAt: new Date(tr.created * 1000).toISOString(),
                    amountCents: tr.amount,
                    currency: tr.currency,
                    destination: typeof tr.destination === "string" ? tr.destination : null,
                    caretipPayableId: tr.metadata?.caretip_payable_id ?? null,
                    reversed: tr.reversed,
                  });
                }
                if (instant?.balancesRetrieved) {
                  stripeReadable = true;
                  availableCents = instant.availableCents;
                  pendingCents = instant.pendingCents;
                  pendingReleases = instant.pendingReleases;
                  pendingReleasesComplete = instant.pendingReleasesComplete;
                  pendingReleasesDeferred = instant.pendingReleasesDeferred === true;
                  currency = instant.currency;
                  instantAvailableCents = instant.instantAvailableGrossCents;
                }
              } catch {
                stripeReadable = false;
              }
            })()
          : Promise.resolve();

      const [bankPayouts] = await timeStage("stripe_sections", () => Promise.all([
        listEmployeeStripeBankPayoutsForUser(userId, { take: 25 }),
        stripeWork,
      ]));

      return {
        readable: stripeReadable,
        availableCents,
        pendingCents,
        pendingReleases,
        pendingReleasesComplete,
        ...(pendingReleasesDeferred ? { pendingReleasesDeferred: true } : {}),
        instantAvailableCents,
        currency,
        transfers,
        bankPayouts,
      };
    })(),
  ]);
  return { reconciliation, stripe };
}

/** Full bundle (unchanged response): database figures and Stripe sections, now loaded in parallel. */
export async function loadEmployeeAnalyticsForUser(
  userId: string,
  opts: { period?: EmployeeAnalyticsPeriod; businessTimezone?: string },
): Promise<EmployeeAnalyticsBundle> {
  const { actor, businessRow } = await resolveAnalyticsActor(userId);
  const [core, sections] = await Promise.all([
    buildAnalyticsCore(actor, businessRow, opts),
    buildAnalyticsStripeSections(actor, userId, { deferPendingReleases: false }),
  ]);
  return { ...core, ...sections };
}

/** Database-only analytics for the signed-in employee (`?sections=db`). */
export async function loadEmployeeAnalyticsCoreForUser(
  userId: string,
  opts: { period?: EmployeeAnalyticsPeriod; businessTimezone?: string },
): Promise<EmployeeAnalyticsCoreBundle> {
  const { actor, businessRow } = await resolveAnalyticsActor(userId);
  const core = await buildAnalyticsCore(actor, businessRow, opts);
  return { ...core, reconciliation: null, stripe: null, stripeSections: "separate" };
}

/** Stripe-backed analytics sections for the signed-in employee (`/analytics/stripe`). */
export async function loadEmployeeAnalyticsStripeForUser(
  userId: string,
  opts: { deferPendingReleases?: boolean } = {},
): Promise<EmployeeAnalyticsStripeSections> {
  const actor = await timeStage("db_employee", () => resolveActiveEmployeeForConnect(userId));
  return buildAnalyticsStripeSections(actor, userId, opts);
}

/** Transfer reconciliation only, for polling while a transfer is pending (`/analytics/transfer-status`). */
export async function loadEmployeeTransferStatusForUser(
  userId: string,
): Promise<Pick<EmployeeAnalyticsBundle, "reconciliation">> {
  const actor = await timeStage("db_employee", () => resolveActiveEmployeeForConnect(userId));
  const reconciliation = await timeStage("reconciliation", () => reconcileEmployeeDirectPayables(actor.employeeId));
  return { reconciliation };
}
