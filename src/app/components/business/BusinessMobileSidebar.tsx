import { useMemo, useSyncExternalStore } from "react";
import { Loader2, Rocket } from "lucide-react";
import { CareIcon } from "@/components/icons";
import { useTranslation } from "react-i18next";
import { useAuth } from "../../hooks/useAuth";
import {
  isAuthLogoutTransitionActive,
  subscribeAuthLogoutTransition,
} from "../../lib/authLogoutTransition";
import { BusinessSidebarNavShell } from "./sidebar/BusinessSidebarNavShell";
import { BusinessSidebarUpgradeCta } from "./sidebar/BusinessSidebarUpgradeCta";
import { useBusinessGuidelines } from "@/app/contexts/BusinessGuidelinesContext";
import { useBusinessVenueBrand } from "@/app/hooks/useBusinessVenueBrand";
import { BUSINESS_TYPE_I18N } from "@/app/lib/businessVenueOptions";
import { DashboardMoreSheet } from "../dashboard/DashboardMoreSheet";
import { businessMoreNavEntries } from "../dashboard/dashboardBottomNavItems";
import { dashboardSidebarSignOutButton } from "@/lib/theme/dashboardSidebarUi";

interface BusinessMobileSidebarProps {
  isOpen: boolean;
  onClose: () => void;
}

/** Business "More" sheet (below lg): only what the bottom bar (Home, Tips, Team, QR codes) does not show. */
export function BusinessMobileSidebar({ isOpen, onClose }: BusinessMobileSidebarProps) {
  const { t } = useTranslation();
  const { user, logout, exitImpersonation } = useAuth();
  const { openGuidelines } = useBusinessGuidelines();
  const { venueName, businessType } = useBusinessVenueBrand();
  const signingOut = useSyncExternalStore(
    subscribeAuthLogoutTransition,
    isAuthLogoutTransitionActive,
    () => false,
  );

  const typeLabel = useMemo(() => {
    if (!businessType) return t("shell.drawer.businessFallbackType");
    const key = BUSINESS_TYPE_I18N[businessType];
    return key ? t(key) : businessType;
  }, [businessType, t]);

  return (
    <DashboardMoreSheet
      isOpen={isOpen}
      onClose={onClose}
      identity={
        <div className="min-w-0">
          <p className="caretip-more-sheet__name">{venueName}</p>
          <p className="caretip-more-sheet__role">{typeLabel}</p>
        </div>
      }
      footer={
        <>
          <BusinessSidebarUpgradeCta replaceNavigation />
          <div className="caretip-mobile-drawer-footer__actions">
            <button
              type="button"
              onClick={() => {
                openGuidelines();
                onClose();
              }}
              className={dashboardSidebarSignOutButton}
            >
              <Rocket className="h-[1.125rem] w-[1.125rem] shrink-0 opacity-90" aria-hidden />
              <span className="text-sm font-medium">{t("business.dashboard.quickStartNavLabel")}</span>
            </button>
            <button
              type="button"
              disabled={signingOut}
              aria-busy={signingOut}
              onClick={() => {
                if (signingOut) return;
                if (user?.impersonation) {
                  void exitImpersonation();
                  onClose();
                  return;
                }
                /* Do not close the sheet: unmount + overflow unlock races the logout cover (mobile jitter). */
                logout();
              }}
              className={dashboardSidebarSignOutButton}
            >
              <CareIcon name="signOut" size="md" />
              {signingOut ? <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden /> : null}
              <span className="text-sm font-medium">{t("dashboard.signOut")}</span>
            </button>
          </div>
        </>
      }
    >
      <BusinessSidebarNavShell
        entries={businessMoreNavEntries}
        flattenGroups
        replaceNavigation
        onNavigate={onClose}
        showSubscriptionStatus={false}
      />
    </DashboardMoreSheet>
  );
}
