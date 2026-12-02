/**
 * Pricing-card copy must promise only what each plan grants (audited against the plan matrix on
 * 2026-12-02) and say the same thing in English and German. Location / Table QR and multi-location
 * stay Pro (owner decision, 2026-12-02); Basic max. 10 active employees; Pro unlimited.
 * Run: node ./backend/node_modules/tsx/dist/cli.mjs ./src/app/data/pricingPlanCopy.runtime.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getPlanLimitsForTier, hasFeature } from "@/app/lib/subscriptionCapabilities";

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

// 2. Entitlements behind the copy.
assert.equal(hasFeature("basic", "locationQr"), false, "Location QR stays Pro");
assert.equal(getPlanLimitsForTier("basic").maxLocations, 0);
assert.equal(getPlanLimitsForTier("basic").maxTables, 0);
assert.equal(hasFeature("basic", "tableQr"), false, "Basic: ohne Tisch- oder Bereichsaufteilung");
assert.equal(hasFeature("basic", "multiLocation"), false);
assert.equal(hasFeature("basic", "csvExport"), false);
assert.equal(hasFeature("basic", "customJobTitles"), true, "Basic: inkl. individueller Rollenbezeichnung");
assert.equal(getPlanLimitsForTier("basic").maxActiveEmployees, 10);
assert.equal(hasFeature("premium", "tableQr"), true);
assert.equal(hasFeature("premium", "multiLocation"), true);
assert.equal(getPlanLimitsForTier("premium").maxActiveEmployees, null);
assert.equal(at(en, "business.billing.plans.enterprise").f0, "Everything in Pro");
assert.equal(at(de, "business.billing.plans.enterprise").f0, "Alles aus Pro");

// 3. Upgrade copy for the location and table locks names Pro, in both languages.
for (const key of ["locationQr", "tableQr"]) {
  assert.ok(/pro/i.test(JSON.stringify(at(en, `subscription.features.${key}`))), `EN ${key} upgrade copy names Pro`);
  assert.ok(/pro/i.test(JSON.stringify(at(de, `subscription.features.${key}`))), `DE ${key} upgrade copy names Pro`);
}

// 4. The rendered pricing cards (public page + in-app billing): wording audited against the plan
//    matrix on 2026-12-02 (structure follows Fanny's "02.12 Update"; every claim is backed below).
const CARD = {
  de: {
    starter: [
      "1 Betrieb mit Haupt-QR-Code & Mitarbeiter-QR-Codes",
      "Bis zu 10 aktive Mitarbeiter (inkl. offener Einladungen) mit individueller Rollenbezeichnung",
      "Standard QR-Code-Design (ohne Standort-, Tisch- oder Bereichsaufteilung)",
      "Basis-Dashboard & Trinkgeldverwaltung",
      "Gedruckte QR-Codes bestellbar (Berechnung pro Bestellung)",
      "Standard-Support",
    ],
    business: [
      "Alle Basic-Funktionen enthalten",
      "Unbegrenzte Mitarbeiter",
      "Mehrere Standorte & Filialübersicht",
      "Standort-, Tisch- & Bereichs-QR-Codes mit Mitarbeiterzuweisung",
      "Google- & TripAdvisor-Bewertungsintegration pro Standort",
      "Monatlich 1 kostenlose Druckbestellung (bis zu 8 QR-Drucke inkl. Standardversand)",
      "Erweiterte Statistiken & CSV-Export",
      "Trinkgeldziele des Teams verfolgen, Rangliste & Auszeichnungen",
      "Persönlicher Ansprechpartner",
    ],
  },
  en: {
    starter: [
      "1 venue with main QR code & employee QR codes",
      "Up to 10 active employees (pending invites included) with custom role titles",
      "Standard QR Code Design (no location, table or area distribution)",
      "Basic Dashboard & Tip Management",
      "Printed QR codes available to order (charged per order)",
      "Standard Support",
    ],
    business: [
      "All Basic features included",
      "Unlimited employees",
      "Multi-location & Branch Overview",
      "Location, table & area QR codes with staff assignment",
      "Google & TripAdvisor Reviews integration per location",
      "1 free print order every month (up to 8 QR prints incl. standard shipping)",
      "Advanced Analytics & CSV Export",
      "Team Tip Goal Tracking, Leaderboard & Awards",
      "Dedicated Account Support",
    ],
  },
} as const;

// 5. Each claim is backed by the plan matrix (review links live on Location rows → Pro only).
const basicBacked: [string, boolean][] = [
  ["main + employee QR", hasFeature("basic", "employeeQr") && hasFeature("basic", "tipManagement")],
  ["custom role titles", hasFeature("basic", "customJobTitles")],
  ["team of 10", getPlanLimitsForTier("basic").maxActiveEmployees === 10],
  ["no location/table/area QR", !hasFeature("basic", "locationQr") && !hasFeature("basic", "tableQr")],
  ["pay-per-print orders", hasFeature("basic", "physicalQrPrinting") && !hasFeature("basic", "physicalQrPrintingIncluded")],
];
const proBacked: [string, boolean][] = [
  ["unlimited employees", getPlanLimitsForTier("premium").maxActiveEmployees === null],
  ["multi-location", hasFeature("premium", "multiLocation") && getPlanLimitsForTier("premium").maxLocations === null],
  ["location + table QR", hasFeature("premium", "locationQr") && hasFeature("premium", "tableQr")],
  ["review links per location", hasFeature("premium", "locationQr")],
  ["monthly free print order", hasFeature("premium", "physicalQrPrintingIncluded")],
  ["analytics + CSV", hasFeature("premium", "advancedAnalytics") && hasFeature("premium", "csvExport")],
  ["goals, leaderboard, awards", hasFeature("premium", "employeeGoals") && hasFeature("premium", "advancedAnalytics")],
];
for (const [claim, ok] of [...basicBacked, ...proBacked]) assert.ok(ok, `card claim not backed by the plan matrix: ${claim}`);
for (const lang of ["en", "de"] as const) {
  const basic = JSON.stringify(CARD[lang].starter);
  assert.ok(!/tripadvisor|google/i.test(basic), `${lang} Basic must not promise review links (need a location)`);
  assert.ok(!/hardware|holz|wooden|kostenlos|free print/i.test(basic), `${lang} Basic must not promise free hardware`);
}

// 6. Enterprise (audit F8): API / POS / PMS integrations are not built — only "on request, subject
//    to agreement", never advertised as existing functionality (cards, descriptions, catalog copy).
for (const [lang, root, onRequest] of [["en", en, /on request/i], ["de", de, /auf Anfrage/i]] as const) {
  const texts = [
    ...Object.entries(at(root, "staticPages.pricing.tiers.enterprise")).map(([, v]) => String(v)),
    String(at(root, "staticPages.pricing.industryCopy.logistics.tiers.enterprise").description),
    String(at(root, "business.billing.plans.enterprise").f6),
    ...Object.values(at(root, "subscription.features.apiAccess")).map(String),
  ];
  for (const text of texts) {
    if (/\b(API|POS|PMS)\b|Kassensystem|integration|Anbindung/i.test(text)) {
      assert.ok(onRequest.test(text) || /^(Scope|Umfang)/.test(text), `${lang} Enterprise integration claim must say on request: "${text}"`);
    }
  }
  assert.ok(!/REST[- ]API/i.test(JSON.stringify(at(root, "subscription.features.apiAccess"))), `${lang} no "REST API access" claim`);
}

import("./pricingConfig").then(({ buildPricingTierFeatures }) => {
  for (const [lang, root] of [["en", en], ["de", de]] as const) {
    const t = ((key: string) => {
      const v = at(root, key) as unknown;
      return typeof v === "string" ? v : key;
    }) as never;
    assert.deepEqual(buildPricingTierFeatures(t, "starter"), [...CARD[lang].starter], `${lang} Basic card`);
    assert.deepEqual(buildPricingTierFeatures(t, "business"), [...CARD[lang].business], `${lang} Pro card`);
  }
  console.log("pricing-plan-copy: OK");
});
