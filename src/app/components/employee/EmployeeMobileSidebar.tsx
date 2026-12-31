import { useSyncExternalStore } from "react";
import { Loader2 } from "lucide-react";
import { CareIcon } from "@/components/icons";
import { useTranslation } from "react-i18next";

import { useAuth } from "../../hooks/useAuth";
import { useEmployeeEntitlementsContext } from "../../contexts/EmployeeEntitlementsContext";
import { useSubscriptionEntitlements } from "../../hooks/useSubscriptionEntitlements";
import {
  isAuthLogoutTransitionActive,
  subscribeAuthLogoutTransition,
} from "../../lib/authLogoutTransition";
import { cn } from "@/lib/utils";
import { BusinessLogoMark } from "../business/BusinessLogoMark";
import { EmployeeSidebarNav } from "./EmployeeSidebarNav";
import { DashboardMoreSheet } from "../dashboard/DashboardMoreSheet";
import { employeeMoreNavEntries } from "../dashboard/dashboardBottomNavItems";
import { dashboardSidebarSignOutButton } from "@/lib/theme/dashboardSidebarUi";

type EmployeeMobileSidebarProps = {
  isOpen: boolean;
  onClose: () => void;
  businessBranding?: {
    businessLogo: string | null;
    businessName: string;
  } | null;
};

/** Employee "More" sheet (below lg): only what the bottom bar (Home, Tips, Inbox, Payouts) does not show. */
export function EmployeeMobileSidebar({
  isOpen,
  onClose,
  businessBranding,
}: EmployeeMobileSidebarProps) {
  const { t } = useTranslation();
  const { logout, user } = useAuth();
  const signingOut = useSyncExternalStore(
    subscribeAuthLogoutTransition,
    isAuthLogoutTransitionActive,
    () => false,
  );
  const employeeEntitlements = useEmployeeEntitlementsContext();
  const fallbackEntitlements = useSubscriptionEntitlements({
    enabled: user?.role === "employee" && employeeEntitlements == null,
    role: user?.role === "employee" ? "employee" : null,
  });
  const { tier, ready: entitlementsReady } = employeeEntitlements ?? fallbackEntitlements;

  const venueName = String(businessBranding?.businessName ?? "").trim() || t("dashboard.venueDashboardFallback");

  const identity = (
    <>
      {businessBranding ? (
        <BusinessLogoMark
          logoPathOrUrl={businessBranding.businessLogo}
          businessName={venueName}
          size="dashboard"
          className="shrink-0"
        />
      ) : (
        <div className="h-11 w-11 shrink-0 animate-pulse rounded-lg bg-muted" />
      )}
      <div className="min-w-0">
        {businessBranding ? (
          <>
            <p className="caretip-more-sheet__name">{venueName}</p>
            <p className="caretip-more-sheet__role">{t("shell.drawer.employeeWorkspace")}</p>
          </>
        ) : (
          <>
            <div className="h-3.5 w-36 max-w-full animate-pulse rounded bg-muted" />
            <div className="mt-1.5 h-2.5 w-20 animate-pulse rounded bg-muted" />
          </>
        )}
      </div>
    </>
  );

  return (
    <DashboardMoreSheet
      isOpen={isOpen}
      onClose={onClose}
      identity={identity}
      footer={
        <div className="caretip-mobile-drawer-footer__actions">
          <button
            type="button"
            disabled={signingOut}
            aria-busy={signingOut}
            onClick={() => {
              if (signingOut) return;
              /* Do not close the sheet: unmount + overflow unlock races the logout cover (mobile jitter). */
              logout();
            }}
            className={cn("employee-dash-nav-link", dashboardSidebarSignOutButton)}
          >
            <CareIcon name="signOut" size="md" />
            {signingOut ? <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden /> : null}
            <span className="text-sm font-medium">{t("dashboard.signOut")}</span>
          </button>
        </div>
      }
    >
      <EmployeeSidebarNav
        entries={employeeMoreNavEntries}
        replaceNavigation
        entitlementsReady={entitlementsReady}
        tier={tier}
        onNavigate={onClose}
      />
    </DashboardMoreSheet>
  );
}
