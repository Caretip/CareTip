/**
 * Team slot usage for the Team page (Basic: 10 occupied slots, pending invitations included).
 * Mirrors the server rule (countOccupiedEmployeeSlots): a slot is held by every roster row that is
 * switched on — the manager roster already excludes removed (isDeleted) staff. The server stays
 * the authority; this only drives the counter, the disabled buttons and the upgrade prompt.
 */
import {
  getPlanLimitsForTier,
  type BusinessSubscriptionTier,
  type PlanLimits,
} from "@/app/lib/subscriptionCapabilities";

export type StaffSlotUsage = {
  occupied: number;
  /** null = no team limit (Pro / Enterprise / unlimited sponsored profile). */
  limit: number | null;
  /** null when unlimited; never negative (0 when at or over the limit). */
  remaining: number | null;
  /** occupied >= limit: no add, invite or reactivation. */
  atLimit: boolean;
  /** occupied > limit (e.g. after a Pro → Basic downgrade): nobody is switched off automatically. */
  overLimit: boolean;
  /** Pending invitations holding a slot (part of `occupied`). */
  pendingHoldingSlot: number;
};

type RosterRow = { isActive: boolean; activationStatus?: string | null };

/** `limits` from the entitlement payload; falls back to the tier table when an older payload lacks the field. */
export function resolveMaxActiveEmployees(
  limits: Partial<PlanLimits> | null | undefined,
  tier: BusinessSubscriptionTier | null | undefined,
): number | null {
  if (limits && limits.maxActiveEmployees !== undefined) return limits.maxActiveEmployees;
  return getPlanLimitsForTier(tier).maxActiveEmployees;
}

export function computeStaffSlotUsage(roster: readonly RosterRow[], limit: number | null): StaffSlotUsage {
  const holding = roster.filter((e) => e.isActive === true);
  const occupied = holding.length;
  const pendingHoldingSlot = holding.filter(
    (e) => e.activationStatus === "pending_activation" || e.activationStatus === "pending_verification",
  ).length;
  if (limit === null) {
    return { occupied, limit: null, remaining: null, atLimit: false, overLimit: false, pendingHoldingSlot };
  }
  return {
    occupied,
    limit,
    remaining: Math.max(0, limit - occupied),
    atLimit: occupied >= limit,
    overLimit: occupied > limit,
    pendingHoldingSlot,
  };
}

/** Turning a switched-off employee back on needs a free slot; switching off never does. */
export function canReactivateWithin(usage: StaffSlotUsage): boolean {
  return !usage.atLimit;
}
