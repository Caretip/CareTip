/**
 * Phase B.2.1 — Backend entitlement enforcement runtime checks.
 * Run: npm run test:subscription-b2
 */
import "dotenv/config";
import "../src/loadEnv.js";
import { BusinessSubscriptionTier } from "@prisma/client";
import bcrypt from "bcrypt";
import { prisma } from "../src/prisma.js";
import {
  businessTipsQueryRequiresAdvancedAnalytics,
  employeeTipsListQueryRequiresAdvancedAnalytics,
  type FeatureKey,
  type SubscriptionCapability,
  capabilitiesForTier,
  hasSubscriptionCapability,
} from "../src/config/subscriptionCapabilities.js";
import { buildNestedSubscriptionCreateData } from "../src/services/subscription.service.js";
import {
  PLAN_CAPABILITY_REQUIRED_CODE,
  getSubscriptionTierForBusinessId,
  hasFeature,
  hasFeatureForTier,
  isEntitlementDeniedError,
  maskEmployeeGoalsInResponse,
} from "../src/services/subscriptionEntitlement.service.js";
import { createLocationForBusinessUser, deleteLocationForBusinessUser, listLocationsForBusinessUser, updateLocationForBusinessUser } from "../src/services/locations.service.js";
import { createTableForBusinessUser, listTablesForBusinessUser } from "../src/services/tables.service.js";
import { updateManagerBusinessProfile } from "../src/services/business.service.js";
import { assertJobTitleAllowedForBusiness } from "../src/services/employee.service.js";

const BASIC_CAPS: SubscriptionCapability[] = [
  "tipManagement",
  "employeeQr",
  "basicAnalytics",
  "qrTemplates",
  "physicalQrPrinting",
  "teamManagement",
  // Fanny 02.12 update: individual role designations (custom job titles) are included on Basic.
  "customJobTitles",
];

/** locationQr / tableQr moved to Pro on 2026-12-02 (venue management + area QR). */
const PRO_ONLY_CAPS: FeatureKey[] = [
  "locationQr",
  "tableQr",
  "brandingCustomization",
  "advancedAnalytics",
  "csvExport",
  "multiLocation",
  "employeeGoals",
  "customerFeedback",
];

const results: string[] = [];
const pass = (m: string) => results.push(`PASS: ${m}`);
const fail = (m: string) => results.push(`FAIL: ${m}`);

async function createTestBusiness(
  tier: BusinessSubscriptionTier,
): Promise<{ businessId: string; userId: string }> {
  const tag = `b2-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const passwordHash = await bcrypt.hash("TestPass1!", 10);
  const user = await prisma.user.create({
    data: {
      email: `${tag}@caretip-test.local`,
      passwordHash,
      role: "MANAGER",
      emailVerified: true,
      business: {
        create: {
          name: `${tag} venue`,
          slug: `${tag}-venue`,
          subscriptionTier: tier,
          subscription: {
            create: buildNestedSubscriptionCreateData({
              subscriptionTier: tier,
              source: "email_signup",
            }),
          },
        },
      },
    },
    include: { business: true },
  });
  if (!user.business) throw new Error("business missing after create");
  return { businessId: user.business.id, userId: user.id };
}

async function createUnentitledTestBusiness(): Promise<{ businessId: string; userId: string }> {
  const tag = `b2-none-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const passwordHash = await bcrypt.hash("TestPass1!", 10);
  const user = await prisma.user.create({
    data: {
      email: `${tag}@caretip-test.local`,
      passwordHash,
      role: "MANAGER",
      emailVerified: true,
      business: {
        create: {
          name: `${tag} venue`,
          slug: `${tag}-venue`,
        },
      },
    },
    include: { business: true },
  });
  if (!user.business) throw new Error("business missing after create");
  return { businessId: user.business.id, userId: user.id };
}

function testTierMatrix(): boolean {
  let ok = true;
  for (const feature of BASIC_CAPS) {
    if (!hasFeatureForTier(BusinessSubscriptionTier.basic, feature)) {
      fail(`basic must have capability ${feature}`);
      ok = false;
    }
    if (!hasFeatureForTier(BusinessSubscriptionTier.premium, feature)) {
      fail(`premium must have capability ${feature}`);
      ok = false;
    }
  }
  for (const feature of PRO_ONLY_CAPS) {
    if (hasFeatureForTier(BusinessSubscriptionTier.basic, feature)) {
      fail(`basic must not have pro capability ${feature}`);
      ok = false;
    }
    if (!hasFeatureForTier(BusinessSubscriptionTier.premium, feature)) {
      fail(`premium must have pro capability ${feature}`);
      ok = false;
    }
    if (!hasFeatureForTier(BusinessSubscriptionTier.enterprise, feature)) {
      fail(`enterprise must have pro capability ${feature}`);
      ok = false;
    }
  }
  if (ok) {
    pass("tier matrix: basic limited, pro advanced on premium+");
  }
  return ok;
}

function testTipsQueryHelpers(): boolean {
  let ok = true;
  if (!businessTipsQueryRequiresAdvancedAnalytics({ scope: "full" })) {
    fail("business tips: scope=full should require advanced analytics");
    ok = false;
  }
  if (!businessTipsQueryRequiresAdvancedAnalytics({ scope: "analytics" })) {
    fail("business tips: scope=analytics should require advanced analytics");
    ok = false;
  }
  if (businessTipsQueryRequiresAdvancedAnalytics({ range: "week" })) {
    fail("business tips: preset range only should not require advanced analytics");
    ok = false;
  }
  if (businessTipsQueryRequiresAdvancedAnalytics({ employeeId: "emp-1" })) {
    fail("business tips: employee filter must not require advanced analytics");
    ok = false;
  }
  if (businessTipsQueryRequiresAdvancedAnalytics({ locationId: "loc-1" })) {
    fail("business tips: location filter must not require advanced analytics");
    ok = false;
  }
  if (businessTipsQueryRequiresAdvancedAnalytics({ tableId: "tbl-1" })) {
    fail("business tips: table filter must not require advanced analytics");
    ok = false;
  }
  if (businessTipsQueryRequiresAdvancedAnalytics({ range: "custom" })) {
    fail("business tips: custom range must not require advanced analytics");
    ok = false;
  }
  if (employeeTipsListQueryRequiresAdvancedAnalytics({ range: "custom" })) {
    fail("employee tips list: custom range must not require advanced analytics");
    ok = false;
  }
  if (employeeTipsListQueryRequiresAdvancedAnalytics({ range: "month" })) {
    fail("employee tips list: preset month should not require advanced analytics");
    ok = false;
  }
  if (ok) pass("tips query helpers: filters operational, reporting scopes remain Pro");
  return ok;
}

function testMaskEmployeeGoals(): boolean {
  const masked = maskEmployeeGoalsInResponse(
    { goal: { id: "g1" }, monthlyGoal: 100, goalProgress: { percent: 100 }, tips: [] },
    false,
  );
  if (masked.goal !== null || masked.monthlyGoal !== null || masked.goalProgress !== null) {
    fail("maskEmployeeGoalsInResponse should null goal fields when disabled");
    return false;
  }
  const kept = maskEmployeeGoalsInResponse(
    { goal: { id: "g1" }, monthlyGoal: 100 },
    true,
  );
  if (kept.goal === null || kept.monthlyGoal === null) {
    fail("maskEmployeeGoalsInResponse should preserve goal fields when enabled");
    return false;
  }
  pass("maskEmployeeGoalsInResponse strips goals for basic tier responses");
  return true;
}

async function testMissingTierDefaultsNone(): Promise<boolean> {
  const tier = await getSubscriptionTierForBusinessId("nonexistent-business-id-b21");
  if (tier !== null) {
    fail(`missing business tier should be null, got ${tier}`);
    return false;
  }
  pass("getSubscriptionTierForBusinessId: missing business returns null");
  return true;
}

async function testHasFeatureDbTiers(): Promise<boolean> {
  const basic = await createTestBusiness(BusinessSubscriptionTier.basic);
  const premium = await createTestBusiness(BusinessSubscriptionTier.premium);
  const enterprise = await createTestBusiness(BusinessSubscriptionTier.enterprise);

  let ok = true;
  for (const feature of BASIC_CAPS) {
    if (!(await hasFeature(basic.businessId, feature))) {
      fail(`hasFeature DB: basic business should have ${feature}`);
      ok = false;
    }
  }
  for (const feature of PRO_ONLY_CAPS) {
    if (await hasFeature(basic.businessId, feature)) {
      fail(`hasFeature DB: basic business should not have ${feature}`);
      ok = false;
    }
    if (!(await hasFeature(premium.businessId, feature))) {
      fail(`hasFeature DB: premium business should have ${feature}`);
      ok = false;
    }
    if (!(await hasFeature(enterprise.businessId, feature))) {
      fail(`hasFeature DB: enterprise business should have ${feature}`);
      ok = false;
    }
  }
  if (ok) {
    pass("hasFeature(businessId): basic limited, pro features on premium + enterprise");
  }
  return ok;
}

/** Expects a Pro plan-capability denial (not subscription-required, not quota). */
function expectPlanCapabilityDenied(err: unknown, capability: string, label: string): boolean {
  if (!isEntitlementDeniedError(err)) {
    const msg = err instanceof Error ? err.message : String(err);
    fail(`${label}: expected entitlement error, got: ${msg}`);
    return false;
  }
  if (err.payload.code !== PLAN_CAPABILITY_REQUIRED_CODE) {
    fail(`${label}: expected PLAN_CAPABILITY_REQUIRED, got ${err.payload.code}`);
    return false;
  }
  if ((err.payload as { capability?: string }).capability !== capability) {
    fail(`${label}: expected capability ${capability}, got ${JSON.stringify(err.payload)}`);
    return false;
  }
  if (/active subscription is required/i.test(err.payload.message)) {
    fail(`${label}: must not use subscription-required copy`);
    return false;
  }
  return true;
}

async function testBasicLocationLocked(): Promise<boolean> {
  const { userId, businessId } = await createTestBusiness(BusinessSubscriptionTier.basic);
  try {
    await createLocationForBusinessUser(userId, "Primary site");
    fail("basic tier must not create a location (locationQr is Pro)");
    return false;
  } catch (err) {
    if (!expectPlanCapabilityDenied(err, "locationQr", "basic location create")) return false;
  }
  if ((await prisma.location.count({ where: { businessId } })) !== 0) {
    fail("basic location create: denied request must not write a row");
    return false;
  }
  pass("locations: basic create blocked with PLAN_CAPABILITY_REQUIRED (locationQr is Pro)");
  return true;
}

async function testMultiLocationPremiumUnlimited(): Promise<boolean> {
  const { userId } = await createTestBusiness(BusinessSubscriptionTier.premium);
  await createLocationForBusinessUser(userId, "Site A");
  await createLocationForBusinessUser(userId, "Site B");
  pass("multi-location: premium may create multiple locations");
  return true;
}

async function testTablesBasicLockedPremiumUnlimited(): Promise<boolean> {
  // Basic business with a legacy location from an earlier plan: tables still locked.
  const basic = await createTestBusiness(BusinessSubscriptionTier.basic);
  const legacy = await prisma.location.create({ data: { name: "Legacy dining room", businessId: basic.businessId } });
  try {
    await createTableForBusinessUser(basic.userId, { name: "Table 1", locationId: legacy.id });
    fail("basic tier must not create a table (tableQr is Pro)");
    return false;
  } catch (err) {
    if (!expectPlanCapabilityDenied(err, "tableQr", "basic table create")) return false;
  }
  const premium = await createTestBusiness(BusinessSubscriptionTier.premium);
  const loc = await createLocationForBusinessUser(premium.userId, "Dining room");
  await createTableForBusinessUser(premium.userId, { name: "Table 1", locationId: loc.id });
  await createTableForBusinessUser(premium.userId, { name: "Table 2", locationId: loc.id });
  await createTableForBusinessUser(premium.userId, { name: "Table 3", locationId: loc.id });
  pass("tables: basic blocked (PLAN_CAPABILITY_REQUIRED), premium may create multiple tables");
  return true;
}

async function testOperationalAccessWithoutEntitlement(): Promise<boolean> {
  const unentitled = await createUnentitledTestBusiness();
  const other = await createTestBusiness(BusinessSubscriptionTier.basic);
  const loc = await prisma.location.create({
    data: { name: "Owned site", businessId: unentitled.businessId },
  });
  await prisma.table.create({
    data: {
      name: "Owned table",
      locationId: loc.id,
      qrSlug: `t-${unentitled.businessId.slice(0, 12)}`,
    },
  });

  const listed = await listLocationsForBusinessUser(unentitled.userId);
  if (!listed.some((row) => row.id === loc.id)) {
    fail("unentitled manager must GET their own locations");
    return false;
  }
  const tables = await listTablesForBusinessUser(unentitled.userId);
  if (!tables.some((row) => row.name === "Owned table")) {
    fail("unentitled manager must GET their own tables");
    return false;
  }

  const renamed = await updateLocationForBusinessUser(unentitled.userId, loc.id, "Renamed site");
  if (renamed.name !== "Renamed site") {
    fail("unentitled manager must edit an owned location");
    return false;
  }

  try {
    await updateLocationForBusinessUser(other.userId, loc.id, "Hijack");
    fail("cross-business location update must be rejected");
    return false;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/not found/i.test(msg)) {
      fail(`cross-business update: unexpected error ${msg}`);
      return false;
    }
  }

  await updateManagerBusinessProfile(unentitled.userId, { name: "Unentitled venue" });

  await deleteLocationForBusinessUser(unentitled.userId, loc.id);
  const afterDelete = await listLocationsForBusinessUser(unentitled.userId);
  if (afterDelete.some((row) => row.id === loc.id)) {
    fail("owned location delete did not remove the row");
    return false;
  }

  // Service layer only: the HTTP PATCH/DELETE routes now require locationQr (Pro); see
  // venue-qr-pro-entitlements-runtime.ts for the route-level checks.
  pass("service-level GET/edit/delete locations+tables need no subscription (HTTP writes gated by locationQr)");
  return true;
}

async function testBasicProfileAndLegacyLocations(): Promise<boolean> {
  const { userId, businessId } = await createTestBusiness(BusinessSubscriptionTier.basic);
  await updateManagerBusinessProfile(userId, { name: "Basic profile venue" });
  const legacy = await prisma.location.create({ data: { name: "Legacy site", businessId } });
  const listed = await listLocationsForBusinessUser(userId);
  if (!listed.some((row) => row.id === legacy.id)) {
    fail("basic manager must still read a legacy location (data preserved)");
    return false;
  }
  try {
    await createLocationForBusinessUser(userId, "Another site");
    fail("basic manager must not create locations");
    return false;
  } catch (err) {
    if (!expectPlanCapabilityDenied(err, "locationQr", "basic second create")) return false;
  }
  pass("basic profile edit works; legacy location kept and readable; new locations blocked");
  return true;
}

/** Custom job titles are a Basic capability (02.12 update); a plan without entitlements is refused. */
async function testCustomJobTitlesOnBasic(): Promise<boolean> {
  const basic = await createTestBusiness(BusinessSubscriptionTier.basic);
  try {
    await assertJobTitleAllowedForBusiness(basic.businessId, "Rezeption Nachtschicht");
  } catch (err) {
    fail(`basic must allow a custom job title: ${String(err)}`);
    return false;
  }
  const none = await createUnentitledTestBusiness();
  let refused = false;
  try {
    await assertJobTitleAllowedForBusiness(none.businessId, "Rezeption Nachtschicht");
  } catch {
    refused = true;
  }
  if (!refused) {
    fail("a business without a plan must not create custom job titles");
    return false;
  }
  await assertJobTitleAllowedForBusiness(none.businessId, "Waiter");
  pass("custom job titles: allowed on Basic; refused without a plan; standard titles always allowed");
  return true;
}

async function main() {
  let ok = true;
  ok = (await testCustomJobTitlesOnBasic()) && ok;
  ok = testTierMatrix() && ok;
  ok = testTipsQueryHelpers() && ok;
  ok = testMaskEmployeeGoals() && ok;
  ok = (await testMissingTierDefaultsNone()) && ok;
  ok = (await testHasFeatureDbTiers()) && ok;
  ok = (await testBasicLocationLocked()) && ok;
  ok = (await testMultiLocationPremiumUnlimited()) && ok;
  ok = (await testTablesBasicLockedPremiumUnlimited()) && ok;
  ok = (await testOperationalAccessWithoutEntitlement()) && ok;
  ok = (await testBasicProfileAndLegacyLocations()) && ok;

  if (capabilitiesForTier(BusinessSubscriptionTier.basic).length !== BASIC_CAPS.length) {
    fail("basic tier capability count mismatch");
    ok = false;
  } else {
    pass("capabilitiesForTier: basic returns limited capability set");
  }

  console.log("Phase B.2.1 backend entitlements runtime checks\n");
  for (const line of results) {
    console.log(line);
  }

  if (!ok) {
    process.exitCode = 1;
    console.log("\nRESULT: FAIL");
    return;
  }
  console.log("\nRESULT: PASS");
}

void main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
