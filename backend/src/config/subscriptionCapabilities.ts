import type { BusinessSubscriptionTier } from "@prisma/client";

/** Product capabilities enforced server-side — single plan matrix (see entitlement resolver). */
export type SubscriptionCapability =
  | "employeeQr"
  | "locationQr"
  | "tableQr"
  | "teamManagement"
  | "customerFeedback"
  | "tipManagement"
  | "basicAnalytics"
  | "qrTemplates"
  | "physicalQrPrinting"
  | "physicalQrPrintingIncluded"
  | "brandingCustomization"
  | "advancedAnalytics"
  | "csvExport"
  | "multiLocation"
  | "employeeGoals"
  | "customJobTitles";

/** Phase B.2 — canonical feature key (1:1 with SubscriptionCapability). */
export type FeatureKey = SubscriptionCapability;

/**
 * Basic: main business QR + employee QR. Location QR, table (area) QR, venue management
 * and employee-to-location/table assignment are Pro (product decision 2026-12-02).
 * Guest scans of codes issued earlier keep working: the public tipping-context routes
 * carry no plan check, and existing location/table rows are never deleted on downgrade.
 */
const BASIC_CAPABILITIES: SubscriptionCapability[] = [
  "tipManagement",
  "employeeQr",
  "basicAnalytics",
  "qrTemplates",
  "physicalQrPrinting",
  "teamManagement",
  // 02.12 update (Fanny): "inkl. individueller Rollenbezeichnung" on Basic.
  "customJobTitles",
];

const PRO_CAPABILITIES: SubscriptionCapability[] = [
  ...BASIC_CAPABILITIES,
  "locationQr",
  "tableQr",
  "physicalQrPrintingIncluded",
  "brandingCustomization",
  "advancedAnalytics",
  "csvExport",
  "multiLocation",
  "employeeGoals",
  "customerFeedback",
];

const ENTERPRISE_CAPABILITIES: SubscriptionCapability[] = [...PRO_CAPABILITIES];

const TIER_CAPABILITIES: Record<BusinessSubscriptionTier, ReadonlySet<SubscriptionCapability>> = {
  basic: new Set(BASIC_CAPABILITIES),
  premium: new Set(PRO_CAPABILITIES),
  enterprise: new Set(ENTERPRISE_CAPABILITIES),
};

export type PlanResourceLimit = "locations" | "tables" | "employees";

export type PlanLimits = {
  /** `null` = unlimited for the tier. */
  maxLocations: number | null;
  maxTables: number | null;
  /**
   * Occupied employee slots: Employee rows of the business with isDeleted = false AND
   * isActive = true, whatever their activationStatus (pending invitations count).
   * Deactivating or removing an employee frees the slot. See countOccupiedEmployeeSlots.
   */
  maxActiveEmployees: number | null;
};

/** Basic team size (product decision 2026-12-02, Fanny): 10 occupied slots incl. pending invites. */
export const BASIC_MAX_ACTIVE_EMPLOYEES = 10;

const PLAN_LIMITS: Record<BusinessSubscriptionTier, PlanLimits> = {
  /** Basic: no locations or tables (locationQr / tableQr are Pro). Legacy rows from an earlier plan are kept. */
  basic: { maxLocations: 0, maxTables: 0, maxActiveEmployees: BASIC_MAX_ACTIVE_EMPLOYEES },
  premium: { maxLocations: null, maxTables: null, maxActiveEmployees: null },
  enterprise: { maxLocations: null, maxTables: null, maxActiveEmployees: null },
};

const NO_PLAN_LIMITS: PlanLimits = { maxLocations: 0, maxTables: 0, maxActiveEmployees: 0 };

export const PLAN_LIMIT_EXCEEDED_CODE = "PLAN_LIMIT_EXCEEDED" as const;

export const ALL_SUBSCRIPTION_CAPABILITIES: readonly SubscriptionCapability[] = [
  ...ENTERPRISE_CAPABILITIES,
] as const;

export function capabilitiesForTier(tier: BusinessSubscriptionTier): SubscriptionCapability[] {
  return [...(TIER_CAPABILITIES[tier] ?? [])];
}

export function getPlanLimitsForTier(tier: BusinessSubscriptionTier | null | undefined): PlanLimits {
  if (!tier) return { ...NO_PLAN_LIMITS };
  return PLAN_LIMITS[tier] ?? { ...NO_PLAN_LIMITS };
}

export function getPlanLimitForResource(
  tier: BusinessSubscriptionTier | null | undefined,
  resource: PlanResourceLimit,
): number | null {
  const limits = getPlanLimitsForTier(tier);
  if (resource === "employees") return limits.maxActiveEmployees;
  return resource === "locations" ? limits.maxLocations : limits.maxTables;
}

export function isWithinPlanLimit(
  tier: BusinessSubscriptionTier | null | undefined,
  resource: PlanResourceLimit,
  currentCount: number,
): boolean {
  const limit = getPlanLimitForResource(tier, resource);
  if (limit === null) return true;
  return currentCount < limit;
}

export function hasSubscriptionCapability(
  tier: BusinessSubscriptionTier | null | undefined,
  capability: SubscriptionCapability,
): boolean {
  if (!tier) return false;
  return TIER_CAPABILITIES[tier]?.has(capability) ?? false;
}

export function minimumTierForCapability(capability: SubscriptionCapability): BusinessSubscriptionTier {
  if (TIER_CAPABILITIES.basic.has(capability)) return "basic";
  if (TIER_CAPABILITIES.premium.has(capability)) return "premium";
  return "enterprise";
}

/** Basic tier: summary-only stats; premium+ may use analytics/full scopes. */
export function isStatsScopeAllowedForTier(
  tier: BusinessSubscriptionTier | null,
  scope: "summary" | "roster" | "analytics" | "full" | "aboveFold",
): boolean {
  if (scope === "summary" || scope === "roster") return true;
  if (!tier) return false;
  return hasSubscriptionCapability(tier, "advancedAnalytics");
}

/** Employee tips API scopes (account is always allowed). */
export function isEmployeeTipsScopeAllowedForTier(
  tier: BusinessSubscriptionTier | null,
  scope: "account" | "summary" | "analytics" | "full",
): boolean {
  if (scope === "account" || scope === "summary") return true;
  if (!tier) return false;
  return hasSubscriptionCapability(tier, "advancedAnalytics");
}

/** @deprecated Use getPlanLimitForResource(tier, "locations") */
export const BASIC_MAX_LOCATIONS = PLAN_LIMITS.basic.maxLocations ?? 0;

/** Manager tips reporting scopes require Premium+. Operational filters do not. */
export function businessTipsQueryRequiresAdvancedAnalytics(query: {
  scope?: string;
  employeeId?: string;
  locationId?: string;
  tableId?: string;
  range?: string;
  from?: Date | null;
  to?: Date | null;
}): boolean {
  return query.scope === "full" || query.scope === "analytics";
}

/** Employee tip history listing is operational; reporting scopes stay on analytics APIs. */
export function employeeTipsListQueryRequiresAdvancedAnalytics(_query: {
  range?: string;
  from?: Date | null;
  to?: Date | null;
}): boolean {
  return false;
}
