import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { prefetchBusinessDashboardRoute } from "@/app/lib/businessDashboardRoutePrefetch";
import { useBusinessSidebarNavigationPath } from "@/app/hooks/useBusinessSidebarNavigationPath";
import { ACTIVATION_DIALOG_CLOSE_MS } from "@/app/lib/activateCareTipNavigation";
import type { FeatureKey } from "@/app/lib/subscriptionCapabilities";
import { DashboardSectionTabs } from "../dashboard/DashboardSectionTabs";
import { businessSidebarNavEntries, isBusinessSidebarChildActive } from "./businessDashboardNav";
import { PremiumAccessDialog } from "./sidebar/PremiumAccessDialog";
import { resolveSidebarNavLock, type SidebarNavLockReason } from "./sidebar/sidebarNavLock";
import { useBusinessSidebarEntitlements } from "./sidebar/useBusinessSidebarEntitlements";

type LockedDialogState = { featureKey: FeatureKey; reason: SidebarNavLockReason };

const warm = (href: string) => void prefetchBusinessDashboardRoute(href);

/**
 * Below lg: the sections of one sidebar group (same items, order and plan locks as the
 * desktop sidebar), shown at the top of that module's pages.
 */
export function BusinessModuleSectionTabs({ groupId, className }: { groupId: string; className?: string }) {
  const { t } = useTranslation();
  const { pathname, search } = useBusinessSidebarNavigationPath();
  const entitlements = useBusinessSidebarEntitlements();
  const [dialogState, setDialogState] = useState<LockedDialogState | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  const group = useMemo(
    () => businessSidebarNavEntries.find((entry) => entry.type === "group" && entry.id === groupId),
    [groupId],
  );

  if (!group || group.type !== "group") return null;

  const tabs = group.children.map((child) => {
    const lock = resolveSidebarNavLock(child.href, child.featureKey, group.id, entitlements);
    return {
      href: child.href,
      labelKey: child.labelKey,
      active: isBusinessSidebarChildActive(child.href, pathname, search),
      locked: lock.locked,
      onLockedClick: () => {
        setDialogState({ featureKey: lock.dialogFeatureKey, reason: lock.reason });
        setDialogOpen(true);
      },
      prefetch: warm,
    };
  });

  return (
    <>
      <DashboardSectionTabs tabs={tabs} ariaLabel={t(group.labelKey)} className={className} />
      <PremiumAccessDialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (open) {
            setDialogOpen(true);
            return;
          }
          setDialogOpen(false);
          window.setTimeout(() => setDialogState(null), ACTIVATION_DIALOG_CLOSE_MS);
        }}
        featureKey={dialogState?.featureKey ?? null}
        lockReason={dialogState?.reason ?? "none"}
      />
    </>
  );
}
