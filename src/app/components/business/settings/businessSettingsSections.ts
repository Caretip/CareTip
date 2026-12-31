import type { CareIconName } from "@/components/icons";

export type BusinessSettingsSectionId =
  | "general"
  | "appearance"
  | "business"
  | "notifications"
  | "security"
  | "integrations"
  | "privacy-legal";

export type BusinessSettingsGroupId = "account" | "business" | "workspace" | "legal";

/** Selector groups, in display order. */
export const BUSINESS_SETTINGS_GROUPS: readonly { id: BusinessSettingsGroupId; labelKey: string }[] = [
  { id: "account", labelKey: "business.settings.groups.account" },
  { id: "business", labelKey: "business.settings.groups.business" },
  { id: "workspace", labelKey: "business.settings.groups.workspace" },
  { id: "legal", labelKey: "business.settings.groups.legal" },
];

export type BusinessSettingsSection = {
  id: BusinessSettingsSectionId;
  group: BusinessSettingsGroupId;
  labelKey: string;
  descriptionKey: string;
  icon: CareIconName;
};

/** Order = selector order (grouped). The URL keeps `?section=<id>` so existing deep links work. */
export const BUSINESS_SETTINGS_SECTIONS: readonly BusinessSettingsSection[] = [
  {
    id: "general",
    group: "account",
    labelKey: "business.settings.sections.general",
    descriptionKey: "business.settings.sections.generalDesc",
    icon: "general",
  },
  {
    id: "notifications",
    group: "account",
    labelKey: "business.settings.sections.notifications",
    descriptionKey: "business.settings.sections.notificationsDesc",
    icon: "notifications",
  },
  {
    id: "security",
    group: "account",
    labelKey: "business.settings.sections.security",
    descriptionKey: "business.settings.sections.securityDesc",
    icon: "security",
  },
  {
    id: "business",
    group: "business",
    labelKey: "business.settings.sections.business",
    descriptionKey: "business.settings.sections.businessDesc",
    icon: "hospitalityVenue",
  },
  {
    id: "appearance",
    group: "workspace",
    labelKey: "business.settings.sections.preferences",
    descriptionKey: "business.settings.sections.preferencesDesc",
    icon: "settings",
  },
  {
    id: "integrations",
    group: "workspace",
    labelKey: "business.settings.sections.integrations",
    descriptionKey: "business.settings.sections.integrationsDesc",
    icon: "support",
  },
  {
    id: "privacy-legal",
    group: "legal",
    labelKey: "business.settings.sections.privacyLegal",
    descriptionKey: "business.settings.sections.privacyLegalDesc",
    icon: "security",
  },
] as const;

export const BUSINESS_SETTINGS_DEFAULT_SECTION: BusinessSettingsSectionId = "general";

const LEGACY_SECTION_REDIRECTS: Record<string, BusinessSettingsSectionId | "external"> = {
  profile: "business",
  account: "general",
  "profile-settings": "general",
  language: "appearance",
  preferences: "appearance",
  team: "external",
  billing: "external",
  branding: "external",
};

export function parseBusinessSettingsSection(raw: string | null): BusinessSettingsSectionId {
  if (!raw) return BUSINESS_SETTINGS_DEFAULT_SECTION;
  const mapped = LEGACY_SECTION_REDIRECTS[raw];
  if (mapped === "external") return BUSINESS_SETTINGS_DEFAULT_SECTION;
  if (mapped) return mapped;
  const valid = BUSINESS_SETTINGS_SECTIONS.some((s) => s.id === raw);
  if (valid) return raw as BusinessSettingsSectionId;
  return BUSINESS_SETTINGS_DEFAULT_SECTION;
}

export function legacySettingsSectionRedirectTarget(
  raw: string | null,
): "/dashboard/billing/subscription" | "/dashboard/qr-studio/branding" | "/dashboard/team/employees" | null {
  if (raw === "billing") return "/dashboard/billing/subscription";
  if (raw === "branding") return "/dashboard/qr-studio/branding";
  if (raw === "team") return "/dashboard/team/employees";
  return null;
}
