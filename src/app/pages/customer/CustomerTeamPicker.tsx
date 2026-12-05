import { ArrowRight, Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ProfileAvatar } from "../../components/ui/profile-avatar";
import { customerFlowUi as cf } from "./customerFlowUi";
import { formatStaffRoleLabel } from "../../lib/staffRoleLabel";

export type CustomerTeamPickerEmployee = {
  id: string;
  name: string;
  jobTitle?: string | null;
  avatar?: string | null;
};

type CustomerTeamPickerProps<T extends CustomerTeamPickerEmployee> = {
  searchLabel: string;
  searchPlaceholder: string;
  teamLabel: string;
  emptyLabel: string;
  tipButtonLabel: string;
  tipButtonAria: (employeeName: string) => string;
  query: string;
  onQueryChange: (value: string) => void;
  employees: T[];
  onPick: (employee: T) => void;
};

/** Search + surface-level employee grid — no Team card, no employee cards. */
export function CustomerTeamPicker<T extends CustomerTeamPickerEmployee>({
  searchLabel,
  searchPlaceholder,
  teamLabel,
  emptyLabel,
  tipButtonLabel,
  tipButtonAria,
  query,
  onQueryChange,
  employees,
  onPick,
}: CustomerTeamPickerProps<T>) {
  const { t } = useTranslation();
  return (
    <div className="space-y-5">
      <div>
        <label htmlFor="customer-team-search" className={cf.surfaceSectionLabel}>
          {searchLabel}
        </label>
        <div className="relative mt-2">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 h-5 w-5 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <input
            id="customer-team-search"
            type="search"
            placeholder={searchPlaceholder}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            className={`${cf.inputField} pl-11`}
            autoComplete="off"
          />
        </div>
      </div>

      <div>
        <h2 className={cf.surfaceSectionLabel}>{teamLabel}</h2>
        {employees.length === 0 ? (
          <p className="py-10 text-center text-sm text-muted-foreground">{emptyLabel}</p>
        ) : (
          <ul className="guest-team mt-3" data-customer-team>
            {/* One tappable row per person: photo or initial, name and role, then the tip action. */}
            {employees.map((emp) => (
              <li key={emp.id} className="min-w-0">
                <button
                  type="button"
                  onClick={() => onPick(emp)}
                  className="guest-team__item"
                  aria-label={tipButtonAria(emp.name)}
                >
                  <ProfileAvatar
                    src={emp.avatar}
                    displayName={emp.name}
                    variant="square"
                    lightbox={false}
                    className={cf.employeeGridPhoto}
                  />
                  <span className="guest-team__text">
                    <span className="guest-team__name">{emp.name}</span>
                    {emp.jobTitle ? (
                      <span className="guest-team__role">{formatStaffRoleLabel(emp.jobTitle, t)}</span>
                    ) : null}
                  </span>
                  <span className="guest-team__cta" aria-hidden>
                    <span className="guest-team__cta-label">{tipButtonLabel}</span>
                    <ArrowRight className="h-4 w-4" strokeWidth={2.25} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
