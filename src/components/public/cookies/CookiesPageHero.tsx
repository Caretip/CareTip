import { useTranslation } from "react-i18next";
import { PublicPageBackLink } from "@/components/public/PublicPageBackLink";
import { publicPagesBrandUi } from "@/components/public/publicPagesBrandUi";
import { useCookieConsent } from "@/app/context/CookieConsentContext";
import { cn } from "@/lib/utils";

export type CookieCategoryKey = "essential" | "analytics" | "functional" | "marketing";
export const COOKIE_CATEGORY_KEYS: readonly CookieCategoryKey[] = ["essential", "analytics", "functional", "marketing"];

/** Status of one category for the visitor: essential is always on; the rest follow their saved choice. */
export function useCookieCategoryStatus() {
  const { consent } = useCookieConsent();
  return {
    consent,
    isOn: (key: CookieCategoryKey) => key === "essential" || Boolean(consent?.[key]),
  };
}

export function CookieStatusPill({ category, isOn }: { category: CookieCategoryKey; isOn: boolean }) {
  const { t } = useTranslation();
  const label =
    category === "essential"
      ? t("staticPages.cookies.page.statusAlways")
      : isOn
        ? t("staticPages.cookies.page.statusOn")
        : t("staticPages.cookies.page.statusOff");
  return (
    <span className={cn("caretip-cookies-pill", isOn ? "caretip-cookies-pill--on" : "caretip-cookies-pill--off")}>
      <span className="caretip-cookies-pill__dot" aria-hidden="true" />
      {label}
    </span>
  );
}

/**
 * Cookie policy hero: left-aligned title block with a live panel of the visitor's own consent
 * (deliberately unlike the centred FAQ hero).
 */
export function CookiesPageHero({ categoryLabels }: { categoryLabels: Record<CookieCategoryKey, string> }) {
  const { t, i18n } = useTranslation();
  const { openSettings, rejectNonEssential } = useCookieConsent();
  const { consent, isOn } = useCookieCategoryStatus();
  const savedDate = consent?.consentDate ? new Date(consent.consentDate) : null;
  const savedLabel =
    savedDate && !Number.isNaN(savedDate.getTime())
      ? t("staticPages.cookies.page.choicesSaved", {
          date: savedDate.toLocaleDateString(i18n.language?.startsWith("de") ? "de-DE" : "en-GB", { dateStyle: "long" }),
        })
      : null;

  return (
    <section className="caretip-cookies-hero" aria-labelledby="cookies-hero-title">
      <div className="caretip-cookies-shell">
        <PublicPageBackLink className="caretip-cookies-hero__back" />
        <div className="caretip-cookies-hero__grid">
          <div className="caretip-cookies-hero__copy">
            <p className="caretip-cookies-hero__eyebrow">{t("staticPages.cookies.pageEyebrow")}</p>
            <h1 id="cookies-hero-title" className="caretip-cookies-hero__title">
              {t("staticPages.cookies.pageTitle")}
            </h1>
            <p className="caretip-cookies-hero__subtitle">{t("staticPages.cookies.pageSubtitle")}</p>
            <p className="caretip-cookies-hero__updated">
              {t("staticPages.cookies.footerLastLabel")}{" "}
              <span>{t("staticPages.cookies.footerLastDate")}</span>
            </p>
          </div>

          <aside className="caretip-cookies-panel" aria-labelledby="cookies-choices-title">
            <h2 id="cookies-choices-title" className="caretip-cookies-panel__title">
              {t("staticPages.cookies.page.choicesTitle")}
            </h2>
            <p className="caretip-cookies-panel__note">{savedLabel ?? t("staticPages.cookies.page.choicesNone")}</p>
            <ul className="caretip-cookies-panel__list">
              {COOKIE_CATEGORY_KEYS.map((key) => (
                <li key={key} className="caretip-cookies-panel__row">
                  <span className="caretip-cookies-panel__label">{categoryLabels[key]}</span>
                  <CookieStatusPill category={key} isOn={isOn(key)} />
                </li>
              ))}
            </ul>
            <div className="caretip-cookies-panel__actions">
              <button type="button" className={publicPagesBrandUi.ctaButtonPrimary} onClick={openSettings}>
                {t("staticPages.cookies.manageButton")}
              </button>
              <button type="button" className="caretip-cookies-panel__link" onClick={rejectNonEssential}>
                {t("staticPages.cookies.page.rejectButton")}
              </button>
            </div>
          </aside>
        </div>
      </div>
    </section>
  );
}
