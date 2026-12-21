import { ChevronRight, MapPin } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { cn } from "@/lib/utils";
import type { EmployeeSelfAssignment } from "../../lib/api";

type Props = {
  assignment?: EmployeeSelfAssignment | undefined;
  loading?: boolean;
  loadFailed?: boolean;
  className?: string;
};

/** Up to two table names as named by the venue ("12" reads as "Table 12"); more become a count. */
function tablesSummary(
  t: (key: string, opts?: Record<string, unknown>) => string,
  tables: EmployeeSelfAssignment["tables"],
): string | null {
  if (tables.length === 0) return null;
  if (tables.length <= 2) {
    return tables
      .map((tb) => {
        const name = tb.name.trim();
        return /^\d/.test(name) ? t("employee.workLocation.tableNumber", { name }) : name;
      })
      .join(", ");
  }
  return t("employee.workLocation.tablesCount", { count: tables.length });
}

/**
 * Hero chip under "My QR": where guests tip this employee (location · tables), linking to the full
 * assignment page. Shows the real place instead of a generic "view" link.
 */
export function EmployeeWorkLocationCard({ assignment, loading = false, loadFailed = false, className }: Props) {
  const { t } = useTranslation();

  const location = assignment?.location ?? null;
  const tables = assignment?.tables ?? [];
  const tablesText = tablesSummary(t, tables);
  const place = location?.name ?? (tables[0]?.location.name || null);

  let value: string;
  if (loading && !assignment) value = t("employee.workLocation.loadingShort");
  else if (loadFailed && !assignment) value = t("employee.workLocation.viewCta");
  else if (!place) value = t("employee.workLocation.notAssigned");
  else value = tablesText ? `${place} · ${tablesText}` : place;

  const unassigned = !loading && !loadFailed && !place;

  return (
    <Link
      to="/employee/assignment"
      className={cn("employee-tip-location-chip", unassigned && "employee-tip-location-chip--empty", className)}
      aria-label={`${t("employee.workLocation.chipLabel")}: ${value}`}
      aria-busy={(loading && !assignment) || undefined}
    >
      <MapPin className="employee-tip-location-chip__pin" strokeWidth={2.25} aria-hidden />
      <span className="employee-tip-location-chip__text">
        <span className="employee-tip-location-chip__label">{t("employee.workLocation.chipLabel")}</span>
        <span className="employee-tip-location-chip__value">
          {place && tablesText && !(loading && !assignment) ? (
            <>
              {place}
              {/* Tables are dropped on narrow screens so the place name stays readable. */}
              <span className="employee-tip-location-chip__tables"> · {tablesText}</span>
            </>
          ) : (
            value
          )}
        </span>
      </span>
      <ChevronRight className="employee-tip-location-chip__chevron" aria-hidden />
    </Link>
  );
}
