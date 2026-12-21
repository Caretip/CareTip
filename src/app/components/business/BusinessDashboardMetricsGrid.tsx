import { memo, type ReactNode } from "react";
import { CalendarClock, Coins, Users, Wallet } from "lucide-react";
import { useTranslation } from "react-i18next";
import { CountUpMetric } from "../dashboard/CountUpMetric";
import { DashboardHeroMetricSkeleton } from "../dashboard/DashboardAnalyticsLoader";
import { cn } from "@/lib/utils";
import type { AnalyticsTimeframe } from "../../hooks/useBusinessDashboardStats";

import { useDashboardKpiProfile } from "../../hooks/useDashboardRuntimeProfile";

export type BusinessDashboardMetrics = {
  totalTips: number;
  tipCount: number;
  employeeCount: number;
};

type BusinessDashboardMetricsGridProps = {
  analyticsTimeframe: AnalyticsTimeframe;
  metrics: BusinessDashboardMetrics | null;
  loading: boolean;
  isPeriodRefreshing: boolean;
  refreshingLabel: ReactNode;
  hasTipActivityInPeriod: boolean;
  topPerformersCount: number;
  /** When true, records first_kpi + KpiSurface probe for this memoized surface only. */
  kpiReady?: boolean;
  /**
   * Today (venue calendar day), independent of the week/month/year tabs. Server figure
   * (operationalPulse.tipsToday): Stripe-confirmed tips net of refunds and lost disputes.
   */
  today?: { amount: number; count: number } | null;
};

function BusinessDashboardMetricsGridInner({
  analyticsTimeframe,
  metrics,
  loading,
  isPeriodRefreshing,
  refreshingLabel,
  hasTipActivityInPeriod,
  topPerformersCount,
  kpiReady = false,
  today,
}: BusinessDashboardMetricsGridProps) {
  useDashboardKpiProfile("business", kpiReady);
  const { t } = useTranslation();
  const cardsLoading = loading || metrics == null;
  const totalTips = metrics?.totalTips ?? 0;
  const tipCount = metrics?.tipCount ?? 0;
  const employeeCount = metrics?.employeeCount ?? 0;

  const totalLabel =
    analyticsTimeframe === "week"
      ? t("business.dashboard.statsTotalTipsWeek")
      : analyticsTimeframe === "month"
        ? t("business.dashboard.statsTotalTipsMonth")
        : t("business.dashboard.statsTotalTipsYear");

  return (
    <div
      className={cn(
        "business-period-summary business-dashboard-stats-grid--period relative w-full min-w-0 transition-opacity duration-300",
        isPeriodRefreshing && "opacity-[0.94]",
      )}
      aria-busy={cardsLoading || isPeriodRefreshing || undefined}
    >
      {isPeriodRefreshing && !cardsLoading ? (
        <p className="sr-only">{refreshingLabel}</p>
      ) : null}

      <div className={cn("business-period-summary__row", today !== undefined && "business-period-summary__row--with-today")}>
        {today !== undefined ? (
          <article className="business-period-summary__metric business-period-summary__metric--today">
            <p className="business-period-summary__label">
              <CalendarClock className="business-period-summary__icon" aria-hidden />
              {t("business.dashboard.statsTotalTipsToday")}
            </p>
            <p className="business-period-summary__value">
              {today == null ? (
                <DashboardHeroMetricSkeleton variant="currency" />
              ) : (
                <CountUpMetric value={today.amount} kind="eur" />
              )}
            </p>
            <p className="business-period-summary__hint">
              {today == null
                ? null
                : today.count > 0
                  ? t("business.dashboard.statsTodayCount", { count: today.count })
                  : t("format.metricZeroTips")}
            </p>
          </article>
        ) : null}
        <article className="business-period-summary__metric business-period-summary__metric--primary">
          <p className="business-period-summary__label">
            <Coins className="business-period-summary__icon" aria-hidden />
            {totalLabel}
          </p>
          <p className="business-period-summary__value">
            {cardsLoading ? (
              <DashboardHeroMetricSkeleton variant="currency" />
            ) : (
              <CountUpMetric value={totalTips} kind="eur" />
            )}
          </p>
          <p className="business-period-summary__hint">
            {cardsLoading
              ? null
              : hasTipActivityInPeriod
                ? t("business.dashboard.statsLiveTotals", { count: tipCount })
                : t("format.metricZeroTips")}
          </p>
        </article>

        <article className="business-period-summary__metric">
          <p className="business-period-summary__label">
            <Users className="business-period-summary__icon" aria-hidden />
            {t("business.dashboard.activeEmployees")}
          </p>
          <p className="business-period-summary__value">
            {cardsLoading ? (
              <DashboardHeroMetricSkeleton variant="count" />
            ) : (
              <CountUpMetric value={employeeCount} kind="integer" />
            )}
          </p>
          <p className="business-period-summary__hint">
            {cardsLoading
              ? null
              : topPerformersCount > 0
                ? t("business.dashboard.activeEmployeesTopHint", { count: topPerformersCount })
                : null}
          </p>
        </article>

        <article className="business-period-summary__metric">
          <p className="business-period-summary__label">
            <Wallet className="business-period-summary__icon" aria-hidden />
            {t("business.dashboard.avgTipPerEmployee")}
          </p>
          <p className="business-period-summary__value">
            {cardsLoading ? (
              <DashboardHeroMetricSkeleton variant="currency" />
            ) : (
              <CountUpMetric
                value={employeeCount > 0 ? totalTips / employeeCount : 0}
                kind="eur-whole"
              />
            )}
          </p>
          <p className="business-period-summary__hint">
            {cardsLoading || (hasTipActivityInPeriod && employeeCount > 0)
              ? null
              : t("format.metricZeroTips")}
          </p>
        </article>
      </div>
    </div>
  );
}

export const BusinessDashboardMetricsGrid = memo(BusinessDashboardMetricsGridInner);
