import type { ReactNode } from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { MobileDrawer } from "../ui/MobileDrawer";

type DashboardMoreSheetProps = {
  isOpen: boolean;
  onClose: () => void;
  /** Workspace identity (venue name, role). Plain text: Home is already in the bottom bar. */
  identity: ReactNode;
  /** Secondary destinations. Links should navigate with `replace` (see MobileDrawer `dismissOnBack`). */
  children: ReactNode;
  /** Account actions (quick start, sign out, upgrade). */
  footer?: ReactNode;
};

/**
 * "More" in the dashboard bottom bar (below lg): a bottom sheet with only the destinations the
 * bar does not already show. Closes from the close button, a backdrop tap, Escape, the Android /
 * browser back button, or by navigating.
 */
export function DashboardMoreSheet({ isOpen, onClose, identity, children, footer }: DashboardMoreSheetProps) {
  const { t } = useTranslation();
  const title = t("dashboardNav.bottomNav.more");

  return (
    <MobileDrawer
      isOpen={isOpen}
      onClose={onClose}
      side="bottom"
      dismissOnBack
      ariaLabel={title}
      className="caretip-more-sheet"
    >
      <div className="caretip-more-sheet__header">
        <div className="caretip-profile-sheet__grip" aria-hidden />
        <div className="caretip-more-sheet__header-row">
          <div className="caretip-more-sheet__identity">{identity}</div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("nav.closeMenu")}
            className="caretip-more-sheet__close touch-manipulation"
          >
            <X className="h-5 w-5" aria-hidden />
          </button>
        </div>
      </div>

      <nav className="caretip-more-sheet__body" aria-label={title}>
        {children}
      </nav>

      {footer ? <div className="caretip-mobile-drawer-footer caretip-more-sheet__footer">{footer}</div> : null}
    </MobileDrawer>
  );
}
