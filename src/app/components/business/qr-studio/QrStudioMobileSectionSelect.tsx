import { useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { qrStudioSubNavItems } from "@/app/components/business/businessDashboardNav";
import type { FeatureKey } from "@/app/lib/subscriptionCapabilities";
import { useBusinessSidebarEntitlements } from "@/app/components/business/sidebar/useBusinessSidebarEntitlements";
import {
  planLabelKeyForFeature,
  resolveSidebarNavLock,
  type SidebarNavLockReason,
} from "@/app/components/business/sidebar/sidebarNavLock";
import { PremiumAccessDialog } from "@/app/components/business/sidebar/PremiumAccessDialog";
import { ACTIVATION_DIALOG_CLOSE_MS } from "@/app/lib/activateCareTipNavigation";
import { cn } from "@/lib/utils";

type LockedDialogState = { featureKey: FeatureKey; reason: SidebarNavLockReason };

/**
 * Compact QR Studio section switcher for mobile only (sidebar is collapsed).
 * Desktop relies on the global sidebar — no duplicate nav row.
 * Plan-gated sections (Area QR Codes, Locations) use the same lock rules as the sidebar:
 * they stay listed, are marked locked, and open the upgrade dialog instead of navigating.
 */
export function QrStudioMobileSectionSelect({ className }: { className?: string }) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const entitlements = useBusinessSidebarEntitlements();
  const [dialogState, setDialogState] = useState<LockedDialogState | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  const current =
    qrStudioSubNavItems.find((item) => pathname === item.href || pathname.startsWith(`${item.href}/`)) ??
    qrStudioSubNavItems[0];

  const items = qrStudioSubNavItems.map((item) => {
    const featureKey = "featureKey" in item ? item.featureKey : undefined;
    const lock = featureKey
      ? resolveSidebarNavLock(item.href, featureKey, "qr-studio", entitlements)
      : null;
    return { item, lock };
  });

  function closeDialog() {
    setDialogOpen(false);
    window.setTimeout(() => setDialogState(null), ACTIVATION_DIALOG_CLOSE_MS);
  }

  return (
    <div className={cn("qr-studio-mobile-section lg:hidden", className)}>
      <label className="qr-studio-mobile-section__label" htmlFor="qr-studio-mobile-section">
        {t("business.qrStudio.title")}
      </label>
      <select
        id="qr-studio-mobile-section"
        className="qr-studio-mobile-section__select"
        value={current.href}
        onChange={(e) => {
          const next = items.find(({ item }) => item.href === e.target.value);
          if (next?.lock?.locked) {
            // Controlled select keeps showing the current section; no navigation.
            setDialogState({ featureKey: next.lock.dialogFeatureKey, reason: next.lock.reason });
            setDialogOpen(true);
            return;
          }
          navigate(e.target.value);
        }}
        aria-label={t("business.qrStudio.mobileSectionAria")}
      >
        {items.map(({ item, lock }) => (
          <option key={item.href} value={item.href}>
            {lock?.locked
              ? `🔒 ${t(item.labelKey)} · ${t("dashboardNav.business.locked.includedInPlan", {
                  plan: t(planLabelKeyForFeature(lock.dialogFeatureKey)),
                })}`
              : t(item.labelKey)}
          </option>
        ))}
      </select>
      <PremiumAccessDialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (open) {
            setDialogOpen(true);
            return;
          }
          closeDialog();
        }}
        featureKey={dialogState?.featureKey ?? null}
        lockReason={dialogState?.reason ?? "none"}
      />
    </div>
  );
}
