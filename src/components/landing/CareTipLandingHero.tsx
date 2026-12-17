import { Link } from "react-router";
import { memo, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { UserPlus } from "lucide-react";

import { landingCopyVisible, landingUi } from "@/components/landing/landingUi";
import { LandingHeroAnimatedWord } from "@/components/landing/LandingHeroAnimatedWord";
import { LandingHeroStoryShowcase } from "@/components/landing/LandingHeroStoryShowcase";
import { LandingCopySentences } from "@/components/landing/LandingCopySentences";
import { AnimatedHeading } from "@/components/ui/AnimatedHeading";
import { useLandingHeroBootHandoff } from "@/app/lib/landingHeroBootHandoff";
import { useMediaQuery } from "@/hooks/use-media-query";
import { cn } from "@/lib/utils";

export type CareTipLandingHeroProps = {
  id?: string;
  imageAlt: string;
  /** Locale marker for hero shell styling. */
  isDe?: boolean;
  className?: string;
};

/** Full-bleed hospitality hero — crossfading images, dark overlay, layered copy. */
export const CareTipLandingHero = memo(function CareTipLandingHero({
  id,
  imageAlt,
  isDe = false,
  className,
}: CareTipLandingHeroProps) {
  const { t, i18n } = useTranslation();
  const sectionRef = useRef<HTMLElement>(null);
  const [activeFrameKey, setActiveFrameKey] = useState("wyc");

  useLandingHeroBootHandoff(sectionRef);

  const heroRotatingWords = useMemo(() => {
    const raw = t("landing.showcase.heroRotatingWords", { returnObjects: true });
    if (Array.isArray(raw) && raw.every((w) => typeof w === "string")) {
      return raw as string[];
    }
    const fallback = t("landing.showcase.heroTitleLine2Emphasis");
    return fallback ? [fallback] : [];
  }, [t, i18n.language]);

  const heroDescription = t("landing.showcase.description");
  const heroDescriptionMobile = t("landing.showcase.descriptionMobile");
  const platformLead = t("landing.showcase.platformLead");
  const heroHeadline = t("landing.showcase.heroHeadline");
  const heroHeadlineMobile = t("landing.showcase.heroHeadlineMobile");
  const isMobileHeadline = useMediaQuery("(max-width: 767px)");
  const isCompactHeroCta = useMediaQuery("(max-width: 1023px)");
  const primaryCtaLabel = t("landing.showcase.primaryCta");
  const primaryCtaMobile = t("landing.showcase.primaryCtaMobile");
  const activePrimaryCta =
    isCompactHeroCta && landingCopyVisible(primaryCtaMobile) ? primaryCtaMobile : primaryCtaLabel;
  // The four short lines ("Mehr Trinkgeld / für dein Team. / Null Aufwand / für dein Business.") read as two
  // balanced pairs in both languages at every width. The longer desktop lines wrapped again in the column
  // and stranded words ("für dein", a trailing "for"), so the four-line structure is used everywhere.
  const activeHeadline = landingCopyVisible(heroHeadlineMobile) ? heroHeadlineMobile : heroHeadline;

  const activeDescription =
    isMobileHeadline && landingCopyVisible(heroDescriptionMobile)
      ? heroDescriptionMobile
      : heroDescription;
  const mobileDescriptionLines =
    isMobileHeadline && activeDescription.includes("\n")
      ? activeDescription
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
      : null;
  const heroHeadlineHighlight = t("landing.showcase.heroHeadlineHighlight");
  const heroBrandTagline = t("landing.showcase.heroTagline");
  const heroHeadlineHighlights = useMemo(() => {
    const heroHeadlineHighlightsRaw = t("landing.showcase.heroHeadlineHighlights", {
      returnObjects: true,
    });
    if (
      Array.isArray(heroHeadlineHighlightsRaw) &&
      heroHeadlineHighlightsRaw.every((word) => typeof word === "string")
    ) {
      return heroHeadlineHighlightsRaw as string[];
    }
    return heroHeadlineHighlight ? [heroHeadlineHighlight] : [];
  }, [t, i18n.language, heroHeadlineHighlight]);
  const useStaticHeadline = landingCopyVisible(heroHeadline);
  const headlineMode = useStaticHeadline ? "static" : "composed";
  const normalizeHeroSupportingCopy = (text: string) => text.replace(/\s+/g, " ").trim();
  const supportingCopyDuplicatesPlatformLead =
    landingCopyVisible(platformLead) &&
    landingCopyVisible(activeDescription) &&
    normalizeHeroSupportingCopy(activeDescription) === normalizeHeroSupportingCopy(platformLead);
  const usesMobileDescription =
    isMobileHeadline && landingCopyVisible(heroDescriptionMobile);
  const showSupportingCopy =
    landingCopyVisible(activeDescription) &&
    (!supportingCopyDuplicatesPlatformLead || usesMobileDescription);
  const showPlatformLead = landingCopyVisible(platformLead) && !usesMobileDescription;

  return (
    <section
      ref={sectionRef}
      id={id}
      data-hero-art={isDe ? "de" : "en"}
      className={cn(
        "caretip-hero-section caretip-hero-section--full-bg caretip-hero-section--fullbleed-dark relative isolate w-full min-w-0 overflow-hidden",
        "scroll-mt-[80px]",
        landingUi.heroSectionCinematic,
        className,
      )}
      data-hero-slide={activeFrameKey}
    >
      <div className="caretip-hero-visual-band">
        <div className="caretip-hero-bg-layer" aria-hidden>
          <LandingHeroStoryShowcase
            alt={imageAlt}
            variant="background"
            onActiveFrameChange={setActiveFrameKey}
          />
        </div>
        <div className="caretip-hero-bg-overlay caretip-hero-bg-overlay--dark" aria-hidden />
      </div>

      <div className="caretip-hero-full-bg-inner relative z-[3] w-full">
        <div className="caretip-hero-full-bg-content caretip-hero-copy caretip-hero-copy-block">
          {landingCopyVisible(heroBrandTagline) ? (
            <p className={cn(landingUi.heroTagline, "caretip-hero-split-reveal")} data-hero-brand-tagline="">
              <span className={landingUi.heroTaglineAccent} aria-hidden />
              <span className={landingUi.heroTaglineText}>{heroBrandTagline}</span>
            </p>
          ) : null}

          <h1
            className={cn(
              landingUi.heroHeadline,
              "mt-0 caretip-hero-split-reveal caretip-hero-split-reveal--1",
            )}
            data-hero-headline-mode={headlineMode}
          >
            {useStaticHeadline ? (
              activeHeadline.includes("\n") ? (
                activeHeadline.split("\n").map((line, index) => (
                  <span
                    key={`hero-line-${index}`}
                    className={cn(
                      landingUi.heroHeadlineLine,
                      "caretip-hero-headline-line--controlled",
                      index === 0 && "caretip-hero-headline-line--static",
                    )}
                  >
                    <AnimatedHeading
                      text={line}
                      highlight={heroHeadlineHighlights}
                      highlightClassName={landingUi.heroHeadlineEmphasis}
                      playOnMount
                    />
                  </span>
                ))
              ) : (
                <span
                  className={cn(
                    landingUi.heroHeadlineLine,
                    "caretip-hero-headline-line--static",
                    "caretip-hero-headline-line--controlled",
                  )}
                >
                  <AnimatedHeading
                    text={activeHeadline}
                    highlight={heroHeadlineHighlights}
                    highlightClassName={landingUi.heroHeadlineEmphasis}
                    playOnMount
                  />
                </span>
              )
            ) : (
              <>
                <span className={landingUi.heroHeadlineLine}>
                  {t("landing.showcase.heroTitlePrefix")}
                  {t("landing.showcase.heroTitleEmphasis") ? (
                    <span className={landingUi.heroHeadlineEmphasis}>
                      {t("landing.showcase.heroTitleEmphasis")}
                    </span>
                  ) : null}
                  {t("landing.showcase.heroTitleSuffix")}
                </span>
                {heroRotatingWords.length > 0 || t("landing.showcase.heroTitleLine2Emphasis") ? (
                  <span className={cn(landingUi.heroHeadlineLine, "caretip-hero-headline-line--rotating")}>
                    <span className="caretip-hero-headline-rotating-stack">
                      {t("landing.showcase.heroTitleLine2Prefix") ? (
                        <span className="caretip-hero-headline-rotating-prefix">
                          {t("landing.showcase.heroTitleLine2Prefix")}
                        </span>
                      ) : null}
                      <span className="caretip-hero-headline-rotating-emphasis-line">
                        <LandingHeroAnimatedWord
                          words={heroRotatingWords}
                          className={landingUi.heroHeadlineEmphasis}
                        />
                      </span>
                      {t("landing.showcase.heroTitleLine2Suffix") ? (
                        <span className="caretip-hero-headline-rotating-suffix">
                          {t("landing.showcase.heroTitleLine2Suffix")}
                        </span>
                      ) : null}
                    </span>
                  </span>
                ) : t("landing.showcase.heroTitleLine2") ? (
                  <span className={landingUi.heroHeadlineLine}>
                    {t("landing.showcase.heroTitleLine2")}
                  </span>
                ) : null}
                {t("landing.showcase.heroTitleLine3") ? (
                  <span className={landingUi.heroHeadlineLine}>
                    {t("landing.showcase.heroTitleLine3")}
                  </span>
                ) : null}
              </>
            )}
          </h1>

          {showPlatformLead ? (
            <p
              className={cn(
                landingUi.heroSubtitle,
                "caretip-hero-platform-lead caretip-hero-split-reveal caretip-hero-split-reveal--2 m-0 max-w-2xl text-pretty",
              )}
            >
              {platformLead}
            </p>
          ) : null}

          {showSupportingCopy ? (
            mobileDescriptionLines ? (
              <div
                className={cn(
                  landingUi.heroSubtitle,
                  "caretip-hero-subtitle caretip-hero-description-block caretip-hero-description-block--mobile-lines caretip-hero-split-reveal caretip-hero-split-reveal--2",
                )}
              >
                {mobileDescriptionLines.map((line, index) => (
                  <p key={`${index}-${line}`} className="caretip-hero-description-line m-0">
                    {line}
                  </p>
                ))}
              </div>
            ) : (
              <LandingCopySentences
                text={activeDescription}
                layout="paragraphs"
                className={cn(
                  landingUi.heroSubtitle,
                  "caretip-hero-subtitle caretip-hero-description-block caretip-hero-split-reveal caretip-hero-split-reveal--2",
                )}
                sentenceClassName="caretip-hero-description-line m-0"
              />
            )
          ) : null}

          <div
            className={cn(
              landingUi.heroCtaRow,
              "caretip-hero-cta-cluster caretip-hero-split-reveal caretip-hero-split-reveal--3",
            )}
          >
            <div className={landingUi.heroCtaUnitPrimary}>
              <Link
                to="/signup"
                className={landingUi.heroCtaPrimary}
                aria-label={activePrimaryCta}
              >
                {activePrimaryCta}
              </Link>
            </div>
            <div className={landingUi.heroCtaUnitSecondary}>
              <Link to="/join" className={landingUi.heroCtaJoin}>
                <UserPlus className="h-4 w-4 shrink-0" aria-hidden="true" />
                {t("landing.showcase.secondaryCta")}
              </Link>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
});
