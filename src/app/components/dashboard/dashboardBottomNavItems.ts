import { prefetchBusinessDashboardRoute } from "@/app/lib/businessDashboardRoutePrefetch";
import { prefetchEmployeeDashboardRoute } from "@/app/lib/employeeDashboardRoutePrefetch";
import {
  BUSINESS_DASHBOARD_HOME_HREF,
  businessSidebarNavEntries,
  type BusinessSidebarNavEntry,
  QR_STUDIO_BASE,
  QR_STUDIO_DEFAULT_HREF,
  TEAM_BASE,
  TIPS_BASE,
} from "../business/businessDashboardNav";
import {
  EMPLOYEE_DASHBOARD_HOME,
  employeeDashboardNavEntries,
  type EmployeeDashboardNavEntry,
  EMPLOYEE_PAYMENTS_CONNECT_HREF,
  isEmployeeDashboardNavActive,
  isEmployeePaymentsPath,
} from "../employee/employeeDashboardNav";
import type { DashboardBottomNavItem } from "./DashboardBottomNav";

const underPath = (base: string) => (pathname: string) =>
  pathname === base || pathname.startsWith(`${base}/`);

const warmBusiness = (href: string) => void prefetchBusinessDashboardRoute(href);
const warmEmployee = (href: string) => void prefetchEmployeeDashboardRoute(href);

/** Business bottom bar. Everything it does not cover (locations, feedback, Stripe, billing, settings) is in the More sheet. */
export const businessBottomNavItems: readonly DashboardBottomNavItem[] = [
  {
    id: "overview",
    navEntryId: "overview",
    labelKey: "dashboardNav.bottomNav.home",
    href: BUSINESS_DASHBOARD_HOME_HREF,
    icon: "overview",
    isActive: (pathname) => pathname === BUSINESS_DASHBOARD_HOME_HREF,
    prefetch: warmBusiness,
  },
  {
    id: "tips",
    navEntryId: "tips",
    labelKey: "dashboardNav.business.tips",
    href: `${TIPS_BASE}/transactions`,
    icon: "tipsActivity",
    isActive: underPath(TIPS_BASE),
    prefetch: warmBusiness,
  },
  {
    id: "team",
    navEntryId: "team",
    labelKey: "dashboardNav.business.team",
    href: `${TEAM_BASE}/employees`,
    icon: "team",
    isActive: underPath(TEAM_BASE),
    prefetch: warmBusiness,
  },
  {
    id: "qr-studio",
    navEntryId: "qr-studio",
    labelKey: "dashboardNav.bottomNav.qr",
    href: QR_STUDIO_DEFAULT_HREF,
    icon: "tableQr",
    isActive: underPath(QR_STUDIO_BASE),
    prefetch: warmBusiness,
  },
];

/** Employee bottom bar. Everything it does not cover (analytics, goals, tip location, settings) is in the More sheet. */
export const employeeBottomNavItems: readonly DashboardBottomNavItem[] = [
  {
    id: "overview",
    navEntryId: "overview",
    labelKey: "dashboardNav.bottomNav.home",
    href: EMPLOYEE_DASHBOARD_HOME,
    icon: "overview",
    isActive: (pathname) => pathname === EMPLOYEE_DASHBOARD_HOME,
    prefetch: warmEmployee,
  },
  {
    id: "tips",
    navEntryId: "tip-activity",
    labelKey: "dashboardNav.bottomNav.tips",
    href: "/employee/tip-history",
    icon: "transactions",
    isActive: (pathname) => isEmployeeDashboardNavActive("/employee/tip-history", pathname),
    prefetch: warmEmployee,
  },
  {
    id: "inbox",
    navEntryId: "inbox",
    labelKey: "dashboardNav.employee.inbox",
    href: "/employee/inbox",
    icon: "inbox",
    isActive: (pathname) => isEmployeeDashboardNavActive("/employee/inbox", pathname),
    prefetch: warmEmployee,
  },
  {
    id: "payouts",
    navEntryId: "payments",
    labelKey: "dashboardNav.bottomNav.payouts",
    href: EMPLOYEE_PAYMENTS_CONNECT_HREF,
    icon: "earnings",
    isActive: isEmployeePaymentsPath,
    prefetch: warmEmployee,
  },
];

function coveredBy(items: readonly DashboardBottomNavItem[]): ReadonlySet<string> {
  return new Set(items.map((item) => item.navEntryId));
}

const businessCovered = coveredBy(businessBottomNavItems);
const employeeCovered = coveredBy(employeeBottomNavItems);

/**
 * More sheet (business): the sidebar tree minus every entry the bottom bar already reaches.
 * Derived, not hand-listed, so a destination is never in both places. Sub-pages of the
 * bottom-bar modules (e.g. Tips → Live) are reached from the section tabs on those pages.
 */
export const businessMoreNavEntries: readonly BusinessSidebarNavEntry[] = businessSidebarNavEntries.filter(
  (entry) => !businessCovered.has(entry.id),
);

/** More sheet (employee): the sidebar list minus every entry the bottom bar already reaches. */
export const employeeMoreNavEntries: readonly EmployeeDashboardNavEntry[] = employeeDashboardNavEntries.filter(
  (entry) => !employeeCovered.has(entry.id),
);
