import { useCallback, useEffect, useRef, useState } from "react";
import { EmployeePaymentsSectionTabs } from "@/app/components/employee/EmployeePaymentsSectionTabs";
import { useTranslation } from "react-i18next";
import { Landmark } from "lucide-react";
import { EmployeePageHeader } from "../../components/employee/EmployeePageHeader";
import { EmployeePayoutAccountCard } from "../../components/employee/EmployeePayoutAccountCard";
import { EmployeeInstantPayoutCard } from "../../components/employee/EmployeeInstantPayoutCard";
import { EmployeePayoutDashboardMetrics } from "../../components/employee/EmployeePayoutDashboardMetrics";
import { EmployeeReceivingPausedBanner } from "../../components/employee/EmployeeReceivingPausedBanner";
import { EmployeeStripeBankPayoutList } from "../../components/employee/EmployeeStripeBankPayoutList";
import { EmployeeBankPayoutScheduleCard } from "../../components/employee/EmployeeBankPayoutScheduleCard";
import { isEmployeeBusinessDistributionMode } from "../../components/employee/employeePayoutActivityPresentation";
import {
  employeeInstantUiMode,
  employeeInstantVisibleForTipRouting,
} from "../../components/employee/employeeInstantPayoutPresentation";
import { employeeUi } from "../../components/employee/employeeDashboardUi";
import { cn } from "@/lib/utils";
import { payoutWorkspaceRoot } from "../../components/finance/payout/payoutWorkspaceClasses";
import { PayoutWorkspacePanel } from "../../components/finance/payout/PayoutWorkspacePanel";
import { PendingReleaseList } from "../../components/finance/payout/PendingReleaseList";
import { formatEur } from "../../lib/formatEur";
import {
  getEmployeeConnectStatus,
  getEmployeeInstantPayoutEligibility,
  getEmployeePendingReleases,
  getEmployeeProfile,
  type EmployeeInstantPayoutEligibility,
  type EmployeePendingReleases,
} from "../../lib/api";
import { createLatestRequestTracker, isAbortError } from "../../lib/latestRequest";
import { releasesForDisplay } from "../../lib/pendingReleasesView";

/**
 * Payments → Connect. Reading order:
 *   no Stripe account → one onboarding card leads the page;
 *   connected        → balance hero (with Instant), bank payouts, then release dates, schedule and account.
 */
export function EmployeePaymentsConnectPage() {
  const { t } = useTranslation();
  const [receivingPaused, setReceivingPaused] = useState(false);
  const [routingReady, setRoutingReady] = useState(false);
  const [businessDistribution, setBusinessDistribution] = useState(false);
  /** null until known. false = no Stripe account yet: the Connect card leads and the payout schedule
   *  (which the API rejects without an account) is not requested. */
  const [hasConnectAccount, setHasConnectAccount] = useState<boolean | null>(null);
  const [eligibility, setEligibility] = useState<EmployeeInstantPayoutEligibility | null>(null);
  const [metricsLoading, setMetricsLoading] = useState(true);
  const [eligibilityError, setEligibilityError] = useState<string | null>(null);
  /** Release dates load on their own, after the balances, and only when funds are pending. */
  const [releases, setReleases] = useState<EmployeePendingReleases | null>(null);
  const [releasesLoading, setReleasesLoading] = useState(false);
  const eligibilityTracker = useRef(createLatestRequestTracker()).current;
  const releasesTracker = useRef(createLatestRequestTracker()).current;

  const loadReleases = useCallback(async () => {
    const request = releasesTracker.begin();
    setReleasesLoading(true);
    try {
      const next = await getEmployeePendingReleases({ signal: request.signal });
      if (request.isCurrent()) setReleases(next);
    } catch (err) {
      if (request.isCurrent() && !isAbortError(err)) setReleases(null);
    } finally {
      if (request.isCurrent()) setReleasesLoading(false);
    }
  }, [releasesTracker]);

  const reloadEligibility = useCallback(async () => {
    const request = eligibilityTracker.begin();
    setMetricsLoading(true);
    setEligibilityError(null);
    try {
      // Live balances; release dates are not waited for (deferred to loadReleases).
      const next = await getEmployeeInstantPayoutEligibility({ deferReleases: true, signal: request.signal });
      if (!request.isCurrent()) return;
      setEligibility(next);
      if (next.pendingReleasesDeferred) {
        void loadReleases();
      } else {
        releasesTracker.cancel();
        setReleases(null);
        setReleasesLoading(false);
      }
    } catch (err) {
      if (!request.isCurrent() || isAbortError(err)) return;
      setEligibility(null);
      setEligibilityError(t("employee.payouts.instant.loadError"));
    } finally {
      if (request.isCurrent()) setMetricsLoading(false);
    }
  }, [t, eligibilityTracker, loadReleases, releasesTracker]);

  useEffect(
    () => () => {
      eligibilityTracker.cancel();
      releasesTracker.cancel();
    },
    [eligibilityTracker, releasesTracker],
  );

  const load = useCallback(() => {
    void getEmployeeProfile({ silent: true })
      .then((p) => {
        setReceivingPaused(p.receivingPaused === true);
      })
      .catch(() => undefined);
    void getEmployeeConnectStatus()
      .then((s) => {
        setBusinessDistribution(isEmployeeBusinessDistributionMode(s.employeeTipPayoutMode));
        setHasConnectAccount(s.hasAccount);
        setRoutingReady(true);
      })
      .catch(() => {
        setBusinessDistribution(false);
        setHasConnectAccount(null);
        setRoutingReady(true);
      });
    void reloadEligibility();
  }, [reloadEligibility]);

  useEffect(() => {
    load();
  }, [load]);

  const noAccount = hasConnectAccount === false;
  // The Instant zone is part of the hero only when it will show something; an empty tinted column would
  // read as a broken layout.
  const instantInHero =
    routingReady &&
    !businessDistribution &&
    (metricsLoading || eligibilityError != null || employeeInstantVisibleForTipRouting(false, employeeInstantUiMode(eligibility)));
  const instantStandalone =
    routingReady &&
    businessDistribution &&
    employeeInstantVisibleForTipRouting(true, employeeInstantUiMode(eligibility));
  const instantCard = (layout: "hero" | "panel") => (
    <EmployeeInstantPayoutCard
      businessDistribution={businessDistribution}
      routingReady={routingReady}
      layout={layout}
      sharedEligibility={eligibility}
      sharedLoading={metricsLoading}
      sharedError={eligibilityError}
      onSharedReload={reloadEligibility}
      onSharedEligibilityChange={setEligibility}
    />
  );
  const pendingCents = eligibility?.pendingCents ?? 0;
  const showReleases =
    !metricsLoading &&
    !businessDistribution &&
    eligibility?.connected === true &&
    eligibility.balancesRetrieved === true &&
    pendingCents > 0;
  const last4 = eligibility?.destinationLast4 ?? null;
  const releaseView = eligibility ? releasesForDisplay(eligibility, releases) : { releases: null, complete: false };

  return (
    <div className={cn(employeeUi.page, "employee-payments-connect-page")}>
      <div className={cn(employeeUi.pageInner, payoutWorkspaceRoot, "mx-auto max-w-6xl space-y-5 sm:space-y-6")}>
        <EmployeePaymentsSectionTabs />
        <EmployeePageHeader
          kicker={t("dashboardNav.employee.payments")}
          title={t("employee.payouts.title")}
          description={t("employee.payouts.connectSubtitle")}
          backAriaLabel={t("employee.payouts.backAria")}
          backVariant="subtle"
        />
        <EmployeeReceivingPausedBanner receivingPaused={receivingPaused} onReactivated={load} />

        {noAccount ? (
          // No Stripe account yet: the one useful action leads, in both routing modes.
          <EmployeePayoutAccountCard
            businessDistribution={businessDistribution}
            last4={last4}
            destinationKind={eligibility?.destinationKind ?? null}
            layout="hero"
          />
        ) : (
          <EmployeePayoutDashboardMetrics
            eligibility={eligibility}
            loading={metricsLoading || !routingReady}
            businessDistribution={businessDistribution}
            connectCtaOnPage
            action={instantInHero ? instantCard("hero") : undefined}
            footer={
              last4 ? (
                <span className="caretip-payout-chip">
                  <span className="caretip-payout-chip__icon" aria-hidden>
                    <Landmark className="size-3.5" strokeWidth={2} />
                  </span>
                  {eligibility?.destinationKind === "card"
                    ? t("employee.payouts.dashboard.methodCard")
                    : t("employee.payouts.dashboard.methodBank")}
                  <span className="caretip-payout-chip__digits">•••• {last4}</span>
                </span>
              ) : null
            }
          />
        )}

        {noAccount ? null : (
          <div className="caretip-payout-layout min-w-0">
            <div className="min-w-0 space-y-5">
              {instantStandalone ? instantCard("panel") : null}
              <EmployeeStripeBankPayoutList variant="panel" take={8} />
            </div>
            <div className="caretip-payout-rail caretip-payout-rail--split">
              {showReleases && eligibility ? (
                <PayoutWorkspacePanel paddingClassName="p-5 sm:px-6" aria-labelledby="employee-payout-releases-heading">
                  <div className="caretip-payout-rail-card__head">
                    <h2 id="employee-payout-releases-heading" className="caretip-payout-section-title">
                      {t("payouts.pendingReleases.title")}
                    </h2>
                    <span className="caretip-payout-rail-card__figure">{formatEur(pendingCents / 100)}</span>
                  </div>
                  <PendingReleaseList
                    releases={releaseView.releases}
                    complete={releaseView.complete}
                    loading={releasesLoading}
                    pendingCents={pendingCents}
                    currency={eligibility.currency || "eur"}
                    showTitle={false}
                  />
                </PayoutWorkspacePanel>
              ) : null}
              {!businessDistribution && hasConnectAccount === true ? <EmployeeBankPayoutScheduleCard /> : null}
              <EmployeePayoutAccountCard
                businessDistribution={businessDistribution}
                last4={last4}
                destinationKind={eligibility?.destinationKind ?? null}
                layout="rail"
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
