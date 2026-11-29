import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  fetchPlatformPaymentDiscrepancy,
  postPlatformPaymentDiscrepancyAction,
  type PlatformDiscrepancyRecoveryAction,
  type PlatformPaymentDiscrepancyDetail,
} from "../../lib/api";
import { formatEur } from "../../lib/formatEur";
import { logClientError } from "../../lib/clientLog";
import { toUserFriendlyMessage } from "../../lib/errorMessages";

function formatWhen(iso: string | null, locale: string): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Berlin" });
  } catch {
    return iso;
  }
}

/**
 * Detail + administrator recovery actions for one payment discrepancy. The server decides which
 * actions exist, validates every request and records who did what; this panel only offers them.
 * A repair needs an explicit confirmation and a reason, and shows its financial effect first.
 */
export function PaymentDiscrepancyDetailPanel({ id, onChanged }: { id: string; onChanged: () => void }) {
  const { t, i18n } = useTranslation();
  const [detail, setDetail] = useState<PlatformPaymentDiscrepancyDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [resolution, setResolution] = useState("");
  const [confirmRepair, setConfirmRepair] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setDetail(await fetchPlatformPaymentDiscrepancy(id));
    } catch (err) {
      logClientError("platform.paymentDiscrepancy.detail", err);
      setError(toUserFriendlyMessage(err) || t("admin.paymentDiscrepancies.loadError"));
    }
  }, [id, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const reversalRequiredCentsForApproval = Number((detail?.details as Record<string, unknown> | null | undefined)?.requiredCents ?? NaN);

  const run = async (action: PlatformDiscrepancyRecoveryAction) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const r = await postPlatformPaymentDiscrepancyAction(id, {
        action,
        note: note.trim() || undefined,
        ...(action === "record_resolution" ? { resolution } : {}),
        ...(action === "repair" || action === "approve_reversal" ? { confirm: confirmRepair } : {}),
        // Review M1: bind the approval to the amount on screen. The server refuses it (APPROVAL_STALE)
        // if the ledger now requires a different amount; nothing is sent to Stripe in that case.
        ...(action === "approve_reversal" ? { approvedAmountCents: reversalRequiredCentsForApproval } : {}),
      });
      setMessage(t(`admin.paymentDiscrepancies.actionOutcome.${r.outcome}`));
      setNote("");
      setConfirmRepair(false);
      await load();
      onChanged();
    } catch (err) {
      if ((err as { code?: string } | null)?.code === "APPROVAL_STALE") {
        // The amount changed while this page was open: show the new amount and require a fresh review.
        setConfirmRepair(false);
        setError(t("admin.paymentDiscrepancies.approvalStale"));
        await load();
        return;
      }
      logClientError("platform.paymentDiscrepancy.action", err);
      setError(toUserFriendlyMessage(err) || t("admin.paymentDiscrepancies.actionFailed"));
    } finally {
      setBusy(false);
    }
  };

  if (error && !detail) return <p className="text-sm text-destructive" role="alert">{error}</p>;
  if (!detail) return <p className="text-sm text-muted-foreground">…</p>;

  const can = (a: PlatformDiscrepancyRecoveryAction) => detail.availableActions.includes(a);
  const reasonOk = note.trim().length >= 10;
  // Shown, and sent back as the reviewed amount: the server recomputes the requirement from the ledger
  // and Stripe and acts only if it still equals this figure (review M1).
  const reversalRequiredCents = Number((detail.details as Record<string, unknown> | null)?.requiredCents ?? NaN);

  return (
    <div className="flex flex-col gap-4 text-sm">
      <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1">
        <dt className="text-muted-foreground">{t("admin.paymentDiscrepancies.colSubject")}</dt>
        <dd className="break-all">{detail.subjectKey}</dd>
        <dt className="text-muted-foreground">{t("admin.paymentDiscrepancies.colBusiness")}</dt>
        <dd>{detail.businessName ?? "—"}</dd>
        <dt className="text-muted-foreground">{t("admin.paymentDiscrepancies.colFirstSeen")}</dt>
        <dd>{formatWhen(detail.firstSeenAt, i18n.language)}</dd>
        <dt className="text-muted-foreground">{t("admin.paymentDiscrepancies.detailLastSeen")}</dt>
        <dd>{formatWhen(detail.lastSeenAt, i18n.language)}</dd>
        <dt className="text-muted-foreground">{t("admin.paymentDiscrepancies.detailResolvedAt")}</dt>
        <dd>{formatWhen(detail.resolvedAt, i18n.language)}</dd>
        {detail.adminResolution ? (
          <>
            <dt className="text-muted-foreground">{t("admin.paymentDiscrepancies.adminResolution")}</dt>
            <dd>
              {t(`admin.paymentDiscrepancies.resolution.${detail.adminResolution}`, { defaultValue: detail.adminResolution })}
              {detail.adminResolutionNote ? ` — ${detail.adminResolutionNote}` : ""}
            </dd>
          </>
        ) : null}
      </dl>

      <div>
        <div className="mb-1 text-muted-foreground">{t("admin.paymentDiscrepancies.detailEvidence")}</div>
        <pre className="max-h-48 overflow-auto rounded-lg bg-muted p-2 text-xs">{JSON.stringify(detail.details, null, 2)}</pre>
      </div>

      {detail.availableActions.length > 0 ? (
        <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
          <div className="font-medium">{t("admin.paymentDiscrepancies.actionsTitle")}</div>
          <p className="ac-field__hint">{t("admin.paymentDiscrepancies.noAutomaticAction")}</p>
          <label className="flex flex-col gap-1 text-xs">
            {t("admin.paymentDiscrepancies.reasonLabel")}
            <textarea
              className="min-h-[64px] rounded-lg border border-border bg-background p-2 text-sm"
              value={note}
              maxLength={1000}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t("admin.paymentDiscrepancies.reasonPlaceholder")}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            {can("recheck") ? (
              <button type="button" disabled={busy} onClick={() => void run("recheck")} className="min-h-[40px] rounded-lg border border-border px-3 text-xs disabled:opacity-50">
                {t("admin.paymentDiscrepancies.recheck")}
              </button>
            ) : null}
          </div>
          {can("record_resolution") ? (
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1 text-xs">
                {t("admin.paymentDiscrepancies.resolutionLabel")}
                <select className="min-h-[40px] rounded-lg border border-border bg-background px-2 text-sm" value={resolution} onChange={(e) => setResolution(e.target.value)}>
                  <option value="">—</option>
                  {detail.resolutions.map((r) => (
                    <option key={r} value={r}>{t(`admin.paymentDiscrepancies.resolution.${r}`, { defaultValue: r })}</option>
                  ))}
                </select>
              </label>
              <button type="button" disabled={busy || !resolution || !reasonOk} onClick={() => void run("record_resolution")} className="min-h-[40px] rounded-lg border border-border px-3 text-xs disabled:opacity-50">
                {t("admin.paymentDiscrepancies.recordResolution")}
              </button>
            </div>
          ) : null}
          {can("repair") ? (
            <div className="flex flex-col gap-2 rounded-lg bg-muted/50 p-2">
              {detail.repairEffect ? <p className="text-xs">{detail.repairEffect}</p> : null}
              <label className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={confirmRepair} onChange={(e) => setConfirmRepair(e.target.checked)} />
                {t("admin.paymentDiscrepancies.confirmRepair")}
              </label>
              <button type="button" disabled={busy || !confirmRepair || !reasonOk} onClick={() => void run("repair")} className="min-h-[40px] self-start rounded-lg border border-destructive px-3 text-xs text-destructive disabled:opacity-50">
                {t("admin.paymentDiscrepancies.approveRepair")}
              </button>
            </div>
          ) : null}
          {can("approve_reversal") ? (
            <div className="flex flex-col gap-2 rounded-lg bg-muted/50 p-2">
              <p className="text-xs">
                {t("admin.paymentDiscrepancies.reversalExplain", {
                  amount: Number.isFinite(reversalRequiredCents) ? formatEur(reversalRequiredCents / 100) : "—",
                })}
              </p>
              <label className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={confirmRepair} onChange={(e) => setConfirmRepair(e.target.checked)} />
                {t("admin.paymentDiscrepancies.confirmReversal")}
              </label>
              <div className="flex flex-wrap gap-2">
                <button type="button" disabled={busy || !confirmRepair || !reasonOk || !Number.isSafeInteger(reversalRequiredCents) || reversalRequiredCents <= 0} onClick={() => void run("approve_reversal")} className="min-h-[40px] rounded-lg border border-destructive px-3 text-xs text-destructive disabled:opacity-50">
                  {t("admin.paymentDiscrepancies.approveReversal")}
                </button>
                <button type="button" disabled={busy || !reasonOk} onClick={() => void run("reject_reversal")} className="min-h-[40px] rounded-lg border border-border px-3 text-xs disabled:opacity-50">
                  {t("admin.paymentDiscrepancies.rejectReversal")}
                </button>
              </div>
            </div>
          ) : null}
          {message ? <p className="text-xs" role="status">{message}</p> : null}
          {error ? <p className="text-xs text-destructive" role="alert">{error}</p> : null}
        </div>
      ) : null}

      <div>
        <div className="mb-1 font-medium">{t("admin.paymentDiscrepancies.historyTitle")}</div>
        {detail.actions.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("admin.paymentDiscrepancies.historyEmpty")}</p>
        ) : (
          <ul className="flex flex-col gap-1 text-xs">
            {detail.actions.map((a) => (
              <li key={a.id} className="rounded border border-border p-2">
                <span className="font-medium">{t(`admin.paymentDiscrepancies.actionName.${a.action}`, { defaultValue: a.action })}</span>
                {" · "}
                {t(`admin.paymentDiscrepancies.actionOutcome.${a.outcome}`, { defaultValue: a.outcome })}
                {" · "}
                {formatWhen(a.createdAt, i18n.language)}
                {a.resolution ? ` · ${t(`admin.paymentDiscrepancies.resolution.${a.resolution}`, { defaultValue: a.resolution })}` : ""}
                {a.note ? <div className="mt-1 text-muted-foreground">{a.note}</div> : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
