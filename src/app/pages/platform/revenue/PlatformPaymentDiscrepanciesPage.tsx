import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { AlertTriangle } from "lucide-react";
import {
  fetchPlatformPaymentDiscrepancies,
  fetchPlatformPaymentDiscrepancySummary,
  type PlatformPaymentDiscrepancy,
  type PlatformPaymentDiscrepancySummary,
} from "../../../lib/api";
import { logClientError } from "../../../lib/clientLog";
import { toUserFriendlyMessage } from "../../../lib/errorMessages";
import {
  PlatformAdminStatusBadge,
  PlatformPage,
  PlatformPageHeader,
  PlatformSearchField,
} from "../../../components/platform/PlatformPageChrome";
import { EmptyState } from "../../../components/ui/EmptyState";
import { PaymentDiscrepancyDetailPanel } from "../../../components/platform/PaymentDiscrepancyDetailPanel";
import { InternalJobHealthPanel } from "../../../components/platform/InternalJobHealthPanel";
import { DistributionIntegrityPanel } from "../../../components/platform/DistributionIntegrityPanel";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/app/components/ui/dialog";

const PAGE_SIZE = 50;
const STATUSES = ["open", "resolved", "auto_repaired", "all"] as const;
const WORKFLOWS = ["all", "refund", "tip", "qr_order", "subscription"] as const;

function formatWhen(iso: string | null, locale: string): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Berlin" });
  } catch {
    return iso;
  }
}

function statusTone(status: PlatformPaymentDiscrepancy["status"]) {
  return status === "open" ? "failure" : status === "auto_repaired" ? "success" : "neutral";
}

/**
 * Platform admin: payment discrepancies found by webhooks and reconciliation, with job health and
 * administrator recovery actions (detail dialog). Every total, filter and allowed action comes from
 * the backend. Oldest open problems are listed first so nothing ages out of sight.
 */
export function PlatformPaymentDiscrepanciesPage() {
  const { t, i18n } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const status = searchParams.get("status") ?? "open";
  const workflow = searchParams.get("workflow") ?? "all";
  const q = searchParams.get("q") ?? "";
  const page = Math.max(0, Number(searchParams.get("page") ?? "0") || 0);
  const [debouncedQ, setDebouncedQ] = useState(q);
  const [items, setItems] = useState<PlatformPaymentDiscrepancy[]>([]);
  const [total, setTotal] = useState(0);
  const [summary, setSummary] = useState<PlatformPaymentDiscrepancySummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [detail, setDetail] = useState<PlatformPaymentDiscrepancy | null>(null);
  const gen = useRef(0);

  useEffect(() => {
    const id = window.setTimeout(() => setDebouncedQ(q.trim()), 400);
    return () => window.clearTimeout(id);
  }, [q]);

  const setParam = useCallback(
    (key: string, value: string) => {
      const next = new URLSearchParams(searchParams);
      if (value) next.set(key, value);
      else next.delete(key);
      if (key !== "page") next.delete("page");
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams],
  );

  const load = useCallback(async () => {
    const mine = ++gen.current;
    setLoading(true);
    setLoadError(null);
    try {
      const [list, sum] = await Promise.all([
        fetchPlatformPaymentDiscrepancies({
          status,
          workflow,
          q: debouncedQ || undefined,
          take: PAGE_SIZE,
          skip: page * PAGE_SIZE,
        }),
        fetchPlatformPaymentDiscrepancySummary(),
      ]);
      if (mine !== gen.current) return;
      setItems(list.items);
      setTotal(list.total);
      setSummary(sum);
    } catch (err) {
      if (mine !== gen.current) return;
      logClientError("platform.paymentDiscrepancies.load", err);
      setLoadError(toUserFriendlyMessage(err) || t("admin.paymentDiscrepancies.loadError"));
    } finally {
      if (mine === gen.current) setLoading(false);
    }
  }, [status, workflow, debouncedQ, page, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const kindLabel = (kind: string) => t(`admin.paymentDiscrepancies.kinds.${kind}`, { defaultValue: kind });
  const ageLabel = (h: number) =>
    h >= 48 ? t("admin.paymentDiscrepancies.ageDays", { count: Math.floor(h / 24) }) : t("admin.paymentDiscrepancies.ageHours", { count: h });
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <PlatformPage>
      <PlatformPageHeader
        icon={AlertTriangle}
        title={t("admin.paymentDiscrepancies.title")}
        subtitle={t("admin.paymentDiscrepancies.subtitle")}
      />
      <p className="ac-field__hint" role="note">
        {t("admin.paymentDiscrepancies.noAutomaticAction")}
      </p>

      {summary ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[
            [t("admin.paymentDiscrepancies.summaryOpen"), String(summary.open)],
            [t("admin.paymentDiscrepancies.summaryOlder24h"), String(summary.openOlderThan24h)],
            [t("admin.paymentDiscrepancies.summaryOlder7d"), String(summary.openOlderThan7d)],
            [t("admin.paymentDiscrepancies.oldestOpen"), formatWhen(summary.oldestOpenAt, i18n.language)],
          ].map(([label, value]) => (
            <div key={label} className="ac-card p-3">
              <div className="text-xs text-muted-foreground">{label}</div>
              <div className="mt-1 text-lg font-semibold tabular-nums">{value}</div>
            </div>
          ))}
        </div>
      ) : null}

      <InternalJobHealthPanel />

      <DistributionIntegrityPanel />

      <div className="ac-card flex flex-col gap-3 p-3 sm:flex-row sm:flex-wrap sm:items-end">
        <label className="flex flex-col gap-1 text-xs">
          {t("admin.paymentDiscrepancies.filterStatus")}
          <select className="min-h-[40px] rounded-lg border border-border bg-background px-2 text-sm" value={status} onChange={(e) => setParam("status", e.target.value)}>
            {STATUSES.map((s) => (
              <option key={s} value={s}>{t(`admin.paymentDiscrepancies.status.${s}`)}</option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs">
          {t("admin.paymentDiscrepancies.filterWorkflow")}
          <select className="min-h-[40px] rounded-lg border border-border bg-background px-2 text-sm" value={workflow} onChange={(e) => setParam("workflow", e.target.value)}>
            {WORKFLOWS.map((w) => (
              <option key={w} value={w}>{t(`admin.paymentDiscrepancies.workflow.${w}`)}</option>
            ))}
          </select>
        </label>
        <PlatformSearchField
          className="min-w-0 flex-1"
          value={q}
          onChange={(v) => setParam("q", v)}
          placeholder={t("admin.paymentDiscrepancies.searchPlaceholder")}
          ariaLabel={t("admin.paymentDiscrepancies.searchLabel")}
        />
      </div>

      {loadError ? (
        <p className="text-sm text-destructive" role="alert">{loadError}</p>
      ) : !loading && items.length === 0 ? (
        <EmptyState title={t("admin.paymentDiscrepancies.empty")} />
      ) : (
        <div className="ac-card overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className="p-2">{t("admin.paymentDiscrepancies.colKind")}</th>
                <th className="p-2">{t("admin.paymentDiscrepancies.colBusiness")}</th>
                <th className="p-2">{t("admin.paymentDiscrepancies.colStatus")}</th>
                <th className="p-2">{t("admin.paymentDiscrepancies.colFirstSeen")}</th>
                <th className="p-2 text-right">{t("admin.paymentDiscrepancies.colAge")}</th>
                <th className="p-2 text-right">{t("admin.paymentDiscrepancies.colOccurrences")}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((row) => (
                <tr key={row.id} className="cursor-pointer border-t border-border hover:bg-muted/40" onClick={() => setDetail(row)}>
                  <td className="p-2">
                    <div className="font-medium">{kindLabel(row.kind)}</div>
                    <div className="text-xs text-muted-foreground">{row.subjectKey}</div>
                  </td>
                  <td className="p-2">{row.businessName ?? "—"}</td>
                  <td className="p-2">
                    <PlatformAdminStatusBadge label={t(`admin.paymentDiscrepancies.status.${row.status}`)} tone={statusTone(row.status)} />
                  </td>
                  <td className="p-2">{formatWhen(row.firstSeenAt, i18n.language)}</td>
                  <td className="p-2 text-right tabular-nums">{ageLabel(row.ageHours)}</td>
                  <td className="p-2 text-right tabular-nums">{row.occurrences}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {pageCount > 1 ? (
            <div className="flex items-center justify-end gap-2 border-t border-border p-2">
              <button type="button" disabled={page === 0 || loading} onClick={() => setParam("page", String(page - 1))} className="min-h-[40px] rounded-lg border border-border px-3 text-xs disabled:opacity-50">
                {t("admin.paymentDiscrepancies.previous")}
              </button>
              <span className="text-xs tabular-nums">{page + 1} / {pageCount}</span>
              <button type="button" disabled={page + 1 >= pageCount || loading} onClick={() => setParam("page", String(page + 1))} className="min-h-[40px] rounded-lg border border-border px-3 text-xs disabled:opacity-50">
                {t("admin.paymentDiscrepancies.next")}
              </button>
            </div>
          ) : null}
        </div>
      )}

      <Dialog open={detail != null} onOpenChange={(open) => !open && setDetail(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("admin.paymentDiscrepancies.detailTitle")}</DialogTitle>
            <DialogDescription>{detail ? kindLabel(detail.kind) : ""}</DialogDescription>
          </DialogHeader>
          {detail ? <PaymentDiscrepancyDetailPanel id={detail.id} onChanged={() => void load()} /> : null}
        </DialogContent>
      </Dialog>
    </PlatformPage>
  );
}
