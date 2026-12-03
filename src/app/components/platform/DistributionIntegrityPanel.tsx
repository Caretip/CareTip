import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import {
  fetchPlatformBusinessDistributionIntegrity,
  type PlatformBusinessDistributionIntegrity,
} from "../../lib/api";
import { logClientError } from "../../lib/clientLog";
import { PlatformAdminStatusBadge } from "./PlatformPageChrome";

const K = "admin.paymentDiscrepancies.distributionIntegrity";

/**
 * Live, read-only distribution-ledger integrity check (the same scan as the daily
 * business-distribution-integrity-scan job), grouped per business. Detection only: nothing here
 * changes money or ledger rows.
 */
export function DistributionIntegrityPanel() {
  const { t, i18n } = useTranslation();
  const [data, setData] = useState<PlatformBusinessDistributionIntegrity | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    try {
      setData(await fetchPlatformBusinessDistributionIntegrity());
    } catch (err) {
      logClientError("platform.distributionIntegrity", err);
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const codeLabel = (code: string) => t(`${K}.codes.${code}`, { defaultValue: code });
  const checkedAt = data
    ? new Date(data.generatedAt).toLocaleString(i18n.language, { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Berlin" })
    : null;

  return (
    <section className="ac-card overflow-x-auto p-3" aria-labelledby="distribution-integrity-title">
      <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 id="distribution-integrity-title" className="mb-1 text-sm font-semibold">
            {t(`${K}.title`)}
          </h2>
          <p className="ac-field__hint">{t(`${K}.subtitle`)}</p>
        </div>
        <button type="button" className="ac-btn ac-btn--secondary ac-btn--sm" onClick={() => void load()} disabled={loading}>
          {loading ? t(`${K}.checking`) : t(`${K}.recheck`)}
        </button>
      </div>

      {failed ? <p className="text-sm text-destructive">{t(`${K}.loadError`)}</p> : null}

      {data && !failed ? (
        <>
          <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
            {data.issueCount === 0 ? (
              <PlatformAdminStatusBadge label={t(`${K}.statusClean`)} tone="success" />
            ) : (
              <PlatformAdminStatusBadge
                label={t(`${K}.statusIssues`, { count: data.issueCount, businesses: data.businesses.length })}
                tone="failure"
              />
            )}
            {!data.coverage.complete ? (
              <PlatformAdminStatusBadge label={t(`${K}.statusIncomplete`)} tone="attention" />
            ) : null}
            <span className="text-muted-foreground">{t(`${K}.checkedAt`, { time: checkedAt })}</span>
          </div>

          {data.issueCount > 0 ? (
            <>
              <ul className="mb-3 flex flex-wrap gap-1.5 text-xs" aria-label={t(`${K}.byType`)}>
                {Object.entries(data.codes).map(([code, n]) => (
                  <li key={code} className="rounded-md border border-border px-2 py-0.5">
                    {codeLabel(code)} <span className="font-semibold tabular-nums">{n}</span>
                  </li>
                ))}
              </ul>
              <table className="w-full min-w-[640px] text-xs">
                <thead>
                  <tr className="text-left text-muted-foreground">
                    <th className="p-1">{t(`${K}.colBusiness`)}</th>
                    <th className="p-1">{t(`${K}.colTypes`)}</th>
                    <th className="p-1 text-right">{t(`${K}.colIssues`)}</th>
                    <th className="p-1" />
                  </tr>
                </thead>
                <tbody>
                  {data.businesses.map((b) => {
                    const key = b.businessId ?? "none";
                    const expanded = open === key;
                    return (
                      <BusinessIssueRows
                        key={key}
                        expanded={expanded}
                        onToggle={() => setOpen(expanded ? null : key)}
                        business={b}
                        codeLabel={codeLabel}
                      />
                    );
                  })}
                </tbody>
              </table>
            </>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

function BusinessIssueRows({
  business,
  expanded,
  onToggle,
  codeLabel,
}: {
  business: PlatformBusinessDistributionIntegrity["businesses"][number];
  expanded: boolean;
  onToggle: () => void;
  codeLabel: (code: string) => string;
}) {
  const { t } = useTranslation();
  const detailId = `distribution-integrity-${business.businessId ?? "none"}`;
  return (
    <>
      <tr className="border-t border-border align-top">
        <td className="p-1">
          {business.businessId ? (
            <Link to={`/platform-admin/businesses/${business.businessId}`} className="font-medium underline-offset-2 hover:underline">
              {business.businessName ?? business.businessId}
            </Link>
          ) : (
            <span className="text-muted-foreground">{t(`${K}.noBusiness`)}</span>
          )}
        </td>
        <td className="p-1">
          {Object.entries(business.codes)
            .map(([code, n]) => `${codeLabel(code)} (${n})`)
            .join(", ")}
        </td>
        <td className="p-1 text-right tabular-nums">{business.issueCount}</td>
        <td className="p-1 text-right">
          <button
            type="button"
            className="ac-btn ac-btn--ghost ac-btn--sm"
            aria-expanded={expanded}
            aria-controls={detailId}
            onClick={onToggle}
          >
            {expanded ? t(`${K}.hide`) : t(`${K}.show`)}
          </button>
        </td>
      </tr>
      {expanded ? (
        <tr id={detailId}>
          <td colSpan={4} className="p-1 pb-3">
            <ul className="space-y-1.5">
              {business.issues.map((issue, i) => (
                <li key={`${issue.code}-${issue.payableId ?? issue.transactionId ?? issue.paymentIntentId ?? i}`} className="rounded-md bg-muted/40 p-2">
                  <p className="font-medium">{codeLabel(issue.code)}</p>
                  <p className="text-muted-foreground">{issue.message}</p>
                  <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                    {[
                      issue.transactionId && `tx ${issue.transactionId}`,
                      issue.payableId && `payable ${issue.payableId}`,
                      issue.paymentIntentId && `pi ${issue.paymentIntentId}`,
                      issue.employeeId && `employee ${issue.employeeId}`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </li>
              ))}
            </ul>
            {business.issueCount > business.issues.length ? (
              <p className="mt-1 text-muted-foreground">
                {t(`${K}.more`, { count: business.issueCount - business.issues.length })}
              </p>
            ) : null}
          </td>
        </tr>
      ) : null}
    </>
  );
}
