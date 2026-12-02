/**
 * Plan copy must match the entitlement matrix (2026-12-02: location / table QR are Pro) and say
 * the same thing in English and German.
 * Run: node ./backend/node_modules/tsx/dist/cli.mjs ./src/app/data/pricingPlanCopy.runtime.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hasFeature } from "@/app/lib/subscriptionCapabilities";

type Json = Record<string, unknown>;
const load = (lang: string) =>
  JSON.parse(readFileSync(new URL(`../../i18n/locales/${lang}.json`, import.meta.url), "utf8")) as Json;
const en = load("en");
const de = load("de");
const at = (root: Json, path: string) =>
  path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Json)[k] : undefined), root) as Json;

const PLAN_BLOCKS = [
  "staticPages.pricing.tiers",
  "staticPages.pricing.audience.operations.tiers",
  "staticPages.pricing.audience.solo.tiers",
  "staticPages.pricing.industryCopy.hotel.tiers",
  "staticPages.pricing.industryCopy.logistics.tiers",
  "staticPages.pricing.industryCopy.midwife.tiers",
  "staticPages.pricing.industryCopy.freelancer.tiers",
  "business.billing.subscriptionSummary.included",
  "business.billing.planComparison",
  "business.billing.plans",
  "subscription.features.locationQr",
  "subscription.features.tableQr",
];

// 1. EN and DE have the same keys and the same non-empty slots (empty = omitted bullet).
function shape(o: unknown, prefix = ""): string[] {
  if (!o || typeof o !== "object") return [`${prefix}=${o === "" ? "empty" : "text"}`];
  return Object.entries(o as Json).flatMap(([k, v]) => shape(v, prefix ? `${prefix}.${k}` : k));
}
for (const p of PLAN_BLOCKS) {
  assert.ok(at(en, p) && at(de, p), `missing block ${p}`);
  assert.deepEqual(shape(at(de, p)).sort(), shape(at(en, p)).sort(), `EN/DE shape differs: ${p}`);
}

// 2. Basic advertises nothing that the matrix gives to Pro only.
assert.equal(hasFeature("basic", "locationQr"), false);
assert.equal(hasFeature("basic", "tableQr"), false);
assert.equal(hasFeature("basic", "csvExport"), false);
const basicText = (root: Json) =>
  PLAN_BLOCKS.filter((p) => !p.startsWith("subscription.features"))
    .map((p) => at(root, p))
    .map((block) => JSON.stringify(block.basic ?? block.starter ?? ""))
    .join(" ");
const enBasic = basicText(en);
const deBasic = basicText(de);
for (const banned of [/\btables?\b/i, /\blocations?\b/i, /export/i, /tripadvisor/i, /unlimited/i]) {
  assert.ok(!banned.test(enBasic), `EN Basic still claims ${banned}: ${enBasic}`);
}
for (const banned of [/tisch/i, /standort/i, /export/i, /tripadvisor/i, /unbegrenzt/i]) {
  assert.ok(!banned.test(deBasic), `DE Basic still claims ${banned}: ${deBasic}`);
}

// 3. Pro advertises location + table QR; Enterprise keeps "everything in Pro".
const proText = (root: Json) =>
  [at(root, "staticPages.pricing.tiers.business"), at(root, "business.billing.plans.premium"), at(root, "business.billing.planComparison.pro")]
    .map((b) => JSON.stringify(b))
    .join(" ");
assert.ok(/location/i.test(proText(en)) && /table/i.test(proText(en)), "EN Pro must mention location + table QR");
assert.ok(/standort/i.test(proText(de)) && /tisch/i.test(proText(de)), "DE Pro must mention Standort + Tisch QR");
assert.equal(at(en, "business.billing.plans.enterprise").f0, "Everything in Pro");
assert.equal(at(de, "business.billing.plans.enterprise").f0, "Alles aus Pro");

// 4. Upgrade copy for the locked features names Pro, in both languages.
for (const key of ["locationQr", "tableQr"]) {
  assert.ok(/pro/i.test(JSON.stringify(at(en, `subscription.features.${key}`))), `EN ${key} upgrade copy names Pro`);
  assert.ok(/pro/i.test(JSON.stringify(at(de, `subscription.features.${key}`))), `DE ${key} upgrade copy names Pro`);
}

// 5. Team size (Basic: 10 active members incl. pending invitations; Pro: unlimited) is on the cards that
//    actually render: the public pricing card and the subscription-page comparison (both languages).
import("./pricingConfig").then(async ({ buildPricingTierFeatures }) => {
  const { buildBillingPlanComparisonFeatures } = await import("./billingPlanComparisonFeatures");
  for (const [lang, root, basicRe, proRe] of [
    ["en", en, /up to 10 active team members/i, /unlimited team members/i],
    ["de", de, /bis zu 10 aktive teammitglieder/i, /unbegrenzte teammitglieder/i],
  ] as const) {
    const t = ((key: string) => {
      const v = at(root, key) as unknown;
      return typeof v === "string" ? v : key;
    }) as never;
    const pub = { starter: buildPricingTierFeatures(t, "starter"), business: buildPricingTierFeatures(t, "business") };
    const sub = { starter: buildBillingPlanComparisonFeatures(t, "starter"), business: buildBillingPlanComparisonFeatures(t, "business") };
    assert.ok(pub.starter.some((f) => basicRe.test(f)), `${lang} public Basic card shows the 10-member limit`);
    assert.ok(sub.starter.some((f) => basicRe.test(f)), `${lang} subscription Basic card shows the 10-member limit`);
    assert.ok(pub.starter.some((f) => /pending|ausstehend/i.test(f) && basicRe.test(f)), `${lang} Basic card mentions pending invitations`);
    assert.ok(pub.business.some((f) => proRe.test(f)), `${lang} public Pro card shows an unlimited team`);
    assert.ok(sub.business.some((f) => proRe.test(f)), `${lang} subscription Pro card shows an unlimited team`);
    assert.ok(!pub.starter.some((f) => proRe.test(f)), `${lang} Basic never claims an unlimited team`);
  }
  console.log("pricing-plan-copy: OK");
});
