import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { useRequireAuth } from "../../hooks/useRequireAuth";
import { processBillingCheckoutSuccess } from "../../lib/subscriptionActivationNotification";
import { BusinessSubPageShellSkeleton } from "../../components/dashboard/BusinessSubPageShellSkeleton";
import { BusinessProfilePage } from "./BusinessProfilePage";
import {
  BUSINESS_SETTINGS_SECTIONS,
  legacySettingsSectionRedirectTarget,
  parseBusinessSettingsSection,
  type BusinessSettingsSectionId,
} from "../../components/business/settings/businessSettingsSections";
import {
  BUSINESS_SETTINGS_SECTION_ICONS,
  BusinessSettingsSelector,
} from "../../components/business/settings/BusinessSettingsSelector";
import { BusinessSettingsGeneralPanel } from "../../components/business/settings/BusinessSettingsGeneralPanel";
import { BusinessSettingsAppearancePanel } from "../../components/business/settings/BusinessSettingsAppearancePanel";
import { BusinessSettingsSecurityPanel } from "../../components/business/settings/BusinessSettingsSecurityPanel";
import { BusinessSettingsNotificationsPanel } from "../../components/business/settings/BusinessSettingsNotificationsPanel";
import { BusinessSettingsIntegrationsPanel } from "../../components/business/settings/BusinessSettingsIntegrationsPanel";
import { BusinessSettingsPrivacyLegalPanel } from "../../components/business/settings/BusinessSettingsPrivacyLegalPanel";
import { useBusinessSettingsData } from "../../components/business/settings/useBusinessSettingsData";
import { businessUi } from "@/app/components/business/businessDashboardUi";
import { cn } from "@/lib/utils";

/**
 * Business Settings — one page, one selector (2026-12-31 redesign).
 * The sidebar has a single "Settings" link; sections are picked on the page and keep
 * `?section=<id>` URLs, so header / notification / OAuth deep links still land correctly.
 */
export function BusinessSettingsPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { user } = useRequireAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawSection = searchParams.get("section");
  const section = parseBusinessSettingsSection(rawSection);
  const settings = useBusinessSettingsData();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const focusOnChange = useRef(false);

  useEffect(() => {
    const legacy = legacySettingsSectionRedirectTarget(rawSection);
    if (legacy) {
      const billing = searchParams.get("billing");
      const qs = billing ? `?billing=${billing}` : "";
      navigate(`${legacy}${qs}`, { replace: true });
    }
  }, [rawSection, searchParams, navigate]);

  useEffect(() => {
    const billing = searchParams.get("billing");
    if (!billing) return;
    if (billing === "success") {
      void processBillingCheckoutSuccess({
        t,
        sessionId: searchParams.get("session_id"),
      });
    } else if (billing === "canceled") {
      toast.message(t("business.billing.checkoutCanceled"));
    }
    navigate("/dashboard/billing/subscription", { replace: true });
  }, [searchParams, navigate, t]);

  useEffect(() => {
    if (legacySettingsSectionRedirectTarget(rawSection)) return;
    // A Stripe checkout return (?billing=success|canceled) is sent on to Billing by the effect
    // above; rewriting the URL to ?section=general here won the race and left the user on General.
    if (searchParams.get("billing")) return;
    if (searchParams.get("section") === section) return;
    setSearchParams({ section }, { replace: true });
  }, [section, searchParams, setSearchParams, rawSection]);

  // After picking a section, move focus to its heading so keyboard / screen-reader users land in it.
  useEffect(() => {
    if (!focusOnChange.current) return;
    focusOnChange.current = false;
    headingRef.current?.focus({ preventScroll: true });
  }, [section]);

  if (!user || user.role !== "business") {
    return <BusinessSubPageShellSkeleton />;
  }

  const activeMeta = BUSINESS_SETTINGS_SECTIONS.find((s) => s.id === section)!;
  const ActiveIcon = BUSINESS_SETTINGS_SECTION_ICONS[section];

  const attention: Partial<Record<BusinessSettingsSectionId, string>> = {};
  if (!settings.loading && !settings.twoFactorEnabled) {
    attention.security = t("business.settings.twoFactorOffBadge");
  }

  return (
    <main className={cn(businessUi.modulePageShell, "business-settings-page")}>
      <div className={businessUi.modulePageContained}>
        <header className="ct-bs-header">
          <p className="ct-bs-header__eyebrow">{t("business.settings.eyebrow")}</p>
          <h1 className="ct-bs-header__title">{t("dashboardNav.business.settings")}</h1>
          <p className="ct-bs-header__lead">{t("business.settings.pageLead")}</p>
        </header>

        <div className="ct-bs">
          <BusinessSettingsSelector
            active={section}
            attention={attention}
            onSelect={(id) => {
              if (id !== section) focusOnChange.current = true;
            }}
          />

          <section className="ct-bs-content" aria-labelledby="business-settings-section-title">
            <header className="ct-bs-content__head">
              <span className="ct-bs-content__icon" aria-hidden>
                <ActiveIcon className="h-5 w-5" />
              </span>
              <div className="min-w-0">
                <h2
                  id="business-settings-section-title"
                  ref={headingRef}
                  tabIndex={-1}
                  className="ct-bs-content__title"
                >
                  {t(activeMeta.labelKey)}
                </h2>
                <p className="ct-bs-content__lead">{t(activeMeta.descriptionKey)}</p>
              </div>
            </header>

            <div className="ct-bs-content__body" key={section}>
              {section === "general" ? <BusinessSettingsGeneralPanel {...settings} /> : null}
              {section === "appearance" ? <BusinessSettingsAppearancePanel /> : null}
              {section === "business" ? <BusinessProfilePage embedded /> : null}
              {section === "notifications" ? <BusinessSettingsNotificationsPanel {...settings} /> : null}
              {section === "security" ? <BusinessSettingsSecurityPanel {...settings} /> : null}
              {section === "integrations" ? <BusinessSettingsIntegrationsPanel /> : null}
              {section === "privacy-legal" ? <BusinessSettingsPrivacyLegalPanel /> : null}
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}
