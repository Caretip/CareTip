/**
 * Job titles are stored as canonical English values (e.g. "Waiter") and must be shown translated
 * wherever they appear, guest pages included (Fanny, 02.12 update: "Kellner" chosen in a German
 * dashboard showed up as an English title on the guest payment confirmation).
 * Run: node ./backend/node_modules/tsx/dist/cli.mjs ./src/app/lib/staffRoleLabel.runtime.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { STANDARD_STAFF_ROLE_VALUES } from "../../../backend/src/config/staffRolePresets";
import {
  STANDARD_STAFF_ROLE_OPTIONS,
  formatStaffRoleLabel,
  isPresetStaffRole,
  staffRoleMatchesQuery,
} from "./staffRoleLabel";
import * as venueOptions from "./businessVenueOptions";

type Json = Record<string, unknown>;
const load = (lang: string) =>
  JSON.parse(readFileSync(new URL(`../../i18n/locales/${lang}.json`, import.meta.url), "utf8")) as Json;
const tFor = (root: Json) =>
  ((key: string, opts?: { defaultValue?: string }) => {
    const v = key.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Json)[k] : undefined), root);
    return typeof v === "string" ? v : (opts?.defaultValue ?? key);
  }) as never;
const tEn = tFor(load("en"));
const tDe = tFor(load("de"));

// 1. Frontend presets = backend presets (the server decides what counts as a standard title).
assert.deepEqual(STANDARD_STAFF_ROLE_OPTIONS.map((o) => o.value), [...STANDARD_STAFF_ROLE_VALUES]);

// 2. Every standard title has a real label in both languages (no key echo, no empty string).
for (const { value, labelKey } of STANDARD_STAFF_ROLE_OPTIONS) {
  for (const [lang, t] of [["en", tEn], ["de", tDe]] as const) {
    const label = formatStaffRoleLabel(value, t);
    assert.ok(label && label !== labelKey, `${lang} label for ${value}`);
  }
}

// 3. The reported case: "Kellner" is stored as "Waiter"; German shows Kellner, English shows Waiter.
assert.equal(formatStaffRoleLabel("Waiter", tDe), "Kellner");
assert.equal(formatStaffRoleLabel("Waiter", tEn), "Waiter");
assert.equal(formatStaffRoleLabel("Waitress", tDe), "Kellnerin");
assert.equal(formatStaffRoleLabel("Server", tDe), "Service");
assert.equal(formatStaffRoleLabel("Server", tEn), "Server");
assert.equal(formatStaffRoleLabel(" Waiter ", tDe), "Kellner", "stored value with stray spaces");

// 4. Custom titles are shown exactly as typed, in every language; empty stays empty.
for (const t of [tEn, tDe]) {
  assert.equal(formatStaffRoleLabel("Rezeption Nachtschicht", t), "Rezeption Nachtschicht");
  assert.equal(formatStaffRoleLabel("waiter", t), "waiter", "only exact standard values are translated");
  assert.equal(formatStaffRoleLabel("", t), "");
  assert.equal(formatStaffRoleLabel(null, t), "");
}
assert.equal(isPresetStaffRole("Rezeption Nachtschicht"), false);

// 5. Guest search finds staff by the translated title and by the stored value.
assert.equal(staffRoleMatchesQuery("Waiter", "kellner", tDe), true);
assert.equal(staffRoleMatchesQuery("Waiter", "waiter", tDe), true);
assert.equal(staffRoleMatchesQuery("Waiter", "chef", tDe), false);
assert.equal(staffRoleMatchesQuery("Rezeption Nachtschicht", "nacht", tEn), true);

// 6. The dashboard keeps using the same helpers (one implementation, re-exported).
assert.equal(venueOptions.formatStaffRoleLabel, formatStaffRoleLabel);
assert.equal(venueOptions.isPresetStaffRole, isPresetStaffRole);

console.log("staff-role-label: OK");
