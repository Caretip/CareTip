import { useTranslation } from "react-i18next";
import { useSidebarNavigationPath } from "@/app/hooks/useBusinessSidebarNavigationPath";
import { prefetchEmployeeDashboardRoute } from "@/app/lib/employeeDashboardRoutePrefetch";
import { DashboardSectionTabs } from "../dashboard/DashboardSectionTabs";
import { employeeDashboardNavEntries, isEmployeeDashboardNavActive } from "./employeeDashboardNav";

const warm = (href: string) => void prefetchEmployeeDashboardRoute(href);

/** Below lg: Connect / Payout history / Disputes — the bottom bar's Payouts tab opens Connect. */
export function EmployeePaymentsSectionTabs({ className }: { className?: string }) {
  const { t } = useTranslation();
  const { pathname } = useSidebarNavigationPath();
  const group = employeeDashboardNavEntries.find((entry) => entry.type === "group" && entry.id === "payments");
  if (!group || group.type !== "group") return null;

  const tabs = group.children.map((child) => ({
    href: child.href,
    labelKey: child.labelKey,
    active: isEmployeeDashboardNavActive(child.href, pathname),
    prefetch: warm,
  }));

  return <DashboardSectionTabs tabs={tabs} ariaLabel={t(group.labelKey)} className={className} />;
}
