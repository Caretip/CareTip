import { Link, useSearchParams } from "react-router";
import { ArrowRight, Lock, Mail, Minus, Plus, Rocket, Search, Wallet, type LucideIcon } from "lucide-react";
import { Trans, useTranslation } from "react-i18next";
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import "@/styles/bundles/marketing-pages.css";
import "@/styles/caretip-faq-help.css";
import { PublicPageShell } from "@/components/public/PublicPageShell";
import { PublicPageBackLink } from "@/components/public/PublicPageBackLink";
import { publicPagesBrandUi } from "@/components/public/publicPagesBrandUi";
import { landingHeadlineBreakComponents } from "@/components/landing/landingRichText";
import { cn } from "@/lib/utils";

const SUPPORT_EMAIL = "support@caretip.de";

type TopicKey = "security" | "start" | "payouts";
type Filter = "all" | TopicKey;

/** staticPages.faq.items index → topic (same order in EN and DE). Later items fall into "payouts". */
const TOPICS: { key: TopicKey; icon: LucideIcon; indexes: number[] }[] = [
  { key: "security", icon: Lock, indexes: [0, 1, 2, 3] },
  { key: "start", icon: Rocket, indexes: [4, 5, 6, 7] },
  { key: "payouts", icon: Wallet, indexes: [8, 9, 10, 11] },
];
const topicOf = (index: number): TopicKey => TOPICS.find((t) => t.indexes.includes(index))?.key ?? "payouts";

type RawFaqItem = { q: string; qBefore?: string; qBold?: string; a?: string; aLead?: string; aBody?: string };
type FaqEntry = { id: string; topic: TopicKey; question: string; questionContent?: ReactNode; answer: string; answerContent?: ReactNode };

function FaqQuestion({ entry, open, onToggle }: { entry: FaqEntry; open: boolean; onToggle: () => void }) {
  const panelId = useId();
  return (
    <li className={cn("caretip-faq-help-q", open && "caretip-faq-help-q--open")}>
      <h3 className="caretip-faq-help-q__heading">
        <button type="button" aria-expanded={open} aria-controls={panelId} onClick={onToggle} className="caretip-faq-help-q__button">
          <span className="caretip-faq-help-q__text">{entry.questionContent ?? entry.question}</span>
          <span className="caretip-faq-help-q__toggle" aria-hidden="true">
            {open ? <Minus className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
          </span>
        </button>
      </h3>
      <div id={panelId} role="region" hidden={!open} className="caretip-faq-help-q__answer">
        {entry.answerContent ?? entry.answer.split("\n\n").map((para, i) => <p key={i}>{para}</p>)}
      </div>
    </li>
  );
}

/**
 * FAQ as a help centre: search-first hero, topic filter, grouped questions, support band.
 * (Distinct from the cookie policy page and the features page.)
 */
export function FAQPage() {
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const qFromUrl = searchParams.get("q") ?? "";
  const [searchQuery, setSearchQuery] = useState(qFromUrl);
  const [filter, setFilter] = useState<Filter>("all");
  const [open, setOpen] = useState<Set<string>>(() => new Set(["faq-0"]));

  useEffect(() => {
    setSearchQuery(qFromUrl);
  }, [qFromUrl]);

  const entries = useMemo<FaqEntry[]>(() => {
    const raw = t("staticPages.faq.items", { returnObjects: true });
    const items = (Array.isArray(raw) ? raw : []).filter(
      (item): item is RawFaqItem => typeof item === "object" && item !== null && typeof (item as RawFaqItem).q === "string",
    );
    return items.map((item, index) => {
      const questionContent =
        item.qBefore && item.qBold ? (
          <>
            {item.qBefore}
            <strong className="font-bold">{item.qBold}</strong>
          </>
        ) : undefined;
      const lead = item.aLead && item.aBody;
      return {
        id: `faq-${index}`,
        topic: topicOf(index),
        question: item.q,
        questionContent,
        answer: lead ? `${item.aLead} ${item.aBody}` : (item.a ?? ""),
        answerContent: lead ? (
          <p>
            <strong className="font-semibold text-foreground">{item.aLead}</strong> {item.aBody}
          </p>
        ) : undefined,
      };
    });
  }, [t]);

  const query = searchQuery.trim().toLowerCase();
  const visible = useMemo(
    () =>
      entries.filter(
        (e) =>
          (query ? true : filter === "all" || e.topic === filter) &&
          (!query || e.question.toLowerCase().includes(query) || e.answer.toLowerCase().includes(query)),
      ),
    [entries, filter, query],
  );
  const countFor = (key: Filter) => (key === "all" ? entries.length : entries.filter((e) => e.topic === key).length);

  const setQuery = (v: string) => {
    setSearchQuery(v);
    const trimmed = v.trim();
    if (trimmed) setSearchParams({ q: trimmed }, { replace: true });
    else setSearchParams({}, { replace: true });
  };
  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const pickTopic = (key: Filter) => {
    setFilter(key);
    if (searchQuery) setQuery("");
  };

  const groups = TOPICS.map((topic) => ({ ...topic, items: visible.filter((e) => e.topic === topic.key) })).filter(
    (g) => g.items.length > 0,
  );

  return (
    <PublicPageShell maxWidth="full" contentClassName="pb-0" className="bg-background">
      <main id="faq" className="caretip-faq-help" aria-label={t("staticPages.faq.pageTitle")}>
        <section className="caretip-faq-help-hero" aria-labelledby="faq-hero-title">
          <div className="caretip-faq-help-shell">
            <PublicPageBackLink className="caretip-faq-help-hero__back" />
            <p className="caretip-faq-help-hero__eyebrow">{t("staticPages.faq.pageEyebrow")}</p>
            <h1 id="faq-hero-title" className="caretip-faq-help-hero__title">
              <Trans i18nKey="staticPages.faq.pageTitle" components={landingHeadlineBreakComponents} />
            </h1>
            <p className="caretip-faq-help-hero__subtitle">{t("staticPages.faq.pageSubtitle")}</p>
            <div className="caretip-faq-help-search">
              <Search className="caretip-faq-help-search__icon" aria-hidden="true" />
              <input
                id="faq-search"
                type="search"
                value={searchQuery}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("faq.searchPlaceholder")}
                autoComplete="off"
                aria-label={t("faq.searchAria")}
                className="caretip-faq-help-search__input"
              />
            </div>
            <ul className="caretip-faq-help-hero__chips" aria-label={t("staticPages.faq.help.topicsTitle")}>
              {TOPICS.map(({ key, icon: Icon }) => (
                <li key={key}>
                  <button type="button" className="caretip-faq-help-chip" onClick={() => pickTopic(key)}>
                    <Icon className="h-4 w-4" aria-hidden="true" />
                    {t(`staticPages.faq.help.${key}.title`)}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section className="caretip-faq-help-body" aria-label={t("faq.searchAria")}>
          <div className="caretip-faq-help-shell caretip-faq-help-body__grid">
            <nav className="caretip-faq-help-topics" aria-labelledby="faq-topics-title">
              <p id="faq-topics-title" className="caretip-faq-help-topics__title">
                {t("staticPages.faq.help.topicsTitle")}
              </p>
              <ul>
                {(["all", ...TOPICS.map((tp) => tp.key)] as Filter[]).map((key) => {
                  const active = !query && filter === key;
                  return (
                    <li key={key}>
                      <button
                        type="button"
                        aria-pressed={active}
                        className={cn("caretip-faq-help-topic", active && "caretip-faq-help-topic--active")}
                        onClick={() => pickTopic(key)}
                      >
                        <span className="caretip-faq-help-topic__name">
                          {key === "all" ? t("staticPages.faq.help.all") : t(`staticPages.faq.help.${key}.title`)}
                        </span>
                        <span className="caretip-faq-help-topic__count">{countFor(key)}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </nav>

            <div className="caretip-faq-help-results">
              {query ? (
                <p className="caretip-faq-help-results__summary" role="status">
                  {t("staticPages.faq.help.results", { count: visible.length, query: searchQuery.trim() })}
                </p>
              ) : null}
              {visible.length === 0 ? (
                <p className="caretip-faq-help-empty">
                  {t("faq.noMatch")}{" "}
                  <button type="button" className="caretip-faq-help-empty__clear" onClick={() => setQuery("")}>
                    {t("faq.clearSearch")}
                  </button>
                </p>
              ) : (
                groups.map(({ key, icon: Icon, items }) => (
                  <section key={key} className="caretip-faq-help-group" aria-labelledby={`faq-topic-${key}`}>
                    <header className="caretip-faq-help-group__head">
                      <span className="caretip-faq-help-group__icon" aria-hidden="true">
                        <Icon className="h-5 w-5" />
                      </span>
                      <div>
                        <h2 id={`faq-topic-${key}`}>{t(`staticPages.faq.help.${key}.title`)}</h2>
                        <p>
                          {t(`staticPages.faq.help.${key}.desc`)} ·{" "}
                          {t("staticPages.faq.help.count", { count: items.length })}
                        </p>
                      </div>
                    </header>
                    <ul className="caretip-faq-help-group__list">
                      {items.map((entry) => (
                        <FaqQuestion key={entry.id} entry={entry} open={open.has(entry.id) || Boolean(query)} onToggle={() => toggle(entry.id)} />
                      ))}
                    </ul>
                  </section>
                ))
              )}
            </div>
          </div>
        </section>

        <section className="caretip-faq-help-support" aria-labelledby="faq-cta-title">
          <div className="caretip-faq-help-shell caretip-faq-help-support__inner">
            <div>
              <h2 id="faq-cta-title">{t("staticPages.faq.ctaTitle")}</h2>
              <p>{t("staticPages.faq.ctaBody")}</p>
            </div>
            <div className="caretip-faq-help-support__actions">
              <Link to="/contact" className={publicPagesBrandUi.ctaButtonPrimary}>
                {t("staticPages.faq.ctaButton")}
                <ArrowRight className="ml-2 h-4 w-4" aria-hidden="true" />
              </Link>
              <a href={`mailto:${SUPPORT_EMAIL}`} className="caretip-faq-help-support__mail">
                <Mail className="h-4 w-4" aria-hidden="true" />
                {t("staticPages.faq.help.emailSupport")}
              </a>
            </div>
          </div>
        </section>
      </main>
    </PublicPageShell>
  );
}
