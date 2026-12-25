import { BusinessSubscriptionTier, Role, SubscriptionStatus, type SubscriptionPlanKey } from "@prisma/client";
import type { NextFunction, Request, Response } from "express";
import {
  type PlanResourceLimit,
  PLAN_LIMIT_EXCEEDED_CODE,
  type SubscriptionCapability,
  capabilitiesForTier,
  getPlanLimitForResource,
  getPlanLimitsForTier,
  hasSubscriptionCapability,
  isWithinPlanLimit,
  minimumTierForCapability,
} from "../config/subscriptionCapabilities.js";
import { mapPlanKeyToBusinessTier } from "../lib/subscription/mapSubscriptionPlanKey.js";
import { isSubscriptionMirrorEntitled } from "../lib/subscription/subscriptionMirrorEntitlement.js";
import {
  EMPTY_SUBSCRIPTION_ENTITLEMENTS,
  type SubscriptionEntitlementState,
  type SubscriptionLifecycleStatus,
} from "../lib/subscription/subscriptionEntitlementTypes.js";
import { resolveSponsoredCapabilityProfile } from "../config/sponsoredAccess.config.js";
import { loadActiveSponsoredGrantCandidates, pickActiveSponsoredGrant } from "./sponsoredAccess.service.js";
import { prisma } from "../prisma.js";
import type { Prisma } from "@prisma/client";
import { EntitlementDeniedError } from "../lib/subscription/entitlementHttpError.js";
import { lockPlanResourceQuota } from "../lib/planResourceQuotaLock.js";

export type { SubscriptionEntitlementState, SubscriptionLifecycleStatus } from "../lib/subscription/subscriptionEntitlementTypes.js";
export { EMPTY_SUBSCRIPTION_ENTITLEMENTS } from "../lib/subscription/subscriptionEntitlementTypes.js";
export { EntitlementDeniedError, isEntitlementDeniedError } from "../lib/subscription/entitlementHttpError.js";

export const SUBSCRIPTION_REQUIRED_CODE = "SUBSCRIPTION_REQUIRED" as const;
export const PLAN_CAPABILITY_REQUIRED_CODE = "PLAN_CAPABILITY_REQUIRED" as const;
export { PLAN_LIMIT_EXCEEDED_CODE };

export type FeatureKey = SubscriptionCapability;

const ACTIVE_SUBSCRIPTION_REQUIRED_MESSAGE =
  "An active subscription is required to use this feature.";
const PRO_CAPABILITY_REQUIRED_MESSAGE = "This feature is available on Pro.";

function capabilitiesForPlan(plan: SubscriptionPlanKey): SubscriptionCapability[] {
  const tier = mapPlanKeyToBusinessTier(plan);
  return capabilitiesForTier(tier);
}

function isMirrorRowEntitled(sub: {
  status: SubscriptionStatus;
  cancelAtPeriodEnd: boolean;
  cancellationEffective: Date | null;
  currentPeriodEnd: Date | null;
  canceledAt: Date | null;
}): boolean {
  return isSubscriptionMirrorEntitled(sub);
}

function buildEntitledState(
  status: SubscriptionLifecycleStatus,
  plan: SubscriptionPlanKey,
): SubscriptionEntitlementState {
  const subscriptionTier = mapPlanKeyToBusinessTier(plan);
  return {
    status,
    plan,
    capabilities: capabilitiesForPlan(plan),
    limits: getPlanLimitsForTier(subscriptionTier),
    subscriptionTier,
    hasActiveEntitlements: true,
    accessSource: "subscription",
    sponsoredProgrammeKey: null,
  };
}

function buildSponsoredState(
  programmeKey: string,
  capabilityProfileKey?: string | null,
): SubscriptionEntitlementState | null {
  const profile = resolveSponsoredCapabilityProfile(programmeKey, capabilityProfileKey);
  if (!profile) return null;
  return {
    status: "none",
    plan: null,
    capabilities: profile.capabilities,
    limits: profile.limits,
    subscriptionTier: profile.subscriptionTier,
    hasActiveEntitlements: true,
    accessSource: "sponsored",
    sponsoredProgrammeKey: programmeKey,
  };
}

/**
 * Authoritative subscription + entitlement resolver.
 * Never infers a plan from missing data or Business.subscriptionTier alone.
 *
 * Internal Basic (`planKey=basic`, `status=active`, no Stripe IDs) is a first-class
 * entitled subscription — `hasActiveEntitlements: true`, `accessSource: "subscription"`.
 * `accessSource: "none"` is exceptional (no mirror row, ended mirror without downgrade, or no sponsor).
 */
export async function resolveSubscriptionEntitlements(
  businessId: string,
): Promise<SubscriptionEntitlementState> {
  // One round trip: the subscription is read by its unique business_id (reading it through the
  // business relation cost two), and the sponsored-grant candidates load alongside it. The grants are
  // only used, and expired ones only marked, when precedence below reaches them, exactly as before.
  const [sub, grantCandidates] = await Promise.all([
    prisma.subscription.findUnique({
      where: { businessId },
      select: {
        planKey: true,
        status: true,
        cancelAtPeriodEnd: true,
        cancellationEffective: true,
        currentPeriodEnd: true,
        canceledAt: true,
      },
    }),
    loadActiveSponsoredGrantCandidates(businessId),
  ]);

  // Precedence (audit F1, 2026-12-02):
  //   1. an entitled plan above Basic (paid Stripe Pro, admin-assigned Pro / Enterprise);
  //   2. an active, unexpired sponsored grant of this business;
  //   3. the entitled Basic row (the internal Basic default every signup receives);
  //   4. nothing.
  // Every signup gets an internal Basic row; sponsorship used to be checked only when no
  // entitled row existed, so grants never applied to real businesses.
  const entitledRow = sub && isMirrorRowEntitled(sub) ? sub : null;
  if (entitledRow && entitledRow.planKey !== "basic") {
    return buildEntitledState(entitledRow.status, entitledRow.planKey);
  }

  const sponsoredGrant = await pickActiveSponsoredGrant(grantCandidates);
  if (sponsoredGrant) {
    const sponsored = buildSponsoredState(
      sponsoredGrant.programmeKey,
      sponsoredGrant.capabilityProfileKey,
    );
    if (sponsored) return sponsored;
  }

  if (entitledRow) return buildEntitledState(entitledRow.status, entitledRow.planKey);
  return EMPTY_SUBSCRIPTION_ENTITLEMENTS;
}

/** @deprecated Use resolveSubscriptionEntitlements — returns null when no entitled subscription. */
export async function getSubscriptionTierForBusinessId(
  businessId: string,
): Promise<BusinessSubscriptionTier | null> {
  const state = await resolveSubscriptionEntitlements(businessId);
  return state.subscriptionTier;
}

export async function getSubscriptionTierForManagerUserId(
  userId: string,
): Promise<BusinessSubscriptionTier | null> {
  const row = await prisma.business.findUnique({
    where: { userId },
    select: { id: true },
  });
  if (!row) return null;
  const state = await resolveSubscriptionEntitlements(row.id);
  return state.subscriptionTier;
}

export async function getSubscriptionTierForEmployeeUserId(
  userId: string,
): Promise<BusinessSubscriptionTier | null> {
  const employee = await prisma.employee.findFirst({
    where: { userId },
    select: { businessId: true },
  });
  if (!employee) return null;
  const state = await resolveSubscriptionEntitlements(employee.businessId);
  return state.subscriptionTier;
}

export function subscriptionBypass(req: Request): boolean {
  if (req.user?.impersonatedBy) return true;
  if (req.user?.role === Role.SUPER_ADMIN) return true;
  return false;
}

export function hasFeatureForTier(
  tier: BusinessSubscriptionTier | null,
  featureKey: FeatureKey,
): boolean {
  if (!tier) return false;
  return hasSubscriptionCapability(tier, featureKey);
}

export function hasFeatureForEntitlements(
  state: SubscriptionEntitlementState,
  featureKey: FeatureKey,
): boolean {
  if (!state.hasActiveEntitlements) return false;
  return state.capabilities.includes(featureKey);
}

export async function hasFeature(businessId: string, featureKey: FeatureKey): Promise<boolean> {
  const state = await resolveSubscriptionEntitlements(businessId);
  return hasFeatureForEntitlements(state, featureKey);
}

export async function resolveBusinessIdForRequest(req: Request): Promise<string | null> {
  const uid = req.user?.userId ?? req.user?.id;
  if (!uid) return null;
  if (req.user?.role === Role.MANAGER) {
    const row = await prisma.business.findUnique({
      where: { userId: uid },
      select: { id: true },
    });
    return row?.id ?? null;
  }
  if (req.user?.role === Role.EMPLOYEE) {
    const row = await prisma.employee.findFirst({
      where: { userId: uid },
      select: { businessId: true },
    });
    return row?.businessId ?? null;
  }
  return null;
}

export async function hasFeatureForRequest(req: Request, featureKey: FeatureKey): Promise<boolean> {
  if (subscriptionBypass(req)) return true;
  const businessId = await resolveBusinessIdForRequest(req);
  if (!businessId) return false;
  return hasFeature(businessId, featureKey);
}

export function businessHasCapability(
  tier: BusinessSubscriptionTier,
  capability: SubscriptionCapability,
): boolean {
  return hasSubscriptionCapability(tier, capability);
}

export function subscriptionRequiredPayload(capability: SubscriptionCapability | FeatureKey) {
  return {
    success: false as const,
    code: SUBSCRIPTION_REQUIRED_CODE,
    capability,
    requiredTier: minimumTierForCapability(capability),
    message: ACTIVE_SUBSCRIPTION_REQUIRED_MESSAGE,
  };
}

/** Entitled plan that does not include this capability (not "no subscription"). */
export function planCapabilityRequiredPayload(capability: SubscriptionCapability | FeatureKey) {
  return {
    success: false as const,
    code: PLAN_CAPABILITY_REQUIRED_CODE,
    capability,
    requiredTier: minimumTierForCapability(capability),
    message: PRO_CAPABILITY_REQUIRED_MESSAGE,
  };
}

export function featureAccessDeniedPayload(
  state: SubscriptionEntitlementState,
  featureKey: FeatureKey,
) {
  if (!state.hasActiveEntitlements) {
    return subscriptionRequiredPayload(featureKey);
  }
  return planCapabilityRequiredPayload(featureKey);
}

export async function featureAccessDeniedPayloadForBusiness(
  businessId: string,
  featureKey: FeatureKey,
) {
  const state = await resolveSubscriptionEntitlements(businessId);
  return featureAccessDeniedPayload(state, featureKey);
}

export function planLimitExceededPayload(
  resource: PlanResourceLimit,
  tier: BusinessSubscriptionTier | null,
) {
  const limit = getPlanLimitForResource(tier, resource);
  return {
    success: false as const,
    code: PLAN_LIMIT_EXCEEDED_CODE,
    resource,
    limit,
    requiredTier: "premium" as const,
    message:
      resource === "employees"
        ? `Your plan allows up to ${limit ?? 0} active team members, pending invitations included. Deactivate or remove a team member to free a place, or upgrade to Pro for an unlimited team.`
        : resource === "locations"
          ? "Your plan's location limit has been reached. Locations and area QR codes are available on Pro."
          : "Your plan's table limit has been reached. Upgrade for higher limits.",
  };
}

/**
 * An occupied employee slot: not removed and switched on, whatever the activationStatus —
 * pending invitations (`pending_activation` / `pending_verification`) hold a slot. Deactivating
 * (isActive = false) or removing (isDeleted = true) frees it; rows are never deleted.
 */
export function occupiedEmployeeSlotWhere(businessId: string) {
  return { businessId, isDeleted: false, isActive: true } as const;
}

export async function countOccupiedEmployeeSlots(
  businessId: string,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<number> {
  return db.employee.count({ where: occupiedEmployeeSlotWhere(businessId) });
}

/**
 * Server-side `teamManagement` gate for every path that grows a team (add, invite, redeem,
 * reactivate). No impersonation bypass: support acting as a business gets the same answer.
 */
export function teamGrowthDenial(state: SubscriptionEntitlementState) {
  if (!state.hasActiveEntitlements) return subscriptionRequiredPayload("teamManagement");
  if (!state.capabilities.includes("teamManagement")) return planCapabilityRequiredPayload("teamManagement");
  return null;
}

export type EmployeeSlotUsage = {
  occupied: number;
  /** null = no plan limit (Pro / Enterprise / unlimited sponsored profile). */
  limit: number | null;
  /** null when unlimited; 0 when at or over the limit. */
  remaining: number | null;
};

export async function getEmployeeSlotUsage(businessId: string): Promise<EmployeeSlotUsage> {
  const [state, occupied] = await Promise.all([
    resolveSubscriptionEntitlements(businessId),
    countOccupiedEmployeeSlots(businessId),
  ]);
  const limit = state.hasActiveEntitlements ? state.limits.maxActiveEmployees : 0;
  return { occupied, limit, remaining: limit === null ? null : Math.max(0, limit - occupied) };
}

/**
 * Must run INSIDE the transaction that creates or re-activates the employee: takes the
 * per-business `employees` advisory lock (serializes concurrent adds/redeems/reactivations),
 * then counts occupied slots and refuses at or over the limit (403 PLAN_LIMIT_EXCEEDED with
 * `occupied` / `limit` for the UI). Over-limit businesses (e.g. a Pro → Basic downgrade) keep
 * everyone; they just cannot grow until they are below the limit.
 */
export async function assertEmployeeSlotAvailable(
  tx: Prisma.TransactionClient,
  businessId: string,
  /**
   * Resolve with resolveSubscriptionEntitlements BEFORE opening the transaction and pass it in:
   * resolving inside would take a second pool connection while this transaction holds one and
   * waits on the lock, which starves the pool under concurrent adds (Prisma P2024).
   */
  entitlements?: SubscriptionEntitlementState,
): Promise<{ occupied: number; limit: number | null }> {
  const state = entitlements ?? (await resolveSubscriptionEntitlements(businessId));
  const denied = teamGrowthDenial(state);
  if (denied) throw new EntitlementDeniedError(403, denied);
  const limit = state.limits.maxActiveEmployees;
  if (limit === null) return { occupied: -1, limit: null };
  await lockPlanResourceQuota(tx, "employees", businessId);
  const occupied = await countOccupiedEmployeeSlots(businessId, tx);
  if (occupied >= limit) {
    throw new EntitlementDeniedError(403, {
      ...planLimitExceededPayload("employees", state.subscriptionTier),
      limit,
      occupied,
    });
  }
  return { occupied, limit };
}

export async function assertPlanLimitForBusiness(
  businessId: string,
  resource: PlanResourceLimit,
  currentCount: number,
): Promise<
  | { ok: true }
  | { ok: false; reason: "no_entitlement" | "quota"; tier: BusinessSubscriptionTier | null }
> {
  const state = await resolveSubscriptionEntitlements(businessId);
  if (!state.hasActiveEntitlements) {
    return { ok: false, reason: "no_entitlement", tier: null };
  }
  if (isWithinPlanLimit(state.subscriptionTier, resource, currentCount)) {
    return { ok: true };
  }
  return { ok: false, reason: "quota", tier: state.subscriptionTier };
}

/**
 * Business stats (`GET /api/business/me/stats`, every scope): strip Pro-only per-employee data a
 * plan does not include (audit F3, 2026-12-02). Guest-feedback ratings need `customerFeedback`;
 * monthly goals and goal tracking need `employeeGoals`. Tip totals / counts stay (Basic tip
 * management). The cached stats object is never mutated — a masked copy is returned.
 */
export function maskProOnlyEmployeeStats<T>(
  stats: T,
  capabilities: readonly SubscriptionCapability[],
): T {
  const hideRatings = !capabilities.includes("customerFeedback");
  const hideGoals = !capabilities.includes("employeeGoals");
  if ((!hideRatings && !hideGoals) || !stats || typeof stats !== "object") return stats;
  const src = stats as Record<string, unknown>;
  const out: Record<string, unknown> = { ...src };
  if (Array.isArray(src.employees)) {
    out.employees = src.employees.map((row) => {
      if (!row || typeof row !== "object") return row;
      const e = { ...(row as Record<string, unknown>) };
      if (hideRatings && "rating" in e) e.rating = null;
      if (hideGoals && "monthlyGoal" in e) e.monthlyGoal = null;
      return e;
    });
  }
  if (hideGoals) {
    if ("employeeGoals" in out) out.employeeGoals = [];
    const pulse = src.operationalPulse;
    if (pulse && typeof pulse === "object") {
      out.operationalPulse = {
        ...(pulse as Record<string, unknown>),
        ...("goalsTracked" in (pulse as object) ? { goalsTracked: 0 } : {}),
        ...("goalsOnTrackOrBetter" in (pulse as object) ? { goalsOnTrackOrBetter: 0 } : {}),
      };
    }
  }
  return out as T;
}

export function maskEmployeeGoalsInResponse<T extends Record<string, unknown>>(
  body: T,
  includeGoals: boolean,
): T {
  if (includeGoals) return body;
  return {
    ...body,
    goal: null,
    monthlyGoal: null,
    goalProgress: null,
  };
}

/** Any entitled subscription (Basic+). Operational APIs use this before capability checks. */
export function requireOperationalSubscription() {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (subscriptionBypass(req)) {
      return next();
    }
    const uid = req.user?.userId ?? req.user?.id;
    if (!uid) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const businessId = await resolveBusinessIdForRequest(req);
    if (!businessId) {
      return res.status(403).json({ message: "Insufficient permissions" });
    }
    const state = await resolveSubscriptionEntitlements(businessId);
    if (!state.hasActiveEntitlements) {
      return res.status(403).json(subscriptionRequiredPayload("tipManagement"));
    }
    return next();
  };
}

export function requireFeature(featureKey: FeatureKey) {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (subscriptionBypass(req)) {
      return next();
    }
    const uid = req.user?.userId ?? req.user?.id;
    if (!uid) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const businessId = await resolveBusinessIdForRequest(req);
    if (!businessId) {
      return res.status(403).json({ message: "Insufficient permissions" });
    }
    const state = await resolveSubscriptionEntitlements(businessId);
    if (hasFeatureForEntitlements(state, featureKey)) {
      return next();
    }
    return res.status(403).json(featureAccessDeniedPayload(state, featureKey));
  };
}

export async function enforceFeatureForRequest(
  req: Request,
  res: Response,
  featureKey: FeatureKey,
): Promise<boolean> {
  if (subscriptionBypass(req)) return true;
  const businessId = await resolveBusinessIdForRequest(req);
  if (!businessId) {
    res.status(403).json({ message: "Insufficient permissions" });
    return false;
  }
  const state = await resolveSubscriptionEntitlements(businessId);
  if (hasFeatureForEntitlements(state, featureKey)) return true;
  res.status(403).json(featureAccessDeniedPayload(state, featureKey));
  return false;
}
