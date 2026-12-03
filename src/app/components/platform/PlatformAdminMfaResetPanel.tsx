import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { PlatformAdminStatusBadge } from "./PlatformPageChrome";
import { platformUi } from "./platformDashboardUi";
import {
  approveAdminMfaReset,
  fetchAdminMfaResetRequests,
  rejectAdminMfaReset,
  requestAdminMfaReset,
  type AdminMfaResetRequestRow,
  type PlatformAdminRow,
} from "../../lib/api";
import { isApiRequestError } from "../../lib/apiError";
import { logClientError } from "../../lib/clientLog";

const K = "admin.mfaResets";

type Action =
  | { kind: "request" }
  | { kind: "approve"; request: AdminMfaResetRequestRow }
  | { kind: "reject"; request: AdminMfaResetRequestRow };

const STATUS_TONE = { pending: "pending", completed: "success", rejected: "neutral", expired: "attention" } as const;

/**
 * Two-person reset of a platform administrator's authenticator (Phase 1 endpoints). One admin opens a
 * request with a reason and their own code; a different admin (never the requester, never the
 * target) approves with their own code. The page only hides buttons that cannot succeed: every rule
 * (step-up, second approver, expiry, one open request per admin, rate limit, audit) is the server's.
 */
export function PlatformAdminMfaResetPanel({
  admins,
  currentUserId,
}: {
  admins: PlatformAdminRow[];
  currentUserId: string | undefined;
}) {
  const { t, i18n } = useTranslation();
  const [requests, setRequests] = useState<AdminMfaResetRequestRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [action, setAction] = useState<Action | null>(null);
  const [target, setTarget] = useState("");
  const [reason, setReason] = useState("");
  const [code, setCode] = useState("");
  const [fieldError, setFieldError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setRequests((await fetchAdminMfaResetRequests()).requests);
      setFailed(false);
    } catch (err) {
      logClientError("platform.adminMfaResets.load", err);
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const emailOf = useMemo(() => new Map(admins.map((a) => [a.id, a.email])), [admins]);
  const who = (id: string | null) => (id ? emailOf.get(id) ?? t(`${K}.unknownAdmin`) : t(`${K}.noOne`));
  const when = (iso: string | null) =>
    iso ? new Date(iso).toLocaleString(i18n.language, { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Berlin" }) : "";
  const candidates = admins.filter((a) => a.id !== currentUserId);
  const pending = (requests ?? []).filter((r) => r.status === "pending");
  const history = (requests ?? []).filter((r) => r.status !== "pending");

  const open = (next: Action) => {
    setAction(next);
    setReason("");
    setCode("");
    setFieldError("");
    if (next.kind === "request") setTarget("");
  };

  /** Server error codes → translated messages; the server's own text is the fallback. */
  const describe = (err: unknown): string => {
    if (isApiRequestError(err)) {
      const known = ["SELF_APPROVAL", "ALREADY_PENDING", "ALREADY_DECIDED", "EXPIRED", "NOT_FOUND", "INVALID_INPUT", "UNAVAILABLE", "AUDIT_UNAVAILABLE"];
      if (err.code && known.includes(err.code)) return t(`${K}.errors.${err.code}`);
      if (err.status === 403) return t(`${K}.errors.FORBIDDEN`);
      if (err.status === 429) return t(`${K}.errors.RATE_LIMITED`);
    }
    return t(`${K}.errors.generic`);
  };

  const submit = async () => {
    if (!action) return;
    const c = code.replace(/\D/g, "").slice(0, 6);
    if (action.kind === "request" && !target) return setFieldError(t(`${K}.validation.target`));
    if (action.kind !== "approve" && !reason.trim()) return setFieldError(t(`${K}.validation.reason`));
    if (action.kind !== "reject" && c.length !== 6) return setFieldError(t(`${K}.validation.code`));
    setFieldError("");
    setBusy(true);
    try {
      if (action.kind === "request") await requestAdminMfaReset(target, reason.trim(), c);
      if (action.kind === "approve") await approveAdminMfaReset(action.request.id, c);
      if (action.kind === "reject") await rejectAdminMfaReset(action.request.id, reason.trim());
      toast.success(t(`${K}.done.${action.kind}`));
      setAction(null);
      await load();
    } catch (err) {
      setFieldError(describe(err));
      if (isApiRequestError(err) && (err.code === "ALREADY_DECIDED" || err.code === "EXPIRED")) await load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={`${platformUi.contentCard} overflow-x-auto`} aria-labelledby="admin-mfa-resets-title">
      <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 id="admin-mfa-resets-title" className="mb-1 text-sm font-semibold">{t(`${K}.title`)}</h2>
          <p className="ac-field__hint">{t(`${K}.subtitle`)}</p>
        </div>
        <button type="button" className="ac-btn ac-btn--secondary ac-btn--sm" onClick={() => open({ kind: "request" })} disabled={candidates.length === 0}>
          {t(`${K}.requestButton`)}
        </button>
      </div>

      {action ? (
        <div className="mb-4 rounded-lg border border-border p-3" aria-live="polite">
          <h3 className="mb-1 text-sm font-semibold">
            {action.kind === "request" ? t(`${K}.action.request`) : t(`${K}.action.${action.kind}`, { email: action.request.target.email })}
          </h3>
          <p className="ac-field__hint mb-3">{t(`${K}.actionHint.${action.kind}`)}</p>
          <div className="flex flex-col gap-3 sm:max-w-md">
            {action.kind === "request" ? (
              <label className="flex flex-col gap-1 text-xs">
                {t(`${K}.target`)}
                <select className="ac-input" value={target} onChange={(e) => setTarget(e.target.value)}>
                  <option value="">{t(`${K}.chooseTarget`)}</option>
                  {candidates.map((a) => (
                    <option key={a.id} value={a.id}>{a.email}</option>
                  ))}
                </select>
              </label>
            ) : null}
            {action.kind !== "approve" ? (
              <label className="flex flex-col gap-1 text-xs">
                {t(`${K}.reason`)}
                <input className="ac-input" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
              </label>
            ) : null}
            {action.kind !== "reject" ? (
              <label className="flex flex-col gap-1 text-xs">
                {t(`${K}.code`)}
                <input
                  className="ac-input ac-mono"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                />
              </label>
            ) : null}
            {fieldError ? (
              <p className="text-sm font-medium text-destructive" role="alert">{fieldError}</p>
            ) : null}
            <div className="flex gap-2">
              <button type="button" className="ac-btn ac-btn--primary ac-btn--sm" disabled={busy} onClick={() => void submit()}>
                {busy ? t(`${K}.working`) : t(`${K}.confirm.${action.kind}`)}
              </button>
              <button type="button" className="ac-btn ac-btn--ghost ac-btn--sm" disabled={busy} onClick={() => setAction(null)}>
                {t(`${K}.cancel`)}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {failed ? <p className="text-sm text-destructive">{t(`${K}.loadError`)}</p> : null}
      {loading && !requests ? <p className="text-sm text-muted-foreground">{t(`${K}.loading`)}</p> : null}

      {requests ? (
        <>
          <h3 className="mb-1 mt-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t(`${K}.pendingTitle`)}</h3>
          {pending.length === 0 ? (
            <p className="mb-3 text-sm text-muted-foreground">{t(`${K}.noPending`)}</p>
          ) : (
            <table className="mb-4 w-full min-w-[760px] text-xs">
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th className="p-1">{t(`${K}.colTarget`)}</th>
                  <th className="p-1">{t(`${K}.colRequestedBy`)}</th>
                  <th className="p-1">{t(`${K}.colReason`)}</th>
                  <th className="p-1">{t(`${K}.colCreated`)}</th>
                  <th className="p-1">{t(`${K}.colExpires`)}</th>
                  <th className="p-1" />
                </tr>
              </thead>
              <tbody>
                {pending.map((r) => {
                  const mine = r.initiatedById === currentUserId;
                  const aboutMe = r.target.id === currentUserId;
                  return (
                    <tr key={r.id} className="border-t border-border align-top" data-testid="mfa-reset-pending-row">
                      <td className="p-1 font-medium">
                        {r.target.email}
                        <div className="mt-1"><PlatformAdminStatusBadge label={t(`${K}.status.pending`)} tone="pending" /></div>
                      </td>
                      <td className="p-1">{who(r.initiatedById)}</td>
                      <td className="p-1">{r.reason}</td>
                      <td className="p-1">{when(r.createdAt)}</td>
                      <td className="p-1">{when(r.expiresAt)}</td>
                      <td className="p-1 text-right">
                        <div className="flex flex-wrap justify-end gap-1">
                          {mine ? <span className="text-muted-foreground">{t(`${K}.awaitingOther`)}</span> : null}
                          {aboutMe ? <span className="text-muted-foreground">{t(`${K}.aboutYou`)}</span> : null}
                          {!mine && !aboutMe ? (
                            <button type="button" className="ac-btn ac-btn--primary ac-btn--sm" onClick={() => open({ kind: "approve", request: r })}>
                              {t(`${K}.approve`)}
                            </button>
                          ) : null}
                          <button type="button" className="ac-btn ac-btn--ghost ac-btn--sm" onClick={() => open({ kind: "reject", request: r })}>
                            {t(`${K}.reject`)}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}

          <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t(`${K}.historyTitle`)}</h3>
          {history.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t(`${K}.noHistory`)}</p>
          ) : (
            <table className="w-full min-w-[760px] text-xs">
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th className="p-1">{t(`${K}.colTarget`)}</th>
                  <th className="p-1">{t(`${K}.colOutcome`)}</th>
                  <th className="p-1">{t(`${K}.colRequestedBy`)}</th>
                  <th className="p-1">{t(`${K}.colDecidedBy`)}</th>
                  <th className="p-1">{t(`${K}.colReason`)}</th>
                  <th className="p-1">{t(`${K}.colCreated`)}</th>
                  <th className="p-1">{t(`${K}.colDecided`)}</th>
                </tr>
              </thead>
              <tbody>
                {history.map((r) => (
                  <tr key={r.id} className="border-t border-border align-top" data-testid="mfa-reset-history-row">
                    <td className="p-1 font-medium">{r.target.email}</td>
                    <td className="p-1">
                      <PlatformAdminStatusBadge label={t(`${K}.status.${r.status}`)} tone={STATUS_TONE[r.status]} />
                    </td>
                    <td className="p-1">{who(r.initiatedById)}</td>
                    <td className="p-1">
                      {r.status === "completed" ? who(r.approvedById) : r.status === "rejected" ? who(r.rejectedById) : <span className="text-muted-foreground">{t(`${K}.expiredAutomatically`)}</span>}
                    </td>
                    <td className="p-1">
                      {r.reason}
                      {r.rejectionReason ? <div className="text-muted-foreground">{t(`${K}.rejectedBecause`, { reason: r.rejectionReason })}</div> : null}
                    </td>
                    <td className="p-1">{when(r.createdAt)}</td>
                    <td className="p-1">{when(r.status === "completed" ? r.approvedAt : r.status === "rejected" ? r.rejectedAt : r.expiresAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      ) : null}
    </section>
  );
}
