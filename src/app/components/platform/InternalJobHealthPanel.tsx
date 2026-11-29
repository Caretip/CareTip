import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchPlatformInternalJobHealth, type PlatformInternalJobHealth } from "../../lib/api";
import { logClientError } from "../../lib/clientLog";
import { PlatformAdminStatusBadge } from "./PlatformPageChrome";

const TONE = {
  ok: "success",
  stale: "attention",
  failing: "failure",
  never_seen: "failure",
  unmonitored: "neutral",
} as const;

/**
 * Last successful run per scheduled job, read from the internal_job.run audit trail by the backend.
 * Shows whether the Dashboard-managed recovery jobs actually run, without Render access.
 */
export function InternalJobHealthPanel() {
  const { t, i18n } = useTranslation();
  const [data, setData] = useState<PlatformInternalJobHealth | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    fetchPlatformInternalJobHealth()
      .then((d) => alive && setData(d))
      .catch((err) => {
        logClientError("platform.internalJobHealth", err);
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  if (failed) return <p className="text-sm text-destructive">{t("admin.paymentDiscrepancies.jobHealth.loadError")}</p>;
  if (!data) return null;
  const jobs = data.jobs.filter((j) => j.status !== "unmonitored");

  return (
    <section className="ac-card overflow-x-auto p-3">
      <h2 className="mb-1 text-sm font-semibold">{t("admin.paymentDiscrepancies.jobHealth.title")}</h2>
      <p className="ac-field__hint mb-2">{t("admin.paymentDiscrepancies.jobHealth.subtitle", { days: data.lookbackDays })}</p>
      <table className="w-full min-w-[640px] text-xs">
        <thead>
          <tr className="text-left text-muted-foreground">
            <th className="p-1">{t("admin.paymentDiscrepancies.jobHealth.colJob")}</th>
            <th className="p-1">{t("admin.paymentDiscrepancies.jobHealth.colManagedBy")}</th>
            <th className="p-1">{t("admin.paymentDiscrepancies.jobHealth.colStatus")}</th>
            <th className="p-1">{t("admin.paymentDiscrepancies.jobHealth.colLastOk")}</th>
            <th className="p-1 text-right">{t("admin.paymentDiscrepancies.jobHealth.colRuns")}</th>
          </tr>
        </thead>
        <tbody>
          {jobs.map((j) => (
            <tr key={j.path} className="border-t border-border">
              <td className="p-1 font-mono">{j.path}</td>
              <td className="p-1">{t(`admin.paymentDiscrepancies.jobHealth.managedBy.${j.managedBy}`)}</td>
              <td className="p-1">
                <PlatformAdminStatusBadge label={t(`admin.paymentDiscrepancies.jobHealth.status.${j.status}`)} tone={TONE[j.status]} />
              </td>
              <td className="p-1">
                {j.lastOkAt
                  ? new Date(j.lastOkAt).toLocaleString(i18n.language, { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Berlin" })
                  : "—"}
              </td>
              <td className="p-1 text-right tabular-nums">{j.runs}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
