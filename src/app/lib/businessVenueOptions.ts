import {
  STAFF_ROLE_OTHER_VALUE,
  STANDARD_STAFF_ROLE_OPTIONS,
  formatStaffRoleLabel,
  isPresetStaffRole,
} from "./staffRoleLabel";
import { CARETIP_INDUSTRY_DEFINITIONS } from "../data/caretipIndustries";

/** Canonical business type values (stored on Business.businessType). */
export const BUSINESS_TYPE_OPTIONS = CARETIP_INDUSTRY_DEFINITIONS.filter((d) => d.showInOnboarding).map(
  (d) => ({
    value: d.storageValue,
    labelKey: d.onboardingLabelKey ?? d.labelKey,
  }),
);

export const BUSINESS_TYPE_I18N: Record<string, string> = Object.fromEntries(
  BUSINESS_TYPE_OPTIONS.map((opt) => [opt.value, opt.labelKey]),
);

/** Role presets and labels live in ./staffRoleLabel (also used by guest pages); re-exported here. */
export { STAFF_ROLE_OTHER_VALUE, STANDARD_STAFF_ROLE_OPTIONS, formatStaffRoleLabel, isPresetStaffRole };

/** @deprecated Prefer STANDARD_STAFF_ROLE_OPTIONS + optional Other for Pro+. */
export const STAFF_ROLE_OPTIONS = [
  ...STANDARD_STAFF_ROLE_OPTIONS,
  { value: STAFF_ROLE_OTHER_VALUE, labelKey: "business.staffPage.roleOther" },
] as const;

/** Distinct non-preset job titles already used by the team (reusable on Pro+). */
export function collectCustomStaffRoles(storedRoles: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of storedRoles) {
    const trimmed = raw.trim();
    if (!trimmed || isPresetStaffRole(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

export function resolveStaffRoleForForm(
  storedRole: string,
  knownCustomRoles: readonly string[] = [],
): { role: string; customRole: string } {
  const trimmed = storedRole.trim();
  if (!trimmed) return { role: "Server", customRole: "" };
  if (isPresetStaffRole(trimmed)) return { role: trimmed, customRole: "" };
  if (knownCustomRoles.some((r) => r.trim().toLowerCase() === trimmed.toLowerCase())) {
    return { role: trimmed, customRole: "" };
  }
  return { role: STAFF_ROLE_OTHER_VALUE, customRole: trimmed };
}

export function resolveStaffRoleForSave(role: string, customRole: string): string {
  if (role === STAFF_ROLE_OTHER_VALUE) {
    return customRole.trim();
  }
  return role.trim();
}
