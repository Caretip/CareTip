import { useCallback, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useStaleExternalStripeStateReset } from "@/app/hooks/useStaleExternalStripeStateReset";
import { ArrowRight, Check } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { toUserFriendlyMessage } from "@/app/lib/errorMessages";
import { useBillingStatus } from "@/app/hooks/useBillingStatus";
import { BILLING_SUBSCRIPTION_PATH } from "@/app/lib/activateCareTipNavigation";
import { StripeHandoffLabel } from "@/app/components/payments/StripeHandoffLabel";
import { performExternalStripeRedirect } from "@/app/lib/externalStripeRedirect";
import { useMerchantCheckoutLegalGate } from "@/app/components/legal/useMerchantCheckoutLegalGate";
import { cn } from "@/lib/utils";

const PRO_UPGRADE_FEATURE_KEYS = [
  "business.dashboard.proUpgrade.features.advancedAnalytics",
  "business.dashboard.proUpgrade.features.customerFeedback",
  "business.dashboard.proUpgrade.features.employeeGoals",
  "business.dashboard.proUpgrade.features.csvExports",
  "business.dashboard.proUpgrade.features.branding",
  "business.dashboard.proUpgrade.features.multiLocation",
] as const;

type ProUpgradeCardProps = {
  className?: string;
};

/** Dashboard-level Pro promotion — one card instead of multiple large upgrade blocks. */
export function ProUpgradeCard({ className }: ProUpgradeCardProps) {
  const { t } = useTranslation();
  const { data: billing } = useBillingStatus();
  const [searchParams] = useSearchParams();
  const [checkoutBusy, setCheckoutBusy] = useState(false);
  const resetCheckoutBusy = useCallback(() => setCheckoutBusy(false), []);
  useStaleExternalStripeStateReset({ onReset: resetCheckoutBusy, billingReturn: searchParams });
  const { LegalGate, canProceed, startCheckout } = useMerchantCheckoutLegalGate();

  const trialEligible = Boolean(
    billing?.trialEligible && billing.billingEnabled && billing.stripeConfigured,
  );
  const canCheckout = Boolean(billing?.billingEnabled && billing.stripeConfigured);

  async function startProCheckout(includeTrial: boolean) {
    if (!canProceed) {
      toast.error(t("auth.merchantLegalAcceptance.requiredError"));
      return;
    }
    setCheckoutBusy(true);
    try {
      const session = await startCheckout({
        planKey: "premium",
        billingCycle: billing?.billingCycle ?? "monthly",
        includeTrial,
        checkoutFlow: "billing",
      });
      const redirect = performExternalStripeRedirect(session.url, "checkout", undefined, {
        presentation: "inline",
        onStalled: () => {
          setCheckoutBusy(false);
          toast.error(t("business.billing.checkoutStalled"));
        },
      });
      if (!redirect.ok) {
        toast.error(t("business.billing.checkoutNoUrl"));
        setCheckoutBusy(false);
      }
    } catch (err) {
      toast.error(toUserFriendlyMessage(err) || t("business.billing.checkoutError"));
      setCheckoutBusy(false);
    }
  }

  return (
    <section
      className={cn("pro-upgrade-card", className)}
      aria-labelledby="pro-upgrade-card-title"
    >
      <div className="pro-upgrade-card__inner">
        <h2 id="pro-upgrade-card-title" className="pro-upgrade-card__title">
          {t("business.dashboard.proUpgrade.title")}
        </h2>
        <p className="pro-upgrade-card__subtitle">{t("business.dashboard.proUpgrade.subtitle")}</p>

        <ul className="pro-upgrade-card__features" aria-label={t("subscription.locked.includesAria")}>
          {PRO_UPGRADE_FEATURE_KEYS.map((key) => (
            <li key={key} className="pro-upgrade-card__feature">
              <Check className="pro-upgrade-card__check" aria-hidden />
              <span>{t(key)}</span>
            </li>
          ))}
        </ul>

        <div className="pro-upgrade-card__actions">
          {LegalGate}
          {trialEligible ? (
            <>
              <button
                type="button"
                disabled={checkoutBusy || !canProceed}
                onClick={() => void startProCheckout(true)}
                className="pro-upgrade-card__cta pro-upgrade-card__cta--primary"
                aria-busy={checkoutBusy || undefined}
              >
                {checkoutBusy ? <StripeHandoffLabel /> : t("business.billing.trialFlow.promoCta")}
              </button>
              <p className="pro-upgrade-card__trial-note text-center text-[11px] leading-snug text-muted-foreground">
                {t("business.billing.trialPaymentNote")}
              </p>
            </>
          ) : canCheckout ? (
            <button
              type="button"
              disabled={checkoutBusy || !canProceed}
              onClick={() => void startProCheckout(false)}
              className="pro-upgrade-card__cta pro-upgrade-card__cta--primary"
              aria-busy={checkoutBusy || undefined}
            >
              {checkoutBusy ? <StripeHandoffLabel /> : t("subscription.upgrade.upgradeToPremium")}
            </button>
          ) : (
            <Link to={BILLING_SUBSCRIPTION_PATH} className="pro-upgrade-card__cta pro-upgrade-card__cta--primary">
              {t("subscription.upgrade.upgradeToPremium")}
            </Link>
          )}

          <Link to={BILLING_SUBSCRIPTION_PATH} className="pro-upgrade-card__cta pro-upgrade-card__cta--secondary">
            <span className="pro-upgrade-card__cta-text">{t("business.dashboard.proUpgrade.learnMore")}</span>
            <ArrowRight className="pro-upgrade-card__cta-icon" aria-hidden />
          </Link>
        </div>
      </div>
    </section>
  );
}
