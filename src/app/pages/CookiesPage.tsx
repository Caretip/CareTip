import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { BarChart3, Mail, Megaphone, ShieldCheck, SlidersHorizontal, type LucideIcon } from "lucide-react";
import "@/styles/bundles/marketing-pages.css";
import "@/styles/caretip-cookies-page.css";
import { PublicPageShell } from "@/components/public/PublicPageShell";
import {
  CookiesPageHero,
  CookieStatusPill,
  useCookieCategoryStatus,
  type CookieCategoryKey,
} from "@/components/public/cookies/CookiesPageHero";

type CookieSection = { q: string; a: string };

/** Policy sections (staticPages.cookies.sections, same order in EN and DE). */
const CATEGORY_SECTIONS: { key: CookieCategoryKey; index: number; icon: LucideIcon }[] = [
  { key: "essential", index: 2, icon: ShieldCheck },
  { key: "analytics", index: 3, icon: BarChart3 },
  { key: "functional", index: 4, icon: SlidersHorizontal },
  { key: "marketing", index: 5, icon: Megaphone },
];
const POLICY_SECTION_INDEXES = [0, 1, 6, 7, 8, 9];
const EMAIL_RE = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

/** "Essential cookies (always active)" → "Essential cookies" (the badge carries required / optional). */
const stripQualifier = (title: string) => title.replace(/\s*\([^)]*\)\s*$/, "");

function withMailLinks(text: string): ReactNode[] {
  return text.split(EMAIL_RE).map((part, i) =>
    i % 2 === 1 ? (
      <a key={i} href={`mailto:${part}`} className="caretip-cookies-doc__mail">
        {part}
      </a>
    ) : (
      part
    ),
  );
}

/** Body text: lines starting with "•" become a list; other lines become paragraphs. */
function PolicyBody({ text }: { text: string }) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const blocks: ReactNode[] = [];
  let bullets: string[] = [];
  const flush = () => {
    if (bullets.length) {
      blocks.push(
        <ul key={`ul-${blocks.length}`} className="caretip-cookies-doc__list">
          {bullets.map((b) => (
            <li key={b}>{withMailLinks(b)}</li>
          ))}
        </ul>,
      );
      bullets = [];
    }
  };
  for (const line of lines) {
    if (line.startsWith("•")) bullets.push(line.replace(/^•\s*/, ""));
    else {
      flush();
      blocks.push(<p key={`p-${blocks.length}`}>{withMailLinks(line)}</p>);
    }
  }
  flush();
  return <>{blocks}</>;
}

const slug = (index: number) => `cookie-policy-${index + 1}`;

export function CookiesPage() {
  const { t } = useTranslation();
  const { isOn } = useCookieCategoryStatus();

  const sections = useMemo(() => {
    const raw = t("staticPages.cookies.sections", { returnObjects: true });
    const items = Array.isArray(raw) ? raw : [];
    return items.filter(
      (item): item is CookieSection =>
        typeof item === "object" && item !== null && typeof (item as CookieSection).q === "string" && typeof (item as CookieSection).a === "string",
    );
  }, [t]);

  const categories = CATEGORY_SECTIONS.filter((c) => sections[c.index]);
  const categoryLabels = Object.fromEntries(
    CATEGORY_SECTIONS.map((c) => [c.key, sections[c.index] ? stripQualifier(sections[c.index].q) : c.key]),
  ) as Record<CookieCategoryKey, string>;
  const policy = POLICY_SECTION_INDEXES.filter((i) => sections[i]).map((i, n) => ({ ...sections[i], id: slug(n), n: n + 1 }));
  const contactEmail = t("staticPages.cookies.footerContact").match(EMAIL_RE)?.[0] ?? null;

  return (
    <PublicPageShell maxWidth="full" contentClassName="pb-0" className="bg-background">
      <main id="cookies-policy" className="caretip-cookies-page" aria-label={t("staticPages.cookies.title")}>
        <CookiesPageHero categoryLabels={categoryLabels} />

        <section className="caretip-cookies-categories" aria-labelledby="cookies-categories-title">
          <div className="caretip-cookies-shell">
            <div className="caretip-cookies-section-head">
              <h2 id="cookies-categories-title">{t("staticPages.cookies.page.categoriesTitle")}</h2>
              <p>{t("staticPages.cookies.page.categoriesLead")}</p>
            </div>
            <ul className="caretip-cookies-categories__grid">
              {categories.map(({ key, index, icon: Icon }) => (
                <li key={key} className={`caretip-cookies-card caretip-cookies-card--${key}`}>
                  <div className="caretip-cookies-card__top">
                    <span className="caretip-cookies-card__icon" aria-hidden="true">
                      <Icon className="h-5 w-5" />
                    </span>
                    <span className="caretip-cookies-card__badge">
                      {key === "essential" ? t("staticPages.cookies.page.badgeRequired") : t("staticPages.cookies.page.badgeOptional")}
                    </span>
                  </div>
                  <h3 className="caretip-cookies-card__title">{stripQualifier(sections[index].q)}</h3>
                  <p className="caretip-cookies-card__body">{sections[index].a}</p>
                  <div className="caretip-cookies-card__status">
                    <CookieStatusPill category={key} isOn={isOn(key)} />
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section className="caretip-cookies-doc" aria-label={t("staticPages.cookies.contentAria")}>
          <div className="caretip-cookies-shell caretip-cookies-doc__grid">
            <nav className="caretip-cookies-toc" aria-labelledby="cookies-toc-title">
              <p id="cookies-toc-title" className="caretip-cookies-toc__title">
                {t("staticPages.cookies.page.tocTitle")}
              </p>
              <ol>
                {policy.map((s) => (
                  <li key={s.id}>
                    <a href={`#${s.id}`}>
                      <span className="caretip-cookies-toc__num">{String(s.n).padStart(2, "0")}</span>
                      {s.q}
                    </a>
                  </li>
                ))}
              </ol>
            </nav>

            <div className="caretip-cookies-doc__body">
              <h2 className="caretip-cookies-doc__heading">{t("staticPages.cookies.page.policyTitle")}</h2>
              <p className="caretip-cookies-doc__intro">{t("staticPages.cookies.intro")}</p>
              {policy.map((s) => (
                <article key={s.id} id={s.id} className="caretip-cookies-doc__section">
                  <h3>
                    <span className="caretip-cookies-doc__num" aria-hidden="true">
                      {String(s.n).padStart(2, "0")}
                    </span>
                    {s.q}
                  </h3>
                  <div className="caretip-cookies-doc__text">
                    <PolicyBody text={s.a} />
                  </div>
                </article>
              ))}

              <div className="caretip-cookies-contact">
                <div>
                  <p className="caretip-cookies-contact__title">{t("staticPages.cookies.ctaTitle")}</p>
                  <p className="caretip-cookies-contact__body">{t("staticPages.cookies.ctaBody")}</p>
                </div>
                {contactEmail ? (
                  <a className="caretip-cookies-contact__mail" href={`mailto:${contactEmail}`}>
                    <Mail className="h-4 w-4" aria-hidden="true" />
                    {t("staticPages.cookies.page.contactLink")}
                  </a>
                ) : null}
              </div>
            </div>
          </div>
        </section>
      </main>
    </PublicPageShell>
  );
}
