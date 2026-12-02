/**
 * Phase 2 — subscription vs capability vs quota error payload semantics.
 * Run: npm run test:subscription-entitlement-payload --prefix backend
 */
import "dotenv/config";
import "../src/loadEnv.js";
import { BusinessSubscriptionTier } from "@prisma/client";
import {
  capabilitiesForTier,
  getPlanLimitsForTier,
} from "../src/config/subscriptionCapabilities.js";
import {
  EMPTY_SUBSCRIPTION_ENTITLEMENTS,
  PLAN_CAPABILITY_REQUIRED_CODE,
  PLAN_LIMIT_EXCEEDED_CODE,
  SUBSCRIPTION_REQUIRED_CODE,
  featureAccessDeniedPayload,
  planLimitExceededPayload,
  subscriptionRequiredPayload,
  type SubscriptionEntitlementState,
} from "../src/services/subscriptionEntitlement.service.js";
import { prisma } from "../src/prisma.js";

const results: string[] = [];
const pass = (m: string) => results.push(`PASS: ${m}`);
const fail = (m: string) => results.push(`FAIL: ${m}`);

const INTERNAL_LEAK =
  /premium|enterprise|employeeGoals|tableQr|SUBSCRIPTION_REQUIRED|PLAN_LIMIT_EXCEEDED|PLAN_CAPABILITY_REQUIRED|\bbasic\b/i;

function entitledBasicState(): SubscriptionEntitlementState {
  return {
    status: "active",
    plan: "basic",
    capabilities: capabilitiesForTier(BusinessSubscriptionTier.basic),
    limits: getPlanLimitsForTier(BusinessSubscriptionTier.basic),
    subscriptionTier: BusinessSubscriptionTier.basic,
    hasActiveEntitlements: true,
    accessSource: "subscription",
    sponsoredProgrammeKey: null,
  };
}

function assertFriendlyMessage(label: string, message: string): boolean {
  if (!message.trim()) {
    fail(`${label}: empty user message`);
    return false;
  }
  if (INTERNAL_LEAK.test(message)) {
    fail(`${label}: user message leaked internal value: ${message}`);
    return false;
  }
  return true;
}

let ok = true;

const noEntitlement = subscriptionRequiredPayload("employeeGoals");
if (
  noEntitlement.code === SUBSCRIPTION_REQUIRED_CODE &&
  /active subscription is required/i.test(noEntitlement.message) &&
  assertFriendlyMessage("no entitlement", noEntitlement.message)
) {
  pass("no entitlement → SUBSCRIPTION_REQUIRED + active-subscription copy");
} else {
  fail("no entitlement payload");
  ok = false;
}

const missingPro = featureAccessDeniedPayload(entitledBasicState(), "employeeGoals");
if (
  missingPro.code === PLAN_CAPABILITY_REQUIRED_CODE &&
  /available on Pro/i.test(missingPro.message) &&
  !/active subscription is required/i.test(missingPro.message) &&
  assertFriendlyMessage("missing Pro capability", missingPro.message)
) {
  pass("entitled Basic missing Pro capability → PLAN_CAPABILITY_REQUIRED, not subscription-required");
} else {
  fail(`missing Pro capability payload: ${JSON.stringify(missingPro)}`);
  ok = false;
}

const noSubSameFeature = featureAccessDeniedPayload(EMPTY_SUBSCRIPTION_ENTITLEMENTS, "employeeGoals");
if (
  noSubSameFeature.code === SUBSCRIPTION_REQUIRED_CODE &&
  /active subscription is required/i.test(noSubSameFeature.message)
) {
  pass("unentitled + missing capability still uses subscription-required");
} else {
  fail("unentitled featureAccessDeniedPayload drifted");
  ok = false;
}

const tableQuota = planLimitExceededPayload("tables", BusinessSubscriptionTier.basic);
if (
  tableQuota.code === PLAN_LIMIT_EXCEEDED_CODE &&
  tableQuota.limit === 0 &&
  /table limit/i.test(tableQuota.message) &&
  !/active subscription is required/i.test(tableQuota.message) &&
  !/multi-location/i.test(tableQuota.message) &&
  assertFriendlyMessage("table quota", tableQuota.message)
) {
  pass("table quota payload remains PLAN_LIMIT_EXCEEDED (Basic maxTables 0 — tableQr is Pro; defensive message)");
} else {
  fail(`table quota payload: ${JSON.stringify(tableQuota)}`);
  ok = false;
}

const locationQuota = planLimitExceededPayload("locations", BusinessSubscriptionTier.basic);
if (
  locationQuota.code === PLAN_LIMIT_EXCEEDED_CODE &&
  /location limit/i.test(locationQuota.message) &&
  !/one location/i.test(locationQuota.message) &&
  !/active subscription is required/i.test(locationQuota.message) &&
  assertFriendlyMessage("location quota", locationQuota.message)
) {
  pass("location quota → PLAN_LIMIT_EXCEEDED, distinct from subscription-required");
} else {
  fail(`location quota payload: ${JSON.stringify(locationQuota)}`);
  ok = false;
}

const basicLimits = getPlanLimitsForTier(BusinessSubscriptionTier.basic);
const proLimits = getPlanLimitsForTier(BusinessSubscriptionTier.premium);
if (basicLimits.maxLocations === 0 && basicLimits.maxTables === 0) {
  pass("Basic limits: 0 locations / 0 tables (venue management is Pro)");
} else {
  fail(`Basic limits drifted: ${JSON.stringify(basicLimits)}`);
  ok = false;
}
if (proLimits.maxLocations == null && proLimits.maxTables == null) {
  pass("Pro location/table limits remain unlimited");
} else {
  fail(`Pro limits drifted: ${JSON.stringify(proLimits)}`);
  ok = false;
}

const basicCaps = capabilitiesForTier(BusinessSubscriptionTier.basic);
const proCaps = capabilitiesForTier(BusinessSubscriptionTier.premium);
if (
  !basicCaps.includes("tableQr") &&
  !basicCaps.includes("locationQr") &&
  basicCaps.includes("employeeQr") &&
  proCaps.includes("tableQr") &&
  proCaps.includes("locationQr") &&
  !basicCaps.includes("multiLocation") &&
  !basicCaps.includes("employeeGoals")
) {
  pass("Basic keeps employeeQr; tableQr, locationQr, multiLocation and employeeGoals are Pro");
} else {
  fail("Basic capability matrix drifted");
  ok = false;
}

console.log("Phase 2 entitlement payload semantics\n");
console.log(results.join("\n"));
if (!ok) {
  console.error("\nRESULT: FAIL");
  process.exitCode = 1;
} else {
  console.log("\nRESULT: PASS");
}

void prisma.$disconnect();
