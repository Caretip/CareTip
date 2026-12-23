import { prefetchBusinessDashboardRoute } from "@/app/lib/businessDashboardRoutePrefetch";
import { prefetchEmployeeDashboardRoute } from "@/app/lib/employeeDashboardRoutePrefetch";
import {
  BUSINESS_DASHBOARD_HOME_HREF,
  QR_STUDIO_BASE,
  QR_STUDIO_DEFAULT_HREF,
  TEAM_BASE,
  TIPS_BASE,
} from "../business/businessDashboardNav";
import {
  EMPLOYEE_DASHBOARD_HOME,
  EMPLOYEE_PAYMENTS_CONNECT_HREF,
  isEmployeeDashboardNavActive,
  isEmployeePaymentsPath,
} from "../employee/employeeDashboardNav";
import type { DashboardBottomNavItem } from "./DashboardBottomNav";

const underPath = (base: string) => (pathname: string) =>
  pathname === base || pathname.startsWith(`${base}/`);

const warmBusiness = (href: string) => void prefetchBusinessDashboardRoute(href);
const warmEmployee = (href: string) => void prefetchEmployeeDashboardRoute(href);

/** Business bottom bar: everything else (locations, feedback, payouts, billing, settings) lives under "More". */
export const businessBottomNavItems: readonly DashboardBottomNavItem[] = [
  {
    id: "overview",
    labelKey: "dashboardNav.bottomNav.home",
    href: BUSINESS_DASHBOARD_HOME_HREF,
    icon: "overview",
    isActive: (pathname) => pathname === BUSINESS_DASHBOARD_HOME_HREF,
    prefetch: warmBusiness,
  },
  {
    id: "tips",
    labelKey: "dashboardNav.business.tips",
    href: `${TIPS_BASE}/transactions`,
    icon: "tipsActivity",
    isActive: underPath(TIPS_BASE),
    prefetch: warmBusiness,
  },
  {
    id: "team",
    labelKey: "dashboardNav.business.team",
    href: `${TEAM_BASE}/employees`,
    icon: "team",
    isActive: underPath(TEAM_BASE),
    prefetch: warmBusiness,
  },
  {
    id: "qr-studio",
    labelKey: "dashboardNav.bottomNav.qr",
    href: QR_STUDIO_DEFAULT_HREF,
    icon: "tableQr",
    isActive: underPath(QR_STUDIO_BASE),
    prefetch: warmBusiness,
  },
];

/** Employee bottom bar: analytics, goals, tip location, settings live under "More". */
export const employeeBottomNavItems: readonly DashboardBottomNavItem[] = [
  {
    id: "overview",
    labelKey: "dashboardNav.bottomNav.home",
    href: EMPLOYEE_DASHBOARD_HOME,
    icon: "overview",
    isActive: (pathname) => pathname === EMPLOYEE_DASHBOARD_HOME,
    prefetch: warmEmployee,
  },
  {
    id: "tips",
    labelKey: "dashboardNav.bottomNav.tips",
    href: "/employee/tip-history",
    icon: "transactions",
    isActive: (pathname) => isEmployeeDashboardNavActive("/employee/tip-history", pathname),
    prefetch: warmEmployee,
  },
  {
    id: "inbox",
    labelKey: "dashboardNav.employee.inbox",
    href: "/employee/inbox",
    icon: "inbox",
    isActive: (pathname) => isEmployeeDashboardNavActive("/employee/inbox", pathname),
    prefetch: warmEmployee,
  },
  {
    id: "payouts",
    labelKey: "dashboardNav.bottomNav.payouts",
    href: EMPLOYEE_PAYMENTS_CONNECT_HREF,
    icon: "earnings",
    isActive: isEmployeePaymentsPath,
    prefetch: warmEmployee,
  },
];
