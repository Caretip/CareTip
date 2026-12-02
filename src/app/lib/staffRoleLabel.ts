import type { TFunction } from "i18next";

/** Select value for a custom staff job title (stored as free text on Employee.jobTitle). */
export const STAFF_ROLE_OTHER_VALUE = "__other__";

/**
 * Standard CareTip job titles. The `value` is what is stored on Employee.jobTitle (canonical English,
 * language-independent); the label is translated wherever it is shown. Keep the value list in sync
 * with backend `staffRolePresets.ts`.
 */
export const STANDARD_STAFF_ROLE_OPTIONS = [
  { value: "Waiter", labelKey: "business.staffPage.roleWaiter" },
  { value: "Waitress", labelKey: "business.staffPage.roleWaitress" },
  { value: "Server", labelKey: "business.staffPage.roleServer" },
  { value: "Bartender", labelKey: "business.staffPage.roleBartender" },
  { value: "Barista", labelKey: "business.staffPage.roleBarista" },
  { value: "Chef", labelKey: "business.staffPage.roleChef" },
  { value: "Host", labelKey: "business.staffPage.roleHost" },
  { value: "Manager", labelKey: "business.staffPage.roleManager" },
  { value: "Receptionist", labelKey: "business.staffPage.roleReceptionist" },
  { value: "Housekeeper", labelKey: "business.staffPage.roleHousekeeper" },
  { value: "Cleaner", labelKey: "business.staffPage.roleCleaner" },
  { value: "Barber", labelKey: "business.staffPage.roleBarber" },
  { value: "Stylist", labelKey: "business.staffPage.roleStylist" },
  { value: "Nurse", labelKey: "business.staffPage.roleNurse" },
  { value: "Doctor", labelKey: "business.staffPage.roleDoctor" },
  { value: "Caregiver", labelKey: "business.staffPage.roleCaregiver" },
  { value: "Therapist", labelKey: "business.staffPage.roleTherapist" },
  { value: "Orderly", labelKey: "business.staffPage.roleOrderly" },
  { value: "Freelancer", labelKey: "business.staffPage.roleFreelancer" },
  { value: "Driver", labelKey: "business.staffPage.roleDriver" },
  { value: "Tour Guide", labelKey: "business.staffPage.roleTourGuide" },
  { value: "Technician", labelKey: "business.staffPage.roleTechnician" },
] as const;

const PRESET_LABEL_KEYS = new Map<string, string>(
  STANDARD_STAFF_ROLE_OPTIONS.map((opt) => [opt.value, opt.labelKey]),
);

export function isPresetStaffRole(role: string): boolean {
  return PRESET_LABEL_KEYS.has(role.trim());
}

/**
 * Display label for a stored job title in the current UI language: standard titles are translated
 * (e.g. stored "Waiter" → "Kellner" in German), custom titles are shown exactly as the business
 * typed them. Use this everywhere a job title is shown — dashboards and guest pages alike.
 */
export function formatStaffRoleLabel(role: string | null | undefined, t: TFunction): string {
  const trimmed = (role ?? "").trim();
  if (!trimmed) return "";
  const labelKey = PRESET_LABEL_KEYS.get(trimmed);
  if (labelKey) return t(labelKey, { defaultValue: trimmed });
  if (trimmed === STAFF_ROLE_OTHER_VALUE) return t("business.staffPage.roleOther");
  return trimmed;
}

/** Guest search: match the stored title and its translated label (a German guest types "Kellner"). */
export function staffRoleMatchesQuery(role: string | null | undefined, query: string, t: TFunction): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const raw = (role ?? "").toLowerCase();
  return raw.includes(q) || formatStaffRoleLabel(role, t).toLowerCase().includes(q);
}
