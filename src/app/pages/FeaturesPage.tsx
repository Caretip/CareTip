import { useId, useState, type KeyboardEvent } from "react";
import { Link } from "react-router";
import {
  ArrowRight,
  BarChart3,
  BellRing,
  LayoutDashboard,
  MapPin,
  QrCode,
  ShieldCheck,
  Smartphone,
  Users,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import "@/styles/bundles/marketing-pages.css";
import "@/styles/caretip-features-story.css";
import { PublicPageShell } from "@/components/public/PublicPageShell";
import { PublicPageBackLink } from "@/components/public/PublicPageBackLink";
import { publicPagesBrandUi } from "@/components/public/publicPagesBrandUi";
import { usePublicMountProbe } from "@/lib/publicMountProbe";
import { cn } from "@/lib/utils";

/** staticPages.features.f1…f6 — multi-location (f6) is a Pro capability. */
const FEATURES: { n: 1 | 2 | 3 | 4 | 5 | 6; icon: LucideIcon; pro?: boolean }[] = [
  { n: 1, icon: QrCode },
  { n: 2, icon: LayoutDashboard },
  { n: 3, icon: BarChart3 },
  { n: 4, icon: ShieldCheck },
  { n: 5, icon: BellRing },
  { n: 6, icon: MapPin, pro: true },
];

type MomentKey = "qr" | "employee" | "analytics" | "payouts";
const MOMENTS: { key: MomentKey; icon: LucideIcon }[] = [
  { key: "qr", icon: Smartphone },
  { key: "employee", icon: Users },
  { key: "analytics", icon: BarChart3 },
  { key: "payouts", icon: Wallet },
];

function AudienceSwitcher() {
  const { t } = useTranslation();
  const [active, setActive] = useState<MomentKey>("qr");
  const baseId = useId();
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const next = MOMENTS[(index + (e.key === "ArrowRight" ? 1 : MOMENTS.length - 1)) % MOMENTS.length];
    setActive(next.key);
    document.getElementById(`${baseId}-tab-${next.key}`)?.focus();
  };
  const Icon = MOMENTS.find((m) => m.key === active)!.icon;
  const subtitle = t(`staticPages.features.moments.${active}.subtitle`);
  return (
    <div className="caretip-features-audience__switcher">
      <div role="tablist" aria-label={t("staticPages.features.momentsTitle")} className="caretip-features-audience__tabs">
        {MOMENTS.map(({ key, icon: TabIcon }, index) => (
          <button
            key={key}
            id={`${baseId}-tab-${key}`}
            type="button"
            role="tab"
            aria-selected={active === key}
            aria-controls={`${baseId}-panel`}
            tabIndex={active === key ? 0 : -1}
            className={cn("caretip-features-audience__tab", active === key && "is-active")}
            onClick={() => setActive(key)}
            onKeyDown={(e) => onKeyDown(e, index)}
          >
            <TabIcon className="h-4 w-4" aria-hidden="true" />
            {t(`staticPages.features.page.tabs.${key}`)}
          </button>
        ))}
      </div>
      <div id={`${baseId}-panel`} role="tabpanel" aria-labelledby={`${baseId}-tab-${active}`} className="caretip-features-audience__panel">
        <span className="caretip-features-audience__icon" aria-hidden="true">
          <Icon className="h-6 w-6" />
        </span>
        <div>
          <h3>{t(`staticPages.features.moments.${active}.title`)}</h3>
          {subtitle ? <p className="caretip-features-audience__subtitle">{subtitle}</p> : null}
          <p className="caretip-features-audience__body">{t(`staticPages.features.moments.${active}.body`)}</p>
        </div>
      </div>
    </div>
  );
}

/**
 * Features page: centred hero (same scale as Pricing / Contact), the six features as one ordered
 * list beside a sticky intro, an audience switcher, and a light closing card.
 */
export function FeaturesPage() {
  usePublicMountProbe("FeaturesPage");
  const { t } = useTranslation();

  return (
    <PublicPageShell maxWidth="full" contentClassName="pb-0" className="bg-background">
      <main id="features" className="caretip-features-story" aria-label={t("nav.features")}>
        <section className="caretip-features-hero" aria-labelledby="features-hero-title">
          <div className="caretip-features-shell">
            <PublicPageBackLink className="caretip-features-hero__back" />
            <div className="caretip-features-hero__inner">
              <p className="caretip-features-eyebrow">{t("staticPages.features.page.eyebrow")}</p>
              <h1 id="features-hero-title" className="caretip-features-hero__title">
                {t("staticPages.features.title")}
              </h1>
              <p className="caretip-features-hero__subtitle">
                <strong>{t("staticPages.features.subtitleLead")}</strong> {t("staticPages.features.subtitleBody")}
              </p>
              <div className="caretip-features-hero__actions">
                <Link to="/signup" className={publicPagesBrandUi.ctaButtonPrimary}>
                  {t("staticPages.features.ctaButton")}
                  <ArrowRight className="ml-2 h-4 w-4" aria-hidden="true" />
                </Link>
                <Link to="/pricing" className={publicPagesBrandUi.ctaButtonSecondary}>
                  {t("staticPages.features.page.pricingLink")}
                </Link>
              </div>
            </div>
          </div>
        </section>

        <section className="caretip-features-list" aria-labelledby="features-list-title">
          <div className="caretip-features-shell caretip-features-list__grid">
            <div className="caretip-features-head caretip-features-list__intro">
              <h2 id="features-list-title">{t("staticPages.features.page.featuresTitle")}</h2>
              <p>{t("staticPages.features.page.featuresLead")}</p>
            </div>
            <ol className="caretip-features-list__items">
              {FEATURES.map(({ n, icon: Icon, pro }) => (
                <li key={n} className="caretip-features-row">
                  <span className="caretip-features-row__num" aria-hidden="true">
                    {String(n).padStart(2, "0")}
                  </span>
                  <span className="caretip-features-row__icon" aria-hidden="true">
                    <Icon className="h-5 w-5" />
                  </span>
                  <div className="caretip-features-row__copy">
                    <div className="caretip-features-row__head">
                      <h3>{t(`staticPages.features.f${n}Title`)}</h3>
                      <span className="caretip-features-row__tag">{t(`staticPages.features.f${n}Tag`)}</span>
                      {pro ? <span className="caretip-features-row__pro">{t("staticPages.features.page.proBadge")}</span> : null}
                    </div>
                    <p>{t(`staticPages.features.f${n}Desc`)}</p>
                  </div>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section className="caretip-features-audience" aria-labelledby="features-audience-title">
          <div className="caretip-features-shell">
            <div className="caretip-features-head caretip-features-head--center">
              <h2 id="features-audience-title">{t("staticPages.features.momentsTitle")}</h2>
              <p>{t("staticPages.features.momentsSubtitle")}</p>
            </div>
            <AudienceSwitcher />
          </div>
        </section>

        <section className="caretip-features-cta" aria-labelledby="features-cta-title">
          <div className="caretip-features-shell">
            <div className="caretip-features-cta__card">
              <div>
                <h2 id="features-cta-title">{t("staticPages.features.ctaTitle")}</h2>
                <p>{t("staticPages.features.ctaBody")}</p>
              </div>
              <div className="caretip-features-cta__actions">
                <Link to="/signup" className={publicPagesBrandUi.ctaButtonPrimary}>
                  {t("staticPages.features.ctaButton")}
                </Link>
                <Link to="/pricing" className={publicPagesBrandUi.ctaButtonSecondary}>
                  {t("staticPages.features.page.pricingLink")}
                </Link>
              </div>
            </div>
          </div>
        </section>
      </main>
    </PublicPageShell>
  );
}
