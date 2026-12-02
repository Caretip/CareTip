/**
 * Location QR / area (table) QR / venue management are Pro (2026-12-02).
 * Checks the sidebar + mobile QR Studio lock rules and the frontend plan-matrix mirror.
 * Run: node ./backend/node_modules/tsx/dist/cli.mjs ./src/app/components/business/sidebar/sidebarNavLock.runtime.ts
 */
import assert from "node:assert/strict";
import {
  capabilitiesForTier as backendCapabilitiesForTier,
  getPlanLimitsForTier as backendPlanLimits,
} from "../../../../../backend/src/config/subscriptionCapabilities";
import {
  capabilitiesForTier as frontendCapabilitiesForTier,
  getPlanLimitsForTier,
  hasFeature,
  minimumTierForFeature,
  type BusinessSubscriptionTier,
  type FeatureKey,
} from "@/app/lib/subscriptionCapabilities";
import { getFeatureCatalog } from "@/app/lib/subscriptionFeatureCatalog";
import {
  businessDashboardNavItems,
  businessSidebarNavEntries,
  qrStudioSubNavItems,
  QR_STUDIO_BASE,
} from "../businessDashboardNav";
import { planLabelKeyForFeature, resolveSidebarNavLock, type SidebarNavEntitlementView } from "./sidebarNavLock";

function view(tier: BusinessSubscriptionTier | null): SidebarNavEntitlementView {
  return {
    ready: true,
    hasActiveEntitlements: tier !== null,
    hasFeature: (key: FeatureKey) => hasFeature(tier, key),
  };
}

const basic = view("basic");
const pro = view("premium");
const enterprise = view("enterprise");
const none = view(null);

// 1. Plan matrix mirror matches the backend (server stays the source of truth).
for (const tier of ["basic", "premium", "enterprise"] as const) {
  for (const cap of ["locationQr", "tableQr", "employeeQr"] as const) {
    assert.equal(
      hasFeature(tier, cap),
      backendCapabilitiesForTier(tier).includes(cap),
      `frontend/backend drift: ${tier} ${cap}`,
    );
  }
  assert.deepEqual(getPlanLimitsForTier(tier), backendPlanLimits(tier), `limits drift: ${tier}`);
}
// Full matrix: the frontend mirror lists exactly the backend capabilities per tier (no drift).
for (const tier of ["basic", "premium", "enterprise"] as const) {
  assert.deepEqual(
    [...frontendCapabilitiesForTier(tier)].sort(),
    [...backendCapabilitiesForTier(tier)].sort(),
    `full capability drift: ${tier}`,
  );
}
// Custom job titles are a Basic capability (02.12 update) on both sides.
assert.equal(hasFeature("basic", "customJobTitles"), true);
assert.ok(backendCapabilitiesForTier("basic").includes("customJobTitles"));
assert.equal(getFeatureCatalog("customJobTitles").requiredTier, "basic");
assert.equal(hasFeature("basic", "locationQr"), false);
assert.equal(hasFeature("basic", "tableQr"), false);
assert.equal(hasFeature("basic", "employeeQr"), true);
assert.equal(minimumTierForFeature("locationQr"), "premium");
assert.equal(minimumTierForFeature("tableQr"), "premium");
assert.equal(getFeatureCatalog("locationQr").requiredTier, "premium");
assert.equal(getFeatureCatalog("tableQr").requiredTier, "premium");
assert.equal(planLabelKeyForFeature("tableQr"), "dashboardNav.business.planLabels.business");

// 2. Nav config carries the feature keys.
const qrItem = (suffix: string) => qrStudioSubNavItems.find((i) => i.href === `${QR_STUDIO_BASE}/${suffix}`)!;
assert.equal((qrItem("tables") as { featureKey?: FeatureKey }).featureKey, "tableQr");
assert.equal((qrItem("locations") as { featureKey?: FeatureKey }).featureKey, "locationQr");
for (const open of ["business", "employees", "print", "orders"]) {
  assert.equal((qrItem(open) as { featureKey?: FeatureKey }).featureKey, undefined, `${open} stays unrestricted`);
}
const locationsLink = businessSidebarNavEntries.find((e) => e.id === "locations");
assert.ok(locationsLink && locationsLink.type === "link");
assert.equal(locationsLink.featureKey, "locationQr");
assert.equal(
  businessDashboardNavItems.find((i) => i.href === "/dashboard/locations")?.featureKey,
  "locationQr",
);

// 3. Basic: the three entry points lock and open the upgrade dialog for the right feature.
const lockOf = (href: string, featureKey: FeatureKey | undefined, groupId: string | undefined, v: SidebarNavEntitlementView) =>
  resolveSidebarNavLock(href, featureKey, groupId, v);
for (const [href, key, group] of [
  ["/dashboard/locations", "locationQr", undefined],
  [`${QR_STUDIO_BASE}/tables`, "tableQr", "qr-studio"],
  [`${QR_STUDIO_BASE}/locations`, "locationQr", "qr-studio"],
] as const) {
  const lock = lockOf(href, key, group, basic);
  assert.equal(lock.locked, true, `basic ${href} locked`);
  assert.equal(lock.reason, "upgrade_required");
  assert.equal(lock.dialogFeatureKey, key);
  for (const [label, v] of [["pro", pro], ["enterprise", enterprise]] as const) {
    assert.equal(lockOf(href, key, group, v).locked, false, `${label} ${href} open`);
  }
}

// 3b. Customer feedback (Pro): same padlock on the top-level Customers link.
const customersLink = businessSidebarNavEntries.find((e) => e.id === "customers");
assert.ok(customersLink && customersLink.type === "link");
assert.equal(customersLink.featureKey, "customerFeedback");
assert.equal(lockOf(customersLink.href, "customerFeedback", undefined, basic).locked, true, "basic customers locked");
assert.equal(lockOf(customersLink.href, "customerFeedback", undefined, basic).dialogFeatureKey, "customerFeedback");
assert.equal(lockOf(customersLink.href, "customerFeedback", undefined, pro).locked, false, "pro customers open");

// 4. Unrestricted QR Studio sections stay open on every plan (even with no subscription).
for (const suffix of ["business", "employees", "print", "orders"]) {
  for (const v of [basic, pro, none]) {
    assert.equal(lockOf(`${QR_STUDIO_BASE}/${suffix}`, undefined, "qr-studio", v).locked, false, suffix);
  }
}
assert.equal(lockOf(`${QR_STUDIO_BASE}/orders/abc`, undefined, "qr-studio", basic).locked, false, "order detail open");

// 5. No subscription at all: gated sections lock too (upgrade dialog), never a silent open.
assert.equal(lockOf("/dashboard/locations", "locationQr", undefined, none).locked, true);
assert.equal(lockOf(`${QR_STUDIO_BASE}/tables`, "tableQr", "qr-studio", none).locked, true);

// 6. Billing / settings / Stripe remain always open.
for (const href of ["/dashboard/billing/subscription", "/dashboard/settings?section=general", "/dashboard/stripe/connect"]) {
  assert.equal(lockOf(href, undefined, undefined, none).locked, false, href);
}

console.log("sidebar-nav-lock venue QR: OK");
