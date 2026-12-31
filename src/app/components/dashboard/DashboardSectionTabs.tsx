import { useLayoutEffect, useRef } from "react";
import { Lock } from "lucide-react";
import { useTranslation } from "react-i18next";
import { PrefetchLink } from "@/app/components/PrefetchLink";
import { cn } from "@/lib/utils";

export type DashboardSectionTab = {
  href: string;
  labelKey: string;
  active: boolean;
  /** Plan-gated: shown with a lock and opens the upgrade dialog instead of navigating. */
  locked?: boolean;
  onLockedClick?: () => void;
  prefetch?: (href: string) => void;
};

type DashboardSectionTabsProps = {
  tabs: readonly DashboardSectionTab[];
  ariaLabel: string;
  className?: string;
};

/**
 * Section switcher for a module's pages below lg (e.g. Tips → Live / Transactions / Analytics).
 * On desktop the sidebar shows these as group children; on phones the bottom bar only links the
 * module, so its sections are switched here instead of being repeated in the More sheet.
 */
export function DashboardSectionTabs({ tabs, ariaLabel, className }: DashboardSectionTabsProps) {
  const { t } = useTranslation();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const activeHref = tabs.find((tab) => tab.active)?.href ?? null;

  // Keep the active tab in view (horizontal only; never scroll the page).
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !activeHref) return;
    const el = scroller.querySelector<HTMLElement>('[aria-current="page"]');
    if (!el) return;
    const left = el.offsetLeft - (scroller.clientWidth - el.offsetWidth) / 2;
    scroller.scrollLeft = Math.max(0, left);
  }, [activeHref]);

  if (tabs.length < 2) return null;

  return (
    <nav className={cn("caretip-section-tabs lg:hidden", className)} aria-label={ariaLabel}>
      <div ref={scrollerRef} className="caretip-section-tabs__scroller">
        {tabs.map((tab) => {
          const label = t(tab.labelKey);
          if (tab.locked) {
            return (
              <button
                key={tab.href}
                type="button"
                className="caretip-section-tabs__tab caretip-section-tabs__tab--locked"
                onClick={tab.onLockedClick}
                aria-label={t("subscription.nav.lockedAria", { feature: label })}
              >
                <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span>{label}</span>
              </button>
            );
          }
          return (
            <PrefetchLink
              key={tab.href}
              to={tab.href}
              onPointerDown={() => tab.prefetch?.(tab.href)}
              className={cn("caretip-section-tabs__tab", tab.active && "caretip-section-tabs__tab--active")}
              aria-current={tab.active ? "page" : undefined}
            >
              <span>{label}</span>
            </PrefetchLink>
          );
        })}
      </div>
    </nav>
  );
}
