/**
 * Team page slot counter (Basic: 10 occupied slots, pending invitations included).
 * Run: node ./backend/node_modules/tsx/dist/cli.mjs ./src/app/lib/staffQuotaUi.runtime.ts
 */
import assert from "node:assert/strict";
import { getPlanLimitsForTier as backendLimits } from "../../../backend/src/config/subscriptionCapabilities";
import { getPlanLimitsForTier } from "@/app/lib/subscriptionCapabilities";
import { canReactivateWithin, computeStaffSlotUsage, resolveMaxActiveEmployees } from "./staffQuotaUi";
import { facebookOAuthCompleteErrorMessageKey } from "./facebookOAuthCompleteErrors";

const active = (n: number) => Array.from({ length: n }, () => ({ isActive: true, activationStatus: "active" }));
const pending = (n: number) => Array.from({ length: n }, () => ({ isActive: true, activationStatus: "pending_activation" }));
const off = (n: number) => Array.from({ length: n }, () => ({ isActive: false, activationStatus: "active" }));

// Frontend mirror matches the backend matrix.
for (const tier of ["basic", "premium", "enterprise"] as const) {
  assert.equal(getPlanLimitsForTier(tier).maxActiveEmployees, backendLimits(tier).maxActiveEmployees, tier);
}

// Limit resolution: payload wins; an older payload without the field falls back to the tier table.
assert.equal(resolveMaxActiveEmployees({ maxLocations: 0, maxTables: 0, maxActiveEmployees: 10 }, "basic"), 10);
assert.equal(resolveMaxActiveEmployees({ maxLocations: 0, maxTables: 0 }, "basic"), 10);
assert.equal(resolveMaxActiveEmployees({ maxLocations: null, maxTables: null }, "premium"), null);
assert.equal(resolveMaxActiveEmployees({ maxLocations: null, maxTables: null, maxActiveEmployees: null }, "basic"), null);

// 0 / 9 / 10 occupied; deactivated staff never count; pending invitations do.
let u = computeStaffSlotUsage(off(5), 10);
assert.deepEqual([u.occupied, u.remaining, u.atLimit], [0, 10, false]);
u = computeStaffSlotUsage([...active(7), ...pending(2), ...off(3)], 10);
assert.deepEqual([u.occupied, u.remaining, u.atLimit, u.pendingHoldingSlot], [9, 1, false, 2]);
assert.equal(canReactivateWithin(u), true);
u = computeStaffSlotUsage([...active(8), ...pending(2)], 10);
assert.deepEqual([u.occupied, u.remaining, u.atLimit, u.overLimit], [10, 0, true, false]);
assert.equal(canReactivateWithin(u), false);

// Downgraded Pro team: 15 kept, shown as over the limit, remaining never negative.
u = computeStaffSlotUsage(active(15), 10);
assert.deepEqual([u.occupied, u.remaining, u.atLimit, u.overLimit], [15, 0, true, true]);

// Pro / Enterprise: no counter, never at a limit.
u = computeStaffSlotUsage(active(40), null);
assert.deepEqual([u.limit, u.remaining, u.atLimit], [null, null, false]);

// Facebook sign-up refused for a full team has its own message.
assert.equal(facebookOAuthCompleteErrorMessageKey("team_unavailable"), "auth.oauth.facebookTeamUnavailable");

console.log("staff-quota-ui: OK");
