import { useLayoutEffect, useRef } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import {
  Bell,
  Building2,
  FileText,
  Palette,
  Plug,
  ShieldCheck,
  UserRound,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  BUSINESS_SETTINGS_GROUPS,
  BUSINESS_SETTINGS_SECTIONS,
  type BusinessSettingsSectionId,
} from "./businessSettingsSections";

export const BUSINESS_SETTINGS_SECTION_ICONS: Record<BusinessSettingsSectionId, LucideIcon> = {
  general: UserRound,
  notifications: Bell,
  security: ShieldCheck,
  business: Building2,
  appearance: Palette,
  integrations: Plug,
  "privacy-legal": FileText,
};

export const businessSettingsSectionHref = (id: BusinessSettingsSectionId) => `/dashboard/settings?section=${id}`;

type Props = {
  active: BusinessSettingsSectionId;
  /** Short status per section (e.g. "2FA off") — shown as a quiet badge, never blocks. */
  attention?: Partial<Record<BusinessSettingsSectionId, string>>;
  /** Called after a section is picked (focus management on the page). */
  onSelect?: (id: BusinessSettingsSectionId) => void;
};

/**
 * One page, one selector: every Settings section is picked here instead of in the sidebar.
 * lg+: grouped vertical list beside the content. Below lg: a scrollable chip row above it.
 * Links (not buttons) so each section keeps its own URL; `replace` so switching sections does
 * not fill the back stack — Back leaves Settings.
 */
export function BusinessSettingsSelector({ active, attention, onSelect }: Props) {
  const { t } = useTranslation();
  const chipsRef = useRef<HTMLDivElement>(null);

  // Keep the active chip in view on phones (horizontal only; never scroll the page).
  useLayoutEffect(() => {
    const scroller = chipsRef.current;
    const el = scroller?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!scroller || !el) return;
    scroller.scrollLeft = Math.max(0, el.offsetLeft - (scroller.clientWidth - el.offsetWidth) / 2);
  }, [active]);

  const label = t("business.settings.selectorAria");

  return (
    <nav className="ct-bs-selector" aria-label={label}>
      <div ref={chipsRef} className="ct-bs-chips">
        {BUSINESS_SETTINGS_SECTIONS.map((section) => {
          const Icon = BUSINESS_SETTINGS_SECTION_ICONS[section.id];
          const current = section.id === active;
          return (
            <Link
              key={section.id}
              to={businessSettingsSectionHref(section.id)}
              replace
              onClick={() => onSelect?.(section.id)}
              className={cn("ct-bs-chip", current && "ct-bs-chip--active")}
              aria-current={current ? "page" : undefined}
            >
              <Icon className="h-4 w-4 shrink-0" aria-hidden />
              <span>{t(section.labelKey)}</span>
              {attention?.[section.id] ? <span className="ct-bs-dot" aria-label={attention[section.id]} /> : null}
            </Link>
          );
        })}
      </div>

      <div className="ct-bs-list">
        {BUSINESS_SETTINGS_GROUPS.map((group) => {
          const sections = BUSINESS_SETTINGS_SECTIONS.filter((s) => s.group === group.id);
          if (sections.length === 0) return null;
          return (
            <div key={group.id} className="ct-bs-list__group">
              <p className="ct-bs-list__label">{t(group.labelKey)}</p>
              <ul>
                {sections.map((section) => {
                  const Icon = BUSINESS_SETTINGS_SECTION_ICONS[section.id];
                  const current = section.id === active;
                  const note = attention?.[section.id];
                  return (
                    <li key={section.id}>
                      <Link
                        to={businessSettingsSectionHref(section.id)}
                        replace
                        onClick={() => onSelect?.(section.id)}
                        className={cn("ct-bs-item", current && "ct-bs-item--active")}
                        aria-current={current ? "page" : undefined}
                      >
                        <span className="ct-bs-item__icon" aria-hidden>
                          <Icon className="h-4 w-4" />
                        </span>
                        <span className="ct-bs-item__label">{t(section.labelKey)}</span>
                        {note ? <span className="ct-bs-item__badge">{note}</span> : null}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>
    </nav>
  );
}
