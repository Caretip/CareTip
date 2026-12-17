import type { ReactNode } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { Landmark } from "lucide-react";
import type { EmployeeInstantPayoutEligibility } from "../../lib/api";
import { formatEur } from "../../lib/formatEur";
import { cn } from "@/lib/utils";
import { Button } from "../ui/button";
import { caretipBtnPrimary } from "@/lib/caretipButtonSystem";
import { EMPLOYEE_PAYMENTS_CONNECT_HREF } from "./employeeDashboardNav";
import { employeePayoutMetricsMode } from "./employeePayoutMetricsPresentation";
import { PayoutBalanceHero, PayoutBalanceHeroSkeleton } from "../finance/payout/PayoutBalanceHero";

const INSTANT_KPI_HIDDEN_REASONS = new Set([
  "not_connected",
  "stripe_not_configured",
  "business_closed",
  "payouts_disabled",
  "country_unsupported",
]);

/**
 * Balance hero for Payments → Connect: available balance first, pending and Instant as supporting
 * figures, and the Instant action (passed in as `action`) beside it.
 */
export function EmployeePayoutDashboardMetrics({
  eligibility,
  loading,
  businessDistribution = false,
  /** When true, Connect CTA is on this page’s account card — avoid duplicate primary CTA. */
  connectCtaOnPage = true,
  action,
  footer,
}: {
  eligibility: EmployeeInstantPayoutEligibility | null;
  loading: boolean;
  businessDistribution?: boolean;
  connectCtaOnPage?: boolean;
  action?: ReactNode;
  footer?: ReactNode;
}) {
  const { t } = useTranslation();
  const connected = eligibility == null ? null : eligibility.connected === true;
  const mode = employeePayoutMetricsMode({
    loading,
    businessDistribution,
    connected: connected === true ? true : connected === false ? false : null,
  });

  if (mode === "hidden") return null;

  if (mode === "loading") {
    return <PayoutBalanceHeroSkeleton withAction={!businessDistribution} />;
  }

  if (mode === "setup") {
    // The account card on this page is the onboarding hero and carries the one Connect action.
    if (connectCtaOnPage) return null;
    return (
      <section className="caretip-payout-panel caretip-payout-onboard" aria-labelledby="employee-payout-balance-setup-heading">
        <div className="min-w-0">
          <span className="caretip-payout-onboard__icon" aria-hidden>
            <Landmark className="size-5" strokeWidth={1.9} />
          </span>
          <h2 id="employee-payout-balance-setup-heading" className="caretip-payout-onboard__title">
            {t("employee.payouts.dashboard.setupTitle")}
          </h2>
          <p className="caretip-payout-onboard__body">{t("employee.payouts.dashboard.setupBody")}</p>
        </div>
        <div className="caretip-payout-onboard__steps">
          <p className="text-sm leading-snug text-muted-foreground">{t("employee.payouts.dashboard.setupAfter")}</p>
          <Button asChild className={cn(caretipBtnPrimary, "h-auto min-h-11 w-full whitespace-normal")}>
            <Link to={EMPLOYEE_PAYMENTS_CONNECT_HREF}>{t("employee.payouts.connectCta")}</Link>
          </Button>
        </div>
      </section>
    );
  }

  const unavailable = !loading && !eligibility;
  const balancesOk = Boolean(eligibility?.connected && eligibility.balancesRetrieved === true);
  const instantOk =
    balancesOk && eligibility != null && !INSTANT_KPI_HIDDEN_REASONS.has(eligibility.reason);

  const money = (cents: number) => formatEur(cents / 100);
  const dash = (ok: boolean, cents: number) => {
    if (loading) return "—";
    if (unavailable || !ok) return "—";
    return money(cents);
  };

  return (
    <PayoutBalanceHero
      headingId="employee-payout-balance-heading"
      eyebrow={t("employee.payouts.dashboard.kpiAvailable")}
      amount={dash(balancesOk, eligibility?.availableCents ?? 0)}
      hint={
        unavailable || !balancesOk
          ? t("employee.payouts.dashboard.kpiUnavailable")
          : t("employee.payouts.dashboard.kpiAvailableHint")
      }
      stats={[
        {
          label: t("employee.payouts.dashboard.kpiPending"),
          value: dash(balancesOk, eligibility?.pendingCents ?? 0),
        },
        // The Instant figure lives in the action zone when there is one; otherwise it is a supporting stat.
        ...(action
          ? []
          : [
              {
                label: t("employee.payouts.dashboard.kpiInstant"),
                value: dash(instantOk, eligibility?.instantAvailableNetCents ?? 0),
                hint: t("employee.payouts.dashboard.kpiInstantHint"),
              },
            ]),
      ]}
      footer={footer}
      action={action}
    />
  );
}
