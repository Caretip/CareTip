import { useTranslation } from "react-i18next";
import { PublicPageBackLink } from "@/components/public/PublicPageBackLink";
import aboutHeroJpg from "../../../../images/about-hero-cities.jpg";
import aboutHeroWebp from "../../../../images/about-hero-cities.webp";
import aboutHeroAvif from "../../../../images/about-hero-cities.avif";

/**
 * About hero — full-bleed photo (Berlin + London, the "two cities" of the founders' story) under the
 * same editorial scrim as the landing hero: dark behind the copy, falling away across the image.
 * The story's eyebrow and headline open the page here; the story section below continues with the
 * founders' text. The photo is decorative (the headline carries the meaning), so it has empty alt.
 */
export function AboutPageHero() {
  const { t } = useTranslation();

  return (
    <header className="caretip-about-hero-wise caretip-about-hero-photo">
      <div className="caretip-about-hero-photo__media" aria-hidden>
        <picture>
          <source srcSet={aboutHeroAvif} type="image/avif" />
          <source srcSet={aboutHeroWebp} type="image/webp" />
          <img
            src={aboutHeroJpg}
            alt=""
            width={1584}
            height={672}
            decoding="async"
            fetchPriority="high"
            className="caretip-about-hero-photo__img"
          />
        </picture>
        <div className="caretip-about-hero-photo__overlay" />
      </div>

      <div className="caretip-about-hero-photo__inner">
        <PublicPageBackLink className="caretip-about-hero-wise__back caretip-about-hero-photo__back" />
        <div className="caretip-about-hero-photo__copy">
          <p className="caretip-about-hero-photo__eyebrow">{t("staticPages.about.story.eyebrow")}</p>
          <h1 id="about-hero-title" className="caretip-about-hero-photo__title">
            {t("staticPages.about.story.title")}
          </h1>
        </div>
      </div>
    </header>
  );
}
