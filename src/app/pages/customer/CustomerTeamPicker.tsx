import { Search } from "lucide-react";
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

/** Search + photo-card grid of the team (each card: photo, name, role, "Tip"). */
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
          <ul className="guest-grid mt-3" data-customer-team>
            {/* Photo cards (the familiar grid): photo or soft initial, name, role, then "Tip". */}
            {employees.map((emp) => (
              <li key={emp.id} className="guest-grid__card">
                <ProfileAvatar
                  src={emp.avatar}
                  displayName={emp.name}
                  variant="square"
                  lightbox={false}
                  className={cf.employeeGridPhoto}
                />
                <span className="guest-grid__name">{emp.name}</span>
                {emp.jobTitle ? (
                  <span className="guest-grid__role">{formatStaffRoleLabel(emp.jobTitle, t)}</span>
                ) : (
                  <span className="guest-grid__role" aria-hidden>
                    &nbsp;
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => onPick(emp)}
                  className="guest-grid__tip"
                  aria-label={tipButtonAria(emp.name)}
                >
                  {tipButtonLabel}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
