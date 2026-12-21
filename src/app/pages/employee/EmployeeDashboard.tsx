import { motion } from "motion/react";
import { dashboardBlockMotion } from "@/lib/motionPerf";
import { lazy, useState, useEffect, useMemo, useCallback, memo } from "react";
import type { ImgHTMLAttributes } from "react";
import { useLocation, useNavigate } from "react-router";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { translateChartWeekdayLabel } from "@/lib/chartAxisLabels";
import { useRegisterPagePaintReady } from "../../lib/globalAppLoading";
import { useExtendGlobalLoaderUntilReady } from "../../lib/useExtendGlobalLoaderUntilReady";
import {
  useDashboardPageFullyLoaded,
  useDashboardRenderProbe,
} from "../../hooks/useDashboardRuntimeProfile";
import { resolveAppLoadingContextMessage } from "../../lib/appLoadingContexts";
import { runWithViewportScrollPreserved } from "../../lib/dashboardScrollStability";
import { toUserFriendlyMessage } from "../../lib/errorMessages";
import { logClientError } from "../../lib/clientLog";
import { QrCode, Loader2 } from "lucide-react";
import { DashboardChartsIdleMount } from "../../components/dashboard/DashboardChartsIdleMount";
import { EmployeeDashboardEarningsChartFallback } from "./EmployeeDashboardEarningsChartFallback";

const EmployeeDashboardEarningsChart = lazy(() =>
  import("./EmployeeDashboardEarningsChart").then((mod) => ({
    default: mod.EmployeeDashboardEarningsChart,
  })),
);
import { useRequireAuth } from "../../hooks/useRequireAuth";
import { useEmployeeEntitlementsContext } from "../../contexts/EmployeeEntitlementsContext";
import { useSubscriptionEntitlements } from "../../hooks/useSubscriptionEntitlements";
import { DashboardRealtimeStatusStrip } from "../../components/dashboard/DashboardRealtimeStatusStrip";
import { DashboardRefreshIndicator } from "../../components/dashboard/DashboardRefreshIndicator";
import { EmployeeDashboardRealtimeSync } from "../../components/employee/EmployeeDashboardRealtimeSync";
import { getEmployeeProfile, ensureEmployeeSlug, peekEmployeeProfileCache, peekEmployeeProfileSession, clearEmployeeProfileClientCache, type EmployeeSelfAssignment } from "../../lib/api";
import { writeEmployeeAssignmentSnapshot } from "../../lib/employeePageSessionCache";
import { EmployeeWorkLocationCard } from "../../components/employee/EmployeeWorkLocationCard";
import { useEmployeeDashboardAnalytics } from "../../hooks/useEmployeeDashboardAnalytics";
import { useEmployeeAccountSummary } from "../../hooks/useEmployeeAccountSummary";
import { EmployeeDashboardMetricsGrid } from "../../components/employee/EmployeeDashboardMetricsGrid";
import { DashboardAnalyticsPeriodToggle } from "../../components/dashboard/DashboardAnalyticsPeriodToggle";
import { dashboardWorkspaceUi } from "../../components/dashboard/dashboardWorkspaceUi";
import { EmployeeStripeConnectPrompt } from "../../components/employee/EmployeeStripeConnectPrompt";
import { EmployeeQRCodeModal } from "../../components/employee/EmployeeQRCodeModal";
import employeeHeroImage from "../../../../images/employee-hero.webp";
import { MarketingPicture } from "@/lib/marketingPicture";
import { cn } from "@/lib/utils";
import { DashboardHero } from "@/components/ui/dashboard-hero";
import { PremiumPageHero } from "../../components/premium/PremiumPageHero";
import { Button } from "@/components/ui/button";
import { EmployeeHeroFinancialPanel } from "../../components/employee/EmployeeHeroFinancialPanel";
import { computeEmployeeTipStreakDays } from "../../lib/employeeFormat";
import { employeeUi } from "../../components/employee/employeeDashboardUi";
import {
  dashboardFormalGreetingBadgeClassName,
  formatDashboardFormalGreeting,
} from "../../lib/dashboardFormalGreeting";
import { EmployeeReceivingPausedBanner } from "../../components/employee/EmployeeReceivingPausedBanner";
import {
  devMockEmployeeAccountSummary,
  devMockEmployeeChartSeries,
  devMockEmployeeGoalBundle,
  devMockEmployeeRating,
  devMockEmployeeSummary,
  shouldUseEmployeeDashboardDevDemo,
} from "../../lib/devAnalyticsMocks";
import { isEntitlementsSessionPrimed } from "../../lib/subscriptionEntitlementFastPath";
import { isWalkthroughDemoEmployee } from "../../lib/walkthroughDemo";

type AnalyticsTimeframe = "today" | "week" | "month";

export const EmployeeDashboard = memo(function EmployeeDashboard() {
  const { t, i18n } = useTranslation();
  const { user, authHydrated, sessionValidated, authReady, updateUser } = useRequireAuth();
  useRegisterPagePaintReady("employee-dashboard-paint");
  const location = useLocation();
  const navigate = useNavigate();

  const dashboardEnabled = user?.role === "employee" && authReady;

  const employeeEntitlements = useEmployeeEntitlementsContext();
  const fallbackEntitlements = useSubscriptionEntitlements({
    enabled: dashboardEnabled && employeeEntitlements == null,
    role: dashboardEnabled ? "employee" : null,
  });
  const { ready: entitlementsReady } = employeeEntitlements ?? fallbackEntitlements;
  // Employee self-analytics are always available (the backend no longer checks the employer's plan).
  const advancedAnalyticsEnabled = true;

  const dashboardDataReady =
    dashboardEnabled &&
    sessionValidated &&
    (entitlementsReady || isEntitlementsSessionPrimed());

  const {
    analyticsTimeframe,
    setAnalyticsTimeframe,
    displayPayload,
    displayPayloadOrLatest,
    displayMetrics,
    valuesMatchAnalyticsPeriod,
    isMetricsInitialLoad,
    isAnalyticsInitialLoad,
    isPeriodRefreshing: analyticsPeriodRefreshing,
    isPeriodSyncing,
    isMetricsSettled,
    hasVisibleMetrics,
    isAnalyticsSettled,
    hasPeriodActivity,
    metricsRefreshLastUpdatedAt,
    analyticsTimeframeLoading,
    showMetricsSkeleton,
    hasMetricsData,
    error: analyticsError,
    refreshQuiet: refreshDashboardQuiet,
    ensureChartAnalyticsLoaded,
    applyLiveTip,
    dataRevision,
  } = useEmployeeDashboardAnalytics(
    dashboardDataReady,
    user?.employeeId,
    sessionValidated,
    advancedAnalyticsEnabled,
  );

  const {
    displayAccount: heroAccountSnapshot,
    loading: heroAccountLoading,
    isRevalidating: heroAccountRefreshing,
    loadFailed: heroAccountLoadFailed,
    refetchLive: retryHeroAccount,
  } = useEmployeeAccountSummary(dashboardDataReady);

  const showMetricsLoading = showMetricsSkeleton;

  const [error, setError] = useState<string | null>(null);
  /** `undefined` = not loaded yet; `null` = no slug in DB */
  const [staffSlug, setStaffSlug] = useState<string | null | undefined>(
    () => peekEmployeeProfileSession()?.slug ?? peekEmployeeProfileCache()?.slug,
  );
  /** Public venue slug from `/api/employees/me` for canonical tip URLs */
  const [employeeBusinessSlug, setEmployeeBusinessSlug] = useState<string | null | undefined>(
    () => peekEmployeeProfileSession()?.businessSlug ?? peekEmployeeProfileCache()?.businessSlug,
  );
  /** Employee row id from `/api/employees/me` - must match QR `Employee.id`, not auth `User.id` */
  const [employeeRecordId, setEmployeeRecordId] = useState<string | null>(
    () => peekEmployeeProfileSession()?.id ?? peekEmployeeProfileCache()?.id ?? null,
  );
  const [qrModalOpen, setQrModalOpen] = useState(false);
  const [generatingSlug, setGeneratingSlug] = useState(false);
  const [receivingPaused, setReceivingPaused] = useState(
    () => peekEmployeeProfileSession()?.receivingPaused === true || peekEmployeeProfileCache()?.receivingPaused === true,
  );
  const [workLocation, setWorkLocation] = useState<EmployeeSelfAssignment | undefined>(
    () => peekEmployeeProfileSession()?.assignment ?? peekEmployeeProfileCache()?.assignment,
  );
  const [workLocationStatus, setWorkLocationStatus] = useState<"loading" | "ready" | "error">(() =>
    peekEmployeeProfileSession() || peekEmployeeProfileCache() ? "ready" : "loading",
  );

  useEffect(() => {
    if (!authHydrated || !sessionValidated || !user || user.role !== "employee") return;
    const applyProfile = (p: {
      slug?: string | null;
      businessSlug?: string | null;
      id: string;
      avatar?: string | null;
      name?: string;
      assignment?: EmployeeSelfAssignment;
      receivingPaused?: boolean;
    }) => {
      setStaffSlug(p.slug ?? null);
      setEmployeeBusinessSlug(p.businessSlug ?? null);
      setEmployeeRecordId(p.id);
      setReceivingPaused(p.receivingPaused === true);
      updateUser({ avatar: p.avatar ?? undefined, name: p.name });
      if (p.assignment) {
        setWorkLocation(p.assignment);
        setWorkLocationStatus("ready");
        if (user.id) writeEmployeeAssignmentSnapshot(user.id, p.assignment);
      }
    };
    const cached = peekEmployeeProfileSession() ?? peekEmployeeProfileCache();
    if (cached) {
      applyProfile(cached);
    }
    let cancelled = false;
    const loadProfile = async () => {
      try {
        const p = await getEmployeeProfile();
        if (cancelled) return;
        applyProfile(p);
      } catch {
        if (cancelled) return;
        if (!cached) {
          setStaffSlug(null);
          setEmployeeBusinessSlug(null);
          setEmployeeRecordId(null);
          setWorkLocationStatus("error");
        }
      }
    };
    void loadProfile();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- profile load is independent of analytics period
  }, [authHydrated, sessionValidated, user?.id, user?.role, updateUser]);

  useEffect(() => {
    if (analyticsError) setError(analyticsError);
  }, [analyticsError]);

  const heroPayload = displayPayloadOrLatest ?? displayPayload;

  const heroAccountReady =
    heroPayload != null &&
    (typeof heroPayload.employeeEarningsEur === "number" ||
      typeof heroPayload.grossTipsEur === "number" ||
      typeof heroPayload.totalEarningsEur === "number" ||
      typeof heroPayload.periodAmountEur === "number");

  const useDevDemo = shouldUseEmployeeDashboardDevDemo({
    isDev: import.meta.env.DEV,
    isWalkthroughDemoAccount: isWalkthroughDemoEmployee(user),
    hasError: Boolean(error),
    accountSummaryLoaded: heroAccountReady,
    accountSummaryLoading: isMetricsInitialLoad,
    analyticsLoading: showMetricsLoading,
    totalEarningsEur: heroPayload?.totalEarningsEur ?? 0,
    totalSupporters: heroPayload?.totalSupporters ?? 0,
  });

  const devGoalBundle = useDevDemo ? devMockEmployeeGoalBundle() : null;
  const devPeriodSummary = useDevDemo ? devMockEmployeeSummary(analyticsTimeframe) : null;

  const heroAccountFromSnapshot =
    heroAccountSnapshot != null &&
    (typeof heroAccountSnapshot.employeeEarningsEur === "number" ||
      typeof heroAccountSnapshot.grossTipsEur === "number" ||
      typeof heroAccountSnapshot.totalEarningsEur === "number");

  const displayAccountSummary = useDevDemo
    ? { ...devMockEmployeeAccountSummary(), loaded: true }
    : heroAccountFromSnapshot
      ? {
          grossTipsEur:
            heroAccountSnapshot.grossTipsEur ?? heroAccountSnapshot.totalEarningsEur ?? 0,
          employeeEarningsEur: heroAccountSnapshot.employeeEarningsEur ?? 0,
          paidToStripeEur:
            heroAccountSnapshot.paidToStripeEur ?? heroAccountSnapshot.paidOutEur ?? 0,
          pendingReleaseEur: heroAccountSnapshot.pendingReleaseEur ?? 0,
          totalEarningsEur:
            heroAccountSnapshot.grossTipsEur ?? heroAccountSnapshot.totalEarningsEur ?? 0,
          totalSupporters: heroAccountSnapshot.totalSupporters ?? 0,
          hasCareTipManagedTips: heroAccountSnapshot.hasCareTipManagedTips,
          hasBusinessManagedTips: heroAccountSnapshot.hasBusinessManagedTips,
          businessHeldEur: heroAccountSnapshot.businessHeldEur,
          loaded: true,
        }
      : heroAccountReady && heroPayload
        ? {
            grossTipsEur:
              heroPayload.grossTipsEur ?? heroPayload.totalEarningsEur ?? 0,
            employeeEarningsEur: heroPayload.employeeEarningsEur ?? 0,
            paidToStripeEur: heroPayload.paidToStripeEur ?? heroPayload.paidOutEur ?? 0,
            pendingReleaseEur: heroPayload.pendingReleaseEur ?? 0,
            totalEarningsEur:
              heroPayload.grossTipsEur ?? heroPayload.totalEarningsEur ?? 0,
            totalSupporters: heroPayload.totalSupporters ?? 0,
            hasCareTipManagedTips: heroPayload.hasCareTipManagedTips,
            hasBusinessManagedTips: heroPayload.hasBusinessManagedTips,
            businessHeldEur: heroPayload.businessHeldEur,
            loaded: true,
          }
        : {
            grossTipsEur: 0,
            employeeEarningsEur: 0,
            paidToStripeEur: 0,
            pendingReleaseEur: 0,
            totalEarningsEur: 0,
            totalSupporters: 0,
            hasCareTipManagedTips: undefined as boolean | undefined,
            hasBusinessManagedTips: undefined as boolean | undefined,
            businessHeldEur: undefined as number | undefined,
            loaded: false,
          };

  const showHeroMetricsLoading =
    !useDevDemo && !displayAccountSummary.loaded && heroAccountLoading;

  const globalLoaderCoversBoot = useExtendGlobalLoaderUntilReady(
    "employee-dashboard-metrics-boot",
    false,
    resolveAppLoadingContextMessage("dashboard", t),
  );
  const showHeroMetricsSkeleton = showHeroMetricsLoading && !globalLoaderCoversBoot;

  useDashboardRenderProbe("employee:EmployeeDashboard");
  useDashboardPageFullyLoaded(
    "employee",
    useDevDemo || (displayAccountSummary.loaded && !heroAccountLoading),
  );

  const kpiUsable = useDevDemo || displayAccountSummary.loaded || !showHeroMetricsLoading;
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

  const chartPayload = displayPayload ?? displayPayloadOrLatest;
  const displayChartSeries = useDevDemo
    ? devMockEmployeeChartSeries(analyticsTimeframe)
    : (chartPayload?.chartSeries ?? []);
  const displayGoalProgress =
    devGoalBundle?.goal ?? displayPayload?.goalProgress ?? displayMetrics?.goalProgress ?? null;
  const businessTimezone = chartPayload?.businessTimezone ?? null;

  const periodMetrics = useMemo(() => {
    const periodTipCount =
      devPeriodSummary?.tips ?? displayMetrics?.periodTipCount ?? 0;
    const periodAmountEur =
      devPeriodSummary?.amount ?? displayMetrics?.periodAmountEur ?? 0;
    const rating = useDevDemo
      ? devMockEmployeeRating()
      : (displayPayload?.averageRating ?? displayMetrics?.averageRating ?? null);
    const ratingCount = useDevDemo
      ? 12
      : (displayPayload?.ratingCount ?? displayMetrics?.ratingCount ?? 0);
    const goalCurrent = displayGoalProgress != null ? displayGoalProgress.currentAmount : null;
    const goalTarget = displayGoalProgress != null ? displayGoalProgress.goalAmount : null;
    const goalPct =
      displayGoalProgress != null
        ? displayGoalProgress.goalAmount > 0
          ? displayGoalProgress.percent ?? 0
          : 0
        : null;
    const tipStreakDays = useDevDemo
      ? 3
      : computeEmployeeTipStreakDays(displayPayload?.tips ?? []);
    return { periodTipCount, periodAmountEur, goalPct, goalCurrent, goalTarget, rating, ratingCount, tipStreakDays };
  }, [
    devPeriodSummary,
    displayMetrics,
    useDevDemo,
    displayGoalProgress,
    displayPayload?.averageRating,
    displayPayload?.ratingCount,
    displayPayload?.tips,
    displayMetrics?.averageRating,
    displayMetrics?.ratingCount,
  ]);

  const chartData = useMemo(() => {
    return displayChartSeries.map((p) => ({
      time: analyticsTimeframe === "week" ? translateChartWeekdayLabel(p.label, t) : p.label,
      amount: p.amount,
    }));
  }, [displayChartSeries, analyticsTimeframe, t, i18n.resolvedLanguage]);

  const analyticsPeriodLabel = (tf: AnalyticsTimeframe) => {
    if (tf === "today") return t("employee.period.today");
    if (tf === "week") return t("employee.period.week");
    return t("employee.period.month");
  };

  const valuesMatchPeriod = useDevDemo || valuesMatchAnalyticsPeriod;

  const periodMetricsLoading = showMetricsSkeleton;
  const showChartLoading = isAnalyticsInitialLoad;
  const metricsSettledForPeriod = isMetricsSettled;
  const periodRefreshingLabel = t("dashboard.refresh.updating");

  const slugLoading = staffSlug === undefined;
  const hasSlug = Boolean(staffSlug);
  const qrEmployeeId = user?.employeeId ?? employeeRecordId ?? null;

  const handleQrQuickAction = useCallback(async () => {
    if (!authHydrated || !sessionValidated) return;
    if (slugLoading || generatingSlug) return;
    if (!hasSlug) {
      setGeneratingSlug(true);
      try {
        const p = await ensureEmployeeSlug();
        const s = p.slug;
        setStaffSlug(s ?? null);
        setEmployeeBusinessSlug(p.businessSlug ?? null);
        if (s) {
          setQrModalOpen(true);
        } else {
          toast.error(t("employee.dashboard.toastLinkFail"));
        }
      } catch (e) {
        logClientError("EmployeeDashboard", e);
        toast.error(toUserFriendlyMessage(e, { audience: "employee" }));
      } finally {
        setGeneratingSlug(false);
      }
      return;
    }
    setQrModalOpen(true);
  }, [
    authHydrated,
    sessionValidated,
    slugLoading,
    generatingSlug,
    hasSlug,
    t,
  ]);

  useEffect(() => {
    if (!sessionValidated || user?.role !== "employee") return;
    const params = new URLSearchParams(location.search);
    if (params.get("qr") !== "1") return;
    void handleQrQuickAction();
    params.delete("qr");
    const next = params.toString();
    navigate(next ? `${location.pathname}?${next}` : location.pathname, { replace: true });
  }, [location.pathname, location.search, navigate, sessionValidated, user?.role, handleQrQuickAction]);

  if (!user) {
    return null;
  }

  if (error && !heroPayload && showMetricsLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background p-4">
        <div className="text-center">
          <p className="mb-2 text-sm font-medium text-destructive">{error}</p>
          <button
            onClick={() => window.location.reload()}
            className="text-primary hover:underline text-sm"
          >
            {t("dashboard.tryAgain")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={cn(employeeUi.page, "overflow-x-hidden")}>
      <EmployeeDashboardRealtimeSync
        enabled={user?.role === "employee"}
        employeeId={user?.employeeId}
        dashboardDataReady={dashboardDataReady}
        refreshDashboardQuiet={refreshDashboardQuiet}
        applyLiveTip={applyLiveTip}
      />
      <div className={employeeUi.pageInner}>
        <EmployeeReceivingPausedBanner
          receivingPaused={receivingPaused}
          onReactivated={() => {
            clearEmployeeProfileClientCache();
            void getEmployeeProfile().then((p) => {
              setReceivingPaused(p.receivingPaused === true);
              if (p.assignment) {
                setWorkLocation(p.assignment);
                setWorkLocationStatus("ready");
                if (user?.id) writeEmployeeAssignmentSnapshot(user.id, p.assignment);
              }
            });
          }}
        />
        <PremiumPageHero personality="overview" className="employee-dashboard-hero mb-4 sm:mb-5 lg:mb-4">
        <DashboardHero
          stackHeroOnMobile
          hideTabs
          actionsPlacement="belowText"
          mobileAlign="left"
          className="employee-hero-dashboard-root !mb-0"
          cardClassName="employee-hero-shell border-0 bg-transparent shadow-none lg:rounded-none lg:border-0 lg:bg-transparent lg:shadow-none"
          badgeClassName={cn(
            "employee-hero-badge normal-case border-transparent bg-transparent px-0 py-0 text-[11px] max-lg:text-[12px] font-medium tracking-normal shadow-none",
            dashboardFormalGreetingBadgeClassName,
          )}
          titleClassName="employee-hero-title max-lg:!leading-[1.08] lg:!leading-[1.12] tracking-tight max-lg:mx-0 max-lg:max-w-[22ch] max-lg:!text-[1.5625rem] max-lg:text-left lg:max-w-[30ch] lg:!text-[2rem] lg:text-left xl:max-w-[34ch] xl:!text-[2.125rem]"
          descriptionClassName="employee-hero-description !line-clamp-2 max-w-[34ch] leading-relaxed text-muted-foreground/85 max-lg:mx-0 max-lg:mb-0 max-lg:text-left lg:max-w-[38ch] xl:max-w-[42ch]"
          textColumnClassName="employee-hero-text-column lg:py-0.5 xl:pr-4"
          badge={formatDashboardFormalGreeting(t, user.name, undefined, { firstNameOnly: true })}
          title={`${t("employee.hero.headlineLine1")} ${t("employee.hero.headlineLine2")}`}
          description={t("employee.hero.sub")}
          image={
            <motion.div
              initial={motionReady ? { opacity: 0, y: 8 } : false}
              animate={{ opacity: 1, y: 0 }}
              transition={motionReady ? { duration: 0.45, ease: "easeOut" } : { duration: 0 }}
              className="employee-hero-visual relative mx-auto flex w-full max-w-full flex-col items-center justify-center touch-manipulation lg:justify-self-stretch"
            >
              <div className="employee-hero-illustration-card relative mx-auto w-full max-w-full min-h-0 overflow-hidden">
                <MarketingPicture
                  src={employeeHeroImage}
                  alt=""
                  width={640}
                  height={480}
                  className="employee-hero-illustration relative z-[1] block h-full w-full object-cover object-center"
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
              className="employee-hero-cta-block"
              initial={motionReady ? { opacity: 0, y: 6 } : false}
              animate={{ opacity: 1, y: 0 }}
              transition={
                motionReady ? { duration: 0.4, delay: 0.08, ease: "easeOut" } : { duration: 0 }
              }
            >
              <EmployeeHeroFinancialPanel
                className="dashboard-hero-financial-panel"
                loading={showHeroMetricsSkeleton}
                refreshing={heroAccountRefreshing || analyticsPeriodRefreshing}
                onRetry={heroAccountLoadFailed ? retryHeroAccount : undefined}
                metrics={
                  displayAccountSummary.loaded
                    ? {
                        grossTipsEur: displayAccountSummary.grossTipsEur,
                        paidToYouEur: displayAccountSummary.paidToStripeEur,
                        heldByCareTipEur: displayAccountSummary.pendingReleaseEur,
                        hasCareTipManagedTips:
                          "hasCareTipManagedTips" in displayAccountSummary
                            ? displayAccountSummary.hasCareTipManagedTips
                            : undefined,
                        hasBusinessManagedTips:
                          "hasBusinessManagedTips" in displayAccountSummary
                            ? displayAccountSummary.hasBusinessManagedTips
                            : undefined,
                        heldByWorkplaceEur:
                          "businessHeldEur" in displayAccountSummary
                            ? displayAccountSummary.businessHeldEur
                            : undefined,
                      }
                    : null
                }
              />
              <div className="employee-qr-signature">
                {/* One row, two equal halves: "My QR" and where guests tip you. */}
                <div className="employee-hero-pair">
                <div className="employee-hero-cta-row employee-qr-signature__row">
                <Button
                  type="button"
                  onClick={() => void handleQrQuickAction()}
                  disabled={slugLoading || generatingSlug}
                  className={cn(employeeUi.btnPrimary, employeeUi.heroCtaBtn, "dashboard-hero-action employee-hero-cta-btn")}
                >
                  {generatingSlug ? (
                    <>
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                      {t("employee.hero.generating")}
                    </>
                  ) : (
                    <>
                      <QrCode className="h-4 w-4 shrink-0" />
                      {t("employee.hero.myQr")}
                    </>
                  )}
                </Button>
                </div>
                <EmployeeWorkLocationCard
                  assignment={workLocation}
                  loading={workLocationStatus === "loading"}
                  loadFailed={workLocationStatus === "error"}
                />
                </div>
              </div>
            </motion.div>
          }
        />
        </PremiumPageHero>
      </div>

      <div className={cn(employeeUi.pageInner, "employee-dashboard-body !pt-1 sm:!pt-2")}>
        <section
          className={cn(
            "employee-dashboard-analytics-intro mb-1",
            (periodMetricsLoading || analyticsPeriodRefreshing) &&
              "employee-dashboard-analytics-intro--loading",
          )}
          aria-labelledby="employee-analytics-period-heading"
          aria-busy={periodMetricsLoading || analyticsPeriodRefreshing || undefined}
        >
          <h2
            id="employee-analytics-period-heading"
            className={dashboardWorkspaceUi.sectionTitle}
          >
            {t("employee.dashboard.analyticsSectionTitle")}
          </h2>
          <div className="employee-dashboard-analytics-intro__toolbar">
            <DashboardAnalyticsPeriodToggle
              className={employeeUi.periodToggle}
              ariaLabel={t("employee.dashboard.analyticsPeriodAria")}
              value={analyticsTimeframe}
              onChange={(period) => {
                runWithViewportScrollPreserved(() => setAnalyticsTimeframe(period));
              }}
              options={(["today", "week", "month"] as const).map((period) => ({
                id: period,
                label:
                  period === "today"
                    ? t("employee.earnings_today")
                    : period === "week"
                      ? t("employee.earnings_week")
                      : t("employee.earnings_month"),
                loading: analyticsTimeframeLoading === period,
              }))}
            />
            <div className="employee-dashboard-analytics-intro__meta">
              <DashboardRefreshIndicator
                className="employee-analytics-freshness"
                isRefreshing={isPeriodSyncing}
                lastUpdatedAt={metricsRefreshLastUpdatedAt}
                refreshFailed={Boolean(analyticsError && hasVisibleMetrics)}
              />
              <DashboardRealtimeStatusStrip
                role="employee"
                isPeriodSyncing={isPeriodSyncing}
                isMetricsSettled={isMetricsSettled}
                hasPeriodActivity={hasPeriodActivity}
                hasVisibleMetrics={hasVisibleMetrics}
                statsLoadFailed={analyticsError}
              />
            </div>
          </div>
        </section>

        <div className={cn(employeeUi.section, "employee-dashboard-section employee-period-performance pb-6 pt-1")}>
          <EmployeeStripeConnectPrompt
            density="compact"
            className="employee-dashboard-fix-prompt"
          />

          <motion.div
            {...blockMotion}
            className={cn(
              "dashboard-swr-swap",
              analyticsPeriodRefreshing && "dashboard-swr-swap--revalidating",
            )}
            initial={false}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.22, ease: "easeOut" }}
          >
            <EmployeeDashboardMetricsGrid
              loading={periodMetricsLoading}
              isPeriodRefreshing={analyticsPeriodRefreshing}
              refreshingLabel={periodRefreshingLabel}
              metricsSettledForPeriod={metricsSettledForPeriod}
              metrics={periodMetrics}
              kpiReady={kpiUsable}
            />
          </motion.div>

          {/* Employees' own analytics are not tied to the employer's plan: no lock, no upgrade prompt. */}
          <div className="employee-dashboard-charts-band">
          <DashboardChartsIdleMount
            whenVisible
            onReady={ensureChartAnalyticsLoaded}
            mountSignal={`${analyticsTimeframe}-${dataRevision}`}
            fallback={<EmployeeDashboardEarningsChartFallback />}
          >
            <EmployeeDashboardEarningsChart
              showChartLoading={showChartLoading}
              chartData={chartData}
              analyticsPeriodRefreshing={analyticsPeriodRefreshing}
              chartRenderKey={`${analyticsTimeframe}-${dataRevision}-${chartData.length}`}
            />
          </DashboardChartsIdleMount>
          </div>

        </div>
      </div>

      {qrEmployeeId && user.role === "employee" && (
        <EmployeeQRCodeModal
          open={qrModalOpen}
          onOpenChange={setQrModalOpen}
          employeeId={qrEmployeeId}
          employeeName={user.name ?? t("employee.dashboard.modalStaffFallback")}
          businessSlug={employeeBusinessSlug ?? undefined}
          employeeSlug={typeof staffSlug === "string" ? staffSlug : undefined}
        />
      )}
    </div>
  );
});
