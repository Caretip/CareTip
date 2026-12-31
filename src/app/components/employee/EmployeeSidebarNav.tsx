import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { PrefetchLink } from "@/app/components/PrefetchLink";
import { prefetchEmployeeDashboardRoute } from "@/app/lib/employeeDashboardRoutePrefetch";
import { useSidebarNavigationPath } from "@/app/hooks/useBusinessSidebarNavigationPath";
import { Lock } from "lucide-react";
import { CareIcon } from "@/components/icons";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import {
  dashboardSidebarNavLinkActive,
  dashboardSidebarNavLinkBase,
  dashboardSidebarNavLinkIdle,
} from "@/lib/theme/dashboardSidebarUi";
import {
  employeeDashboardNavEntries,
  isEmployeeDashboardNavActive,
  isEmployeePaymentsGroupActive,
  showEmployeeNavSubscriptionLock,
  type EmployeeDashboardNavEntry,
} from "./employeeDashboardNav";
import type { BusinessSubscriptionTier } from "@/app/lib/subscriptionCapabilities";
import { ProductFeedbackSidebarNavItem } from "@/app/components/product-feedback/ProductFeedbackSidebarNavItem";

function warmSidebarDestination(href: string): void {
  void prefetchEmployeeDashboardRoute(href);
}

export function EmployeeSidebarNav({
  entitlementsReady,
  tier,
  onNavigate,
  entries = employeeDashboardNavEntries,
  replaceNavigation = false,
}: {
  entitlementsReady: boolean;
  tier: BusinessSubscriptionTier | undefined | null;
  onNavigate?: () => void;
  /** Defaults to the full sidebar list; the mobile More sheet passes only secondary entries. */
  entries?: readonly EmployeeDashboardNavEntry[];
  /** Replace the current history entry (the More sheet adds one so Android back can close it). */
  replaceNavigation?: boolean;
}) {
  const { pathname, pending: navPending } = useSidebarNavigationPath();

  return (
    <ul className="space-y-0.5">
      {entries.map((entry) => {
        if (entry.type === "action" && entry.action === "productFeedback") {
          return (
            <ProductFeedbackSidebarNavItem
              key={entry.id}
              labelKey={entry.labelKey}
              onNavigate={onNavigate}
              variant="employee"
              separated={entry.separated}
            />
          );
        }
        if (entry.type === "link") {
          return (
            <EmployeeSidebarLink
              key={entry.href}
              entry={entry}
              pathname={pathname}
              navPending={navPending}
              entitlementsReady={entitlementsReady}
              tier={tier}
              onNavigate={onNavigate}
              replaceNavigation={replaceNavigation}
            />
          );
        }
        if (entry.type !== "group") return null;
        return (
          <EmployeeSidebarGroup
            key={entry.id}
            entry={entry}
            pathname={pathname}
            navPending={navPending}
            onNavigate={onNavigate}
            replaceNavigation={replaceNavigation}
          />
        );
      })}
    </ul>
  );
}

function EmployeeSidebarLink({
  entry,
  pathname,
  navPending,
  entitlementsReady,
  tier,
  onNavigate,
  replaceNavigation,
}: {
  entry: Extract<EmployeeDashboardNavEntry, { type: "link" }>;
  pathname: string;
  navPending: boolean;
  entitlementsReady: boolean;
  tier: BusinessSubscriptionTier | undefined | null;
  onNavigate?: () => void;
  replaceNavigation?: boolean;
}) {
  const { t } = useTranslation();
  const isActive = isEmployeeDashboardNavActive(entry.href, pathname);
  const subscriptionLocked = showEmployeeNavSubscriptionLock(entitlementsReady, entry, tier);

  return (
    <li>
      <PrefetchLink
        to={entry.href}
        replace={replaceNavigation}
        onPointerDown={() => warmSidebarDestination(entry.href)}
        onClick={onNavigate}
        className={cn(
          "employee-dash-nav-link",
          dashboardSidebarNavLinkBase,
          isActive
            ? cn(
                "employee-dash-nav-link--active",
                dashboardSidebarNavLinkActive,
                navPending && "employee-dash-nav-link--pending",
              )
            : dashboardSidebarNavLinkIdle,
        )}
        aria-current={isActive ? "page" : undefined}
      >
        <CareIcon name={entry.icon} size="nav" />
        <span className="flex min-w-0 flex-1 items-center gap-2 tracking-tight">
          <span className="truncate">{t(entry.labelKey)}</span>
          {subscriptionLocked ? (
            <Lock
              className="h-3.5 w-3.5 shrink-0 opacity-70"
              aria-label={t("subscription.nav.lockedAria", { feature: t(entry.labelKey) })}
            />
          ) : null}
        </span>
      </PrefetchLink>
    </li>
  );
}

function EmployeeSidebarGroup({
  entry,
  pathname,
  navPending,
  onNavigate,
  replaceNavigation,
}: {
  entry: Extract<EmployeeDashboardNavEntry, { type: "group" }>;
  pathname: string;
  navPending: boolean;
  onNavigate?: () => void;
  replaceNavigation?: boolean;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const groupActive = isEmployeePaymentsGroupActive(pathname);
  const [expanded, setExpanded] = useState(groupActive);
  const panelId = `employee-sidebar-group-${entry.id}`;

  useEffect(() => {
    if (groupActive) setExpanded(true);
  }, [groupActive]);

  return (
    <li>
      <button
        type="button"
        className={cn(
          "employee-dash-nav-link",
          dashboardSidebarNavLinkBase,
          "w-full text-left",
          groupActive
            ? cn(
                "employee-dash-nav-link--active",
                dashboardSidebarNavLinkActive,
                navPending && "employee-dash-nav-link--pending",
              )
            : dashboardSidebarNavLinkIdle,
        )}
        aria-expanded={expanded}
        aria-controls={panelId}
        aria-current={groupActive ? "true" : undefined}
        onMouseEnter={() => warmSidebarDestination(entry.defaultHref)}
        onFocus={() => warmSidebarDestination(entry.defaultHref)}
        onClick={() => {
          if (expanded) {
            setExpanded(false);
            return;
          }
          setExpanded(true);
          if (!groupActive) {
            warmSidebarDestination(entry.defaultHref);
            navigate(entry.defaultHref, { replace: replaceNavigation });
          }
        }}
      >
        <CareIcon name={entry.icon} size="nav" />
        <span className="truncate tracking-tight">{t(entry.labelKey)}</span>
      </button>
      <div
        id={panelId}
        className={cn(
          "grid transition-[grid-template-rows] duration-200 ease-out",
          expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
        )}
        aria-hidden={!expanded}
        {...(expanded ? {} : { inert: "" })}
      >
        <ul className="caretip-sidebar-subnav overflow-hidden" role="list">
          {entry.children.map((child) => {
            const childActive = isEmployeeDashboardNavActive(child.href, pathname);
            return (
              <li key={child.href}>
                <PrefetchLink
                  to={child.href}
                  replace={replaceNavigation}
                  onPointerDown={() => warmSidebarDestination(child.href)}
                  onClick={onNavigate}
                  className={cn(
                    "employee-sidebar-child-link caretip-sidebar-subnav__link flex w-full items-center text-left font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring",
                    childActive
                      ? cn("text-primary", navPending && "employee-sidebar-child-link--pending")
                      : "text-sidebar-foreground/75 hover:text-sidebar-foreground",
                  )}
                  aria-current={childActive ? "page" : undefined}
                >
                  {t(child.labelKey)}
                </PrefetchLink>
              </li>
            );
          })}
        </ul>
      </div>
    </li>
  );
}
