import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { usePublicScrollReveal } from "@/lib/usePublicScrollReveal";

const STORY_PARAGRAPH_KEYS = ["p1", "p2", "p3", "p4"] as const;

export function AboutCompanyStorySection() {
  const { t, i18n } = useTranslation();
  const textReveal = usePublicScrollReveal<HTMLDivElement>(0);

  const paragraphs = useMemo(() => {
    return STORY_PARAGRAPH_KEYS.map((key) => {
      const path = `staticPages.about.story.${key}`;
      const value = t(path);
      return value && value !== path ? value : null;
    }).filter((value): value is string => Boolean(value));
  }, [t, i18n.language]);

  return (
    // The story's eyebrow and headline open the page in AboutPageHero (over the two-cities photo);
    // this section continues with the founders' text and is labelled by that heading.
    <section className="caretip-about-split caretip-about-split--after-hero" aria-labelledby="about-hero-title">
      <div className="caretip-about-page__inner caretip-about-split__grid caretip-about-split__grid--copy-only">
        <div
          ref={textReveal.ref}
          style={textReveal.style}
          className={cn(textReveal.className, "caretip-about-split__copy")}
        >
          <div className="caretip-about-split__prose">
            {paragraphs.map((paragraph) => (
              <p key={paragraph.slice(0, 48)}>{paragraph}</p>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
