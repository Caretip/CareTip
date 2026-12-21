import { motion } from "motion/react";
import { dashboardBlockMotion } from "@/lib/motionPerf";
import { useState, useMemo, lazy, memo, useCallback } from "react";
import { Navigate } from "react-router";
import { MarketingPicture } from "@/lib/marketingPicture";
import { CareIcon } from "@/components/icons";
import { useTranslation } from "react-i18next";
import { useBusinessPageBoot } from "../../lib/useBusinessPageBoot";
import {
  useDashboardPageFullyLoaded,
  useDashboardRenderProbe,
} from "../../hooks/useDashboardRuntimeProfile";
import { useRequireAuth } from "../../hooks/useRequireAuth";
import { DashboardRefreshIndicator } from "../../components/dashboard/DashboardRefreshIndicator";
import { DashboardRealtimeStatusStrip } from "../../components/dashboard/DashboardRealtimeStatusStrip";
import { BusinessDashboardRealtimeSync } from "../../components/business/BusinessDashboardRealtimeSync";
import { FixPrompt } from "../../components/FixPrompt";
import { BusinessStripeConnectPrompt } from "../../components/business/BusinessStripeConnectPrompt";
import { useBusinessDashboardStats } from "../../hooks/useBusinessDashboardStats";
import { useSubscriptionEntitlements } from "../../hooks/useSubscriptionEntitlements";
import { useBusinessEntitlementsContext } from "../../contexts/BusinessEntitlementsContext";
import { FeatureGate } from "../../components/subscription/FeatureGate";
import { ProUpgradeCard } from "../../components/subscription/ProUpgradeCard";
import { BasicPlanStatusCard } from "../../components/business/dashboard/BasicPlanStatusCard";
import { isUnsubscribedDashboardPreview } from "../../components/business/dashboard/isUnsubscribedDashboardPreview";
import {
  DashboardStableChartSlot,
  GoalsTableLoadingShell,
} from "../../components/dashboard/DashboardSectionLoading";
import { DashboardAnalyticsPeriodToggle } from "../../components/dashboard/DashboardAnalyticsPeriodToggle";
import { DashboardChartsIdleMount } from "../../components/dashboard/DashboardChartsIdleMount";
import { runWithViewportScrollPreserved } from "../../lib/dashboardScrollStability";
import { formatEur } from "../../lib/formatEur";
import type {
  EmployeeGoalProgressStatus,
  GoalPeriod,
} from "../../lib/api";
import { QuickStartGuideBanner } from "../../components/business/QuickStartGuideBanner";
import { cn } from "@/lib/utils";
import { DashboardHero } from "@/components/ui/dashboard-hero";
import { PremiumPageHero } from "../../components/premium/PremiumPageHero";
import { BusinessHeroFinancialMetrics } from "../../components/business/BusinessHeroFinancialMetrics";
import { useBusinessFinancialSummary } from "../../hooks/useBusinessFinancialSummary";
import { BusinessDashboardMetricsGrid } from "../../components/business/BusinessDashboardMetricsGrid";
import { RecentCustomerFeedbackPanel } from "../../components/business/RecentCustomerFeedbackPanel";
import { BusinessDashboardAnalyticsEmpty } from "../../components/business/BusinessDashboardAnalyticsEmpty";
import { businessUi } from "../../components/business/businessDashboardUi";
import { BusinessResponsiveData } from "../../components/business/BusinessResponsiveData";
import { DashboardViewAllLink } from "../../components/dashboard/DashboardViewAllLink";
import { EmployeeGoalMobileCard } from "../../components/business/businessDashboardMobileCards";

import {
  buildOverviewLeaderboardPreview,
  hasTipPerformanceChartActivity,
  resolveBusinessDashboardChartStats,
  resolveTipPerformanceChartRows,
  sumTipPerformanceTotal,
} from "../../lib/businessDashboardChartData";
import {
  resolveBusinessTimezone,
  venueLocalTodayKey,
} from "../../lib/businessVenueTime";
import { DASHBOARD_EMPLOYEE_TEASER_LIMIT } from "../../components/business/insights/TopPerformersTeaser";
import {
  DASHBOARD_MOBILE_TEASER_LIMIT,
  DASHBOARD_MOBILE_TEASER_MEDIA_QUERY,
} from "../../lib/dashboardTeaserLimits";
import { useMediaQuery } from "@/hooks/use-media-query";
import { BusinessDashboardChartsFallback } from "./BusinessDashboardChartsFallback";

const BusinessDashboardAnalyticsCharts = lazy(() =>
  import("./BusinessDashboardAnalyticsCharts").then((mod) => ({
    default: mod.BusinessDashboardAnalyticsCharts,
  })),
);
import { getAuthSessionFlags } from "../../lib/authSessionBootstrap";
import { isAuthenticatedWithAccessToken } from "../../lib/authRestore";
import { isOnboardingCompleted } from "../../lib/onboardingProgress";
import bizzyHeroWebp from "../../../../images/finalbizzy-hero.webp";
import bizzyHeroAvif from "../../../../images/finalbizzy-hero.avif";
import { BusinessDashboardHeroActions } from "../../components/business/BusinessDashboardHeroActions";
import { BusinessDashboardOverviewSection } from "../../components/business/BusinessDashboardOverviewSection";
import { dashboardWorkspaceUi } from "../../components/dashboard/dashboardWorkspaceUi";
import {
  dashboardFormalGreetingBadgeClassName,
  formatDashboardFormalGreeting,
} from "../../lib/dashboardFormalGreeting";

function goalStatusClass(s: EmployeeGoalProgressStatus): string {
  if (s === "achieved") return "text-emerald-700 dark:text-emerald-400";
  if (s === "on_track") return "text-muted-foreground";
  return "text-amber-700 dark:text-amber-500";
}

export const BusinessDashboard = memo(function BusinessDashboard() {
  const { t } = useTranslation();
  const goalPeriodLabels = useMemo(
    () =>
      ({
        daily: t("business.period.daily"),
        weekly: t("business.period.weekly"),
        monthly: t("business.period.monthly"),
      }) satisfies Record<GoalPeriod, string>,
    [t],
  );
  const { user, logout, isBusiness, exitImpersonation, sessionValidated, authReady, authStatus } =
    useRequireAuth();
  const protectedApiReady = isAuthenticatedWithAccessToken(user, authStatus);

  const handleLogout = () => {
    if (user?.impersonation) {
      void exitImpersonation();
      return;
    }
    logout();
  };

  const businessEntitlements = useBusinessEntitlementsContext();
  const fallbackEntitlements = useSubscriptionEntitlements({
    enabled: user?.role === "business" && authReady && businessEntitlements == null,
    role: user?.role === "business" ? "business" : null,
  });
  const { ready: entitlementsReady, hasActiveEntitlements, advancedAnalyticsEnabled, tier } =
    businessEntitlements ?? fallbackEntitlements;
  const isPreviewMode = isUnsubscribedDashboardPreview(entitlementsReady, hasActiveEntitlements);
  const showProUpgradePromo = entitlementsReady && (tier === "basic" || isPreviewMode);
  const onboardingReviewRejected = Boolean(
    isBusiness &&
      user &&
      !user.impersonation &&
      user.onboardingVerificationStatus === "rejected",
  );

  const {
    analyticsTimeframe,
    setAnalyticsTimeframe,
    analyticsTimeframeLoading,
    statsLoadFailed,
    analyticsUnavailable,
    pendingVerification,
    displayStats,
    displayMetrics,
    statsTimeframe,
    dataRevision,
    isMetricsInitialLoad,
    isGoalsInitialLoad,
    isPeriodRefreshing,
    isPeriodSyncing,
    isMetricsSettled,
    hasVisibleMetrics,
    isAnalyticsSettled,
    hasPeriodActivity,
    lastUpdatedAt,
    analyticsLoading: isAnalyticsSectionLoading,
    showStatsSkeleton,
    refreshStatsQuiet,
    retryStats,
    applyLiveTip,
  } = useBusinessDashboardStats(
    // Wait for entitlements: starting earlier fetches scope=summary and then repeats the work as
    // scope=aboveFold once the plan is known. `ready` also settles when entitlements fail.
    user?.role === "business" &&
      protectedApiReady &&
      authReady &&
      user.hasCompletedOnboarding === true &&
      entitlementsReady,
    sessionValidated,
    advancedAnalyticsEnabled,
  );
  const showOnboardingReviewNotice = onboardingReviewRejected;

  const financialSummaryEnabled =
    user?.role === "business" && protectedApiReady && authReady && user.hasCompletedOnboarding === true;
  const {
    data: financialSummary,
    ledgerLoading: financialSummaryLedgerLoading,
    connectLoading: financialSummaryConnectLoading,
    refreshing: financialSummaryRefreshing,
    ledgerFailed: financialSummaryLedgerFailed,
    connectFailed: financialSummaryConnectFailed,
    retry: retryFinancialSummary,
  } = useBusinessFinancialSummary(financialSummaryEnabled, "all", { progressive: true });

  const handleRetryDashboard = () => {
    retryStats();
    if (financialSummaryLedgerFailed || financialSummaryConnectFailed) {
      void retryFinancialSummary();
    }
  };

  const [employeeGoalsExpanded, setEmployeeGoalsExpanded] = useState(true);

  const hasTipActivityInPeriod = (displayMetrics?.totalTips ?? 0) > 0;

  const chartPeriodStats = useMemo(
    () => resolveBusinessDashboardChartStats(analyticsTimeframe, displayStats, statsTimeframe),
    [analyticsTimeframe, displayStats, statsTimeframe, dataRevision],
  );

  const dailyTipRows = useMemo(
    () => chartPeriodStats?.dailyTipDistribution ?? [],
    [chartPeriodStats?.dailyTipDistribution],
  );

  const tipDistributionChartData = useMemo(() => {
    const venueToday = venueLocalTodayKey(resolveBusinessTimezone());
    const venueDayOfMonth = Number(venueToday.slice(8, 10)) || undefined;
    const periodTotal =
      chartPeriodStats?.totalTips ?? displayMetrics?.totalTips ?? displayStats?.totalTips;
    const resolved = resolveTipPerformanceChartRows({
      rows: dailyTipRows,
      timeframe: analyticsTimeframe,
      t,
      periodTotalTips: periodTotal,
      venueDayOfMonth,
    });
    // null = distribution not ready / SSOT mismatch — keep empty so chart slot stays loading
    return resolved ?? [];
  }, [
    dailyTipRows,
    analyticsTimeframe,
    t,
    chartPeriodStats?.totalTips,
    displayMetrics?.totalTips,
    displayStats?.totalTips,
  ]);

  const tipDistributionTotal = useMemo(
    () => sumTipPerformanceTotal(tipDistributionChartData),
    [tipDistributionChartData],
  );

  const chartAwaitingDistribution =
    !analyticsUnavailable &&
    Number(chartPeriodStats?.totalTips ?? displayMetrics?.totalTips ?? 0) > 0 &&
    tipDistributionTotal === 0;

  const hasChartTipActivity = hasTipPerformanceChartActivity(
    dailyTipRows,
    chartPeriodStats?.totalTips ?? displayMetrics?.totalTips,
  );

  const leaderboardPreview = useMemo(
    () =>
      buildOverviewLeaderboardPreview(chartPeriodStats?.employees ?? displayStats?.employees, 3),
    [chartPeriodStats?.employees, displayStats?.employees],
  );

  const isMobileDashboardTeaser = useMediaQuery(DASHBOARD_MOBILE_TEASER_MEDIA_QUERY);
  const goalsTeaserLimit = isMobileDashboardTeaser
    ? DASHBOARD_MOBILE_TEASER_LIMIT
    : DASHBOARD_EMPLOYEE_TEASER_LIMIT;

  const employeeGoalsList =
    chartPeriodStats?.employeeGoals ?? displayStats?.employeeGoals ?? [];
  const employeeGoalsTeaser = useMemo(
    () =>
      [...employeeGoalsList]
        .sort((a, b) => b.percent - a.percent)
        .slice(0, goalsTeaserLimit),
    [employeeGoalsList, goalsTeaserLimit],
  );
  const hasMoreGoals = employeeGoalsList.length > goalsTeaserLimit;
  const goalsTableColumns = useMemo(
    () => [
      t("business.dashboard.tableTeamMember"),
      t("business.dashboard.tablePeriod"),
      t("business.dashboard.tableTarget"),
      t("business.dashboard.tableCurrent"),
      t("business.dashboard.tableProgress"),
      t("business.dashboard.tableStatus"),
    ],
    [t],
  );
  const employeeGoalsSummary = useMemo(() => {
    const goals = employeeGoalsList;
    if (goals.length === 0) return null;
    const onTrack = goals.filter((g) => g.status === "achieved" || g.status === "on_track").length;
    return { total: goals.length, onTrack };
  }, [employeeGoalsList]);

  const analyticsPeriodLabel = useCallback(
    (period: "week" | "month" | "year") => {
      if (period === "week") return t("dashboard.filter_week");
      if (period === "year") return t("dashboard.filter_year");
      return t("dashboard.filter_month");
    },
    [t],
  );

  const handleAnalyticsPeriodChange = useCallback(
    (period: "week" | "month" | "year") => {
      runWithViewportScrollPreserved(() => setAnalyticsTimeframe(period));
    },
    [setAnalyticsTimeframe],
  );

  const brokenQrLinks =
    (displayStats?.employees ?? []).length > 0 &&
    (displayStats?.employees ?? []).some((e) => e.slug == null || e.slug === "");

  const {
    showInitialSkeleton: showMetricsSkeleton,
    coveredByGlobalLoader: globalLoaderCoversBoot,
  } = useBusinessPageBoot("overview", false);

  const periodMetricsLoading = showMetricsSkeleton;
  const showChartsLoading = isAnalyticsSectionLoading || chartAwaitingDistribution;
  const showGoalsLoading = isGoalsInitialLoad && !globalLoaderCoversBoot;
  const periodRefreshingLabel = t("dashboard.refresh.updating");
  useDashboardRenderProbe("business:BusinessDashboard");
  useDashboardPageFullyLoaded(
    "business",
    !periodMetricsLoading && isMetricsSettled && (isAnalyticsSettled || !advancedAnalyticsEnabled),
  );

  const kpiUsable =
    !periodMetricsLoading && (Boolean(displayMetrics) || hasVisibleMetrics);
  // Gate Motion on KPI usability (same commit as metrics) — avoid idle flip adding a render.
  const blockMotion = useMemo(
    () =>
      kpiUsable
        ? dashboardBlockMotion
        : ({
            initial: false as const,
            animate: { opacity: 1, y: 0 },
            transition: { duration: 0 },
          } as const),
    [kpiUsable],
  );
  const motionReady = kpiUsable;

  // ProtectedRoute guarantees user; avoid a second full-screen hold under layout chrome.
  if (!user) {
    return null;
  }

  const { onboardingStatusFromServer } = getAuthSessionFlags();
  if (
    user.role === "business" &&
    onboardingStatusFromServer &&
    !isOnboardingCompleted(user)
  ) {
    return <Navigate to="/onboarding" replace />;
  }

  const formalGreeting = formatDashboardFormalGreeting(t, user.name);

  return (
    <div className={cn(businessUi.page, "business-dashboard-overview")}>
      <BusinessDashboardRealtimeSync
        enabled={authReady && user?.role === "business"}
        businessId={user?.businessId}
        refreshStatsQuiet={refreshStatsQuiet}
        applyLiveTip={applyLiveTip}
      />
      <QuickStartGuideBanner className="mb-4" />
      {user?.impersonation && (
        <div
          className="business-dashboard-overview__impersonation sticky top-0 z-20 flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5 text-sm text-foreground"
          role="status"
        >
          <span>{t("business.dashboard.impersonationBanner")}</span>
          <button
            type="button"
            onClick={() => void exitImpersonation()}
            className="font-semibold text-foreground underline underline-offset-2"
          >
            {t("business.dashboard.exitImpersonation")}
          </button>
        </div>
      )}

      <div className={businessUi.pageInner}>
        {statsLoadFailed && !isMetricsInitialLoad && !showStatsSkeleton && (
          <div className="mb-4 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
            <p className="font-medium">{statsLoadFailed}</p>
            <button
              type="button"
              onClick={handleRetryDashboard}
              className="mt-2 text-sm font-medium text-primary underline underline-offset-2"
            >
              {t("dashboard.tryAgain")}
            </button>
          </div>
        )}
        <PremiumPageHero personality="overview" className="business-dashboard-hero mb-4 sm:mb-5 lg:mb-4">
          <DashboardHero
            stackHeroOnMobile
            hideTabs
            actionsPlacement="belowText"
            mobileAlign="left"
            className="business-hero-dashboard-root !mb-0"
            cardClassName="business-hero-shell border-0 bg-transparent shadow-none lg:rounded-none lg:border-0 lg:bg-transparent lg:shadow-none"
            badgeClassName={cn(
              "business-hero-badge normal-case border-transparent bg-transparent px-0 py-0 text-[11px] max-lg:text-[12px] font-medium tracking-normal shadow-none",
              dashboardFormalGreetingBadgeClassName,
            )}
            titleClassName="business-hero-title max-lg:!leading-[1.08] lg:!leading-[1.12] tracking-tight max-lg:mx-0 max-lg:max-w-[22ch] max-lg:!text-[1.5625rem] max-lg:text-left lg:max-w-[30ch] lg:!text-[2rem] lg:text-left xl:max-w-[34ch] xl:!text-[2.125rem]"
            textColumnClassName="business-hero-text-column lg:py-0.5 xl:pr-4"
            badge={formalGreeting}
            title={`${t("business.hero.headlineLine1")} ${t("business.hero.headlineLine2")}`}
            image={
              <motion.div
                initial={motionReady ? { opacity: 0, y: 8 } : false}
                animate={{ opacity: 1, y: 0 }}
                transition={motionReady ? { duration: 0.45, ease: "easeOut" } : { duration: 0 }}
                className="business-hero-visual relative mx-auto flex w-full max-w-full flex-col items-center justify-center touch-manipulation lg:justify-self-stretch"
              >
                <div className="business-hero-illustration-card relative mx-auto w-full max-w-full min-h-0 overflow-hidden">
                  <MarketingPicture
                    src={bizzyHeroWebp}
                    webpSrc={bizzyHeroWebp}
                    avifSrc={bizzyHeroAvif}
                    alt=""
                    width={640}
                    height={480}
                    className="business-hero-illustration relative z-[1] block h-full w-full object-cover"
                    priority
                    loading="eager"
                    fetchPriority="high"
                    fadeIn={false}
                    decoding="sync"
                  />
                </div>
              </motion.div>
            }
            imageOverlay={false}
            actions={
              <motion.div
                className="business-hero-cta-block"
                initial={motionReady ? { opacity: 0, y: 6 } : false}
                animate={{ opacity: 1, y: 0 }}
                transition={
                  motionReady ? { duration: 0.4, delay: 0.08, ease: "easeOut" } : { duration: 0 }
                }
              >
                <BusinessHeroFinancialMetrics
                  ledgerLoading={financialSummaryLedgerLoading}
                  connectLoading={financialSummaryConnectLoading}
                  ledgerFailed={financialSummaryLedgerFailed}
                  connectFailed={financialSummaryConnectFailed}
                  onRetry={statsLoadFailed ? undefined : () => void retryFinancialSummary()}
                  summary={financialSummary}
                  isRefreshing={financialSummaryRefreshing}
                  className="dashboard-hero-financial-panel"
                />
                <BusinessDashboardHeroActions
                  isPreviewMode={isPreviewMode}
                  entitlementsReady={entitlementsReady}
                  tier={tier}
                  className="business-hero-cta-row"
                  buttonClassName="min-w-0"
                  secondaryButtonClassName="min-w-0"
                />
              </motion.div>
            }
          />
        </PremiumPageHero>
      </div>

      <div className={cn(businessUi.pageInner, "business-dashboard-body business-dashboard-mobile-body !pt-1 sm:!pt-2")}>
        <div className="business-dashboard-attention">
          <BusinessStripeConnectPrompt density="compact" />
          {!isPreviewMode ? (
            <FixPrompt
              id="missingQR"
              // Evaluating is a write: "not active" resolves the prompt, so wait for the roster.
              enabled={displayStats?.employees != null}
              issueActive={brokenQrLinks}
              conditionVersion={brokenQrLinks ? "employees_missing_qr" : "ok"}
              title={t("business.fixQr.title")}
              description={t("business.fixQr.description")}
              actionLabel={t("business.fixQr.action")}
              actionTo="/dashboard/qr-studio/employees"
            />
          ) : null}
        </div>

        <BusinessDashboardOverviewSection
          id="business-overview-period"
          title={t("business.dashboard.analyticsSectionTitle")}
          className={cn(
            "business-overview-period mb-2",
            isPeriodRefreshing && !showMetricsSkeleton && "business-dashboard-analytics-intro--refreshing",
          )}
        >
          <div className="business-overview-period__toolbar">
            <DashboardAnalyticsPeriodToggle
              className={businessUi.periodToggle}
              ariaLabel={t("business.dashboard.analyticsPeriodAria")}
              value={analyticsTimeframe}
              onChange={handleAnalyticsPeriodChange}
              options={(["week", "month", "year"] as const).map((period) => ({
                id: period,
                label: analyticsPeriodLabel(period),
                loading: analyticsTimeframe === period && analyticsTimeframeLoading === period,
              }))}
            />
            <div className="business-overview-period__status">
              <DashboardRefreshIndicator
                isRefreshing={isPeriodSyncing}
                lastUpdatedAt={lastUpdatedAt}
                refreshFailed={Boolean(statsLoadFailed && hasVisibleMetrics)}
              />
              <DashboardRealtimeStatusStrip
                role="business"
                isPeriodSyncing={isPeriodSyncing}
                isMetricsSettled={isMetricsSettled}
                hasPeriodActivity={hasPeriodActivity}
                hasVisibleMetrics={hasVisibleMetrics}
                pendingVerification={showOnboardingReviewNotice}
                statsLoadFailed={statsLoadFailed}
              />
            </div>
          </div>

          <div className="business-overview-period__content">
            <motion.div
              {...blockMotion}
              className={cn(
                "business-dashboard-block business-dashboard-block--primary dashboard-swr-swap",
                isPeriodRefreshing && "dashboard-swr-swap--revalidating",
              )}
              initial={false}
              animate={{ opacity: 1 }}
              transition={{ duration: 0.22, ease: "easeOut" }}
            >
              {statsLoadFailed && !displayMetrics ? null : (
                <BusinessDashboardMetricsGrid
                  analyticsTimeframe={analyticsTimeframe}
                  metrics={displayMetrics}
                  loading={periodMetricsLoading}
                  isPeriodRefreshing={isPeriodRefreshing}
                  refreshingLabel={periodRefreshingLabel}
                  hasTipActivityInPeriod={hasTipActivityInPeriod}
                  topPerformersCount={leaderboardPreview.length}
                  kpiReady={kpiUsable}
                  today={displayStats?.operationalPulse?.tipsToday ?? null}
                />
              )}
            </motion.div>

            {showProUpgradePromo ? (
              <motion.div
                {...blockMotion}
                transition={{ delay: 0.3 }}
                className="business-dashboard-block business-dashboard-block--primary"
              >
                <div className="dashboard-upgrade-stack">
                  <BasicPlanStatusCard className="business-dashboard-panel-card w-full" />
                  <ProUpgradeCard className="business-dashboard-panel-card w-full" />
                </div>
              </motion.div>
            ) : null}

            <motion.div
              {...blockMotion}
              transition={{ delay: 0.32 }}
              className="business-dashboard-block business-dashboard-block--primary"
            >
              <FeatureGate featureKey="advancedAnalytics" role="business" enabled={isBusiness}>
                <DashboardChartsIdleMount
                  whenVisible
                  mountSignal={`${analyticsTimeframe}-${dataRevision}`}
                  fallback={<BusinessDashboardChartsFallback />}
                >
                  <BusinessDashboardAnalyticsCharts
                    showChartsLoading={showChartsLoading}
                    unavailable={analyticsUnavailable}
                    hasTipActivityInPeriod={hasChartTipActivity}
                    tipDistributionChartData={tipDistributionChartData}
                    tipDistributionTotal={tipDistributionTotal}
                    leaderboardPreview={leaderboardPreview}
                    analyticsTimeframe={analyticsTimeframe}
                    chartRenderKey={`${analyticsTimeframe}-${dataRevision}-${tipDistributionChartData.length}`}
                  />
                </DashboardChartsIdleMount>
              </FeatureGate>
            </motion.div>
          </div>
        </BusinessDashboardOverviewSection>

        <div className={cn(businessUi.section, "pt-1")}>
          <motion.div
            {...blockMotion}
            transition={{ delay: 0.35 }}
            className="business-dashboard-block business-dashboard-block--secondary"
          >
            <FeatureGate featureKey="employeeGoals" role="business" enabled={isBusiness}>
            <section className="business-overview-goals-panel w-full" aria-labelledby="business-dashboard-goals-heading">
              <header className="business-overview-goals-panel__head">
                <div className="flex w-full min-w-0 items-start justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => setEmployeeGoalsExpanded((v) => !v)}
                    className="flex min-w-0 flex-1 flex-col items-start gap-1 rounded-md text-left outline-none ring-offset-background focus-visible:ring-2 focus-visible:ring-ring"
                    aria-expanded={employeeGoalsExpanded}
                  >
                    <h2 id="business-dashboard-goals-heading" className={dashboardWorkspaceUi.sectionTitle}>
                      {t("business.dashboard.employeeGoalsTitle")}
                    </h2>
                    <p className={dashboardWorkspaceUi.helperText}>
                      {t("business.dashboard.employeeGoalsDescShort")}
                    </p>
                  </button>
                  {employeeGoalsList.length > 0 ? (
                    <DashboardViewAllLink to="/dashboard/team/employees">
                      {t("business.dashboard.viewAllGoals")}
                    </DashboardViewAllLink>
                  ) : null}
                </div>
                {employeeGoalsSummary ? (
                  <div className="business-dashboard-goals-summary mt-2.5" aria-label={t("business.dashboard.goalsSummaryAria")}>
                    <span className="business-dashboard-goals-pill">
                      {t("business.dashboard.goalsOnTrack", { count: employeeGoalsSummary.onTrack })}
                    </span>
                    <span className="business-dashboard-goals-pill">
                      {t("business.dashboard.goalsTracked", { count: employeeGoalsSummary.total })}
                    </span>
                  </div>
                ) : null}
              </header>
              {employeeGoalsExpanded ? (
                <div className="business-overview-goals-panel__body min-w-0 transition-opacity duration-300">
                  <DashboardStableChartSlot
                    loading={showGoalsLoading}
                    minHeightClass="min-h-[280px]"
                    contentMinHeightClass={
                      !showGoalsLoading && employeeGoalsList.length === 0 ? "min-h-0" : "min-h-[280px]"
                    }
                    skeleton={
                      <GoalsTableLoadingShell
                        label={t("dashboard.loading.goals")}
                        columnLabels={goalsTableColumns}
                      />
                    }
                  >
                    {showGoalsLoading ? null : analyticsUnavailable ? (
                      <BusinessDashboardAnalyticsEmpty
                        variant="panel"
                        icon={<CareIcon name="goals" size="lg" className="text-muted-foreground" />}
                        title={t("business.hero.financial.metricUnavailable")}
                      />
                    ) : employeeGoalsList.length === 0 ? (
                      <BusinessDashboardAnalyticsEmpty
                        variant="panel"
                        icon={<CareIcon name="goals" size="lg" className="text-muted-foreground" />}
                        title={t("business.dashboard.noStaffGoals")}
                        description={t("business.dashboard.noStaffGoalsHint")}
                      />
                    ) : (
                      <>
                        {hasMoreGoals ? (
                          <p className="mb-3 text-xs text-muted-foreground">
                            {t("business.dashboard.goalsTeaserHint", {
                              shown: employeeGoalsTeaser.length,
                              total: employeeGoalsList.length,
                            })}
                          </p>
                        ) : null}
                        <BusinessResponsiveData
                          panelClassName="border-0 bg-transparent shadow-none"
                          mobile={
                            <>
                              {employeeGoalsTeaser.map((g) => (
                                <EmployeeGoalMobileCard
                                  key={g.employeeId}
                                  goal={g}
                                  periodLabel={goalPeriodLabels[g.goalPeriod]}
                                  statusLabel={t(`business.goalStatus.${g.status}`)}
                                  statusClassName={goalStatusClass(g.status)}
                                />
                              ))}
                            </>
                          }
                          desktop={
                            <table className="w-full border-collapse text-sm">
                              <thead>
                                <tr className="border-b border-border text-left text-muted-foreground">
                                  {goalsTableColumns.map((col) => (
                                    <th key={col} className="px-4 py-3 font-medium last:pr-0">
                                      {col}
                                    </th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {employeeGoalsTeaser.map((g) => (
                                  <tr key={g.employeeId} className="border-b border-border/60 last:border-0">
                                    <td className="px-4 py-3 font-medium text-foreground">{g.name}</td>
                                    <td className="px-4 py-3 text-muted-foreground">
                                      {goalPeriodLabels[g.goalPeriod]}
                                    </td>
                                    <td className="px-4 py-3 tabular-nums">{formatEur(g.goalAmount)}</td>
                                    <td className="px-4 py-3 tabular-nums">{formatEur(g.currentAmount)}</td>
                                    <td className="px-4 py-3 tabular-nums font-medium">{g.percent}%</td>
                                    <td className={`px-4 py-3 font-medium ${goalStatusClass(g.status)}`}>
                                      {t(`business.goalStatus.${g.status}`)}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          }
                        />
                      </>
                    )}
                  </DashboardStableChartSlot>
                </div>
              ) : null}
            </section>
            </FeatureGate>
          </motion.div>

          <motion.div {...blockMotion} transition={{ delay: 0.55 }} className="business-dashboard-block business-dashboard-block--secondary">
            <FeatureGate featureKey="customerFeedback" role="business" enabled={isBusiness}>
              <RecentCustomerFeedbackPanel enabled={isBusiness && sessionValidated} />
            </FeatureGate>
          </motion.div>

        </div>
      </div>
    </div>
  );
});
