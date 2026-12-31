import { useTranslation } from "react-i18next";
import { PrefetchLink } from "@/app/components/PrefetchLink";
import { useSidebarNavigationPath } from "@/app/hooks/useBusinessSidebarNavigationPath";
import { Menu } from "lucide-react";
import { CARE_ICON_STROKE_WIDTH, CareIcon, type CareIconName } from "@/components/icons";
import { cn } from "@/lib/utils";

export type DashboardBottomNavItem = {
  id: string;
  /** The sidebar entry this tab stands for; that entry is left out of the More sheet. */
  navEntryId: string;
  labelKey: string;
  href: string;
  icon: CareIconName;
  /** Active when the current pathname matches. */
  isActive: (pathname: string) => boolean;
  /** Warm the lazy route chunk before navigation. */
  prefetch?: (href: string) => void;
};

type DashboardBottomNavProps = {
  items: readonly DashboardBottomNavItem[];
  /** Opens the More sheet (secondary destinations, quick start, sign out). */
  onMoreClick: () => void;
  moreOpen: boolean;
};

/**
 * Mobile / tablet primary navigation (below lg). Four primary destinations + "More",
 * which opens a bottom sheet with the remaining (secondary) destinations.
 * "More" reads as active while the sheet is open or the current page is one of them.
 */
export function DashboardBottomNav({ items, onMoreClick, moreOpen }: DashboardBottomNavProps) {
  const { t } = useTranslation();
  const { pathname, pending } = useSidebarNavigationPath();
  const activeId = items.find((item) => item.isActive(pathname))?.id ?? null;
  const moreActive = moreOpen || activeId == null;

  return (
    <nav className="caretip-bottom-nav lg:hidden" aria-label={t("dashboardNav.bottomNav.ariaLabel")}>
      <ul className="caretip-bottom-nav__list">
        {items.map((item) => {
          const active = !moreOpen && item.id === activeId;
          return (
            <li key={item.id} className="caretip-bottom-nav__cell">
              <PrefetchLink
                to={item.href}
                onPointerDown={() => item.prefetch?.(item.href)}
                className={cn(
                  "caretip-bottom-nav__item",
                  active && "caretip-bottom-nav__item--active",
                  active && pending && "caretip-bottom-nav__item--pending",
                )}
                aria-current={active ? "page" : undefined}
              >
                <span className="caretip-bottom-nav__icon">
                  <CareIcon name={item.icon} size="md" />
                </span>
                <span className="caretip-bottom-nav__label">{t(item.labelKey)}</span>
              </PrefetchLink>
            </li>
          );
        })}
        <li className="caretip-bottom-nav__cell">
          <button
            type="button"
            onClick={onMoreClick}
            className={cn("caretip-bottom-nav__item", moreActive && "caretip-bottom-nav__item--active")}
            aria-haspopup="dialog"
            aria-expanded={moreOpen}
          >
            <span className="caretip-bottom-nav__icon">
              <Menu className="h-5 w-5" strokeWidth={CARE_ICON_STROKE_WIDTH} aria-hidden />
            </span>
            <span className="caretip-bottom-nav__label">{t("dashboardNav.bottomNav.more")}</span>
          </button>
        </li>
      </ul>
    </nav>
  );
}
