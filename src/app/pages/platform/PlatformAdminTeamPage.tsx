import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { UserCog } from "lucide-react";
import { toast } from "sonner";
import { PlatformPage, PlatformPageHeader, PlatformAdminStatusBadge } from "../../components/platform/PlatformPageChrome";
import { platformUi } from "../../components/platform/platformDashboardUi";
import { useAuth } from "../../hooks/useAuth";
import {
  approvePlatformAdminLifecycleRequest,
  deactivatePlatformAdminAPI,
  fetchPlatformAdmins,
  rejectPlatformAdminLifecycleRequest,
  requestPlatformAdminInvitation,
  requestPlatformAdminReactivation,
  revokePlatformAdminSessionsAPI,
  type PlatformAdminLifecycleRequest,
  type PlatformAdminRow,
} from "../../lib/api";
import { toUserFriendlyMessage } from "../../lib/errorMessages";
import { logClientError } from "../../lib/clientLog";
import { PlatformAdminMfaResetPanel } from "../../components/platform/PlatformAdminMfaResetPanel";

const K = "admin.teamPage";

type Action =
  | { kind: "invite"; email: string }
  | { kind: "deactivate"; admin: PlatformAdminRow }
  | { kind: "reactivate"; admin: PlatformAdminRow }
  | { kind: "revokeSessions"; admin: PlatformAdminRow }
  | { kind: "approve"; request: PlatformAdminLifecycleRequest }
  | { kind: "reject"; request: PlatformAdminLifecycleRequest };

/** Actions that need a fresh authenticator code (enforced by the server; the form only collects it). */
const NEEDS_CODE: Action["kind"][] = ["invite", "deactivate", "reactivate", "revokeSessions", "approve"];
const NEEDS_REASON: Action["kind"][] = ["invite", "deactivate", "reactivate", "revokeSessions", "reject"];

/**
 * Platform administrators: list, two-person invitations and reactivation, deactivation and session
 * revocation. Every rule (step-up code, second approver, last-admin protection) is enforced by the API.
 */
export function PlatformAdminTeamPage() {
  const { t, i18n } = useTranslation();
  const { user } = useAuth();
  const [admins, setAdmins] = useState<PlatformAdminRow[]>([]);
  const [requests, setRequests] = useState<PlatformAdminLifecycleRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [inviteEmail, setInviteEmail] = useState("");
  const [action, setAction] = useState<Action | null>(null);
  const [reason, setReason] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState("");
  const panelRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    try {
      const data = await fetchPlatformAdmins();
      setAdmins(data.admins);
      setRequests(data.requests);
    } catch (err) {
      logClientError("platform.adminTeam.load", err);
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const emailOf = useMemo(() => new Map(admins.map((a) => [a.id, a.email])), [admins]);
  const when = (iso: string | null) =>
    iso ? new Date(iso).toLocaleString(i18n.language, { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Berlin" }) : "";

  const open = (next: Action) => {
    setAction(next);
    setReason("");
    setCode("");
    setFormError("");
  };

  // The form opens right where it was asked for (under the row or the invite form): bring it into
  // view and put the cursor in its first field.
  useEffect(() => {
    if (!action) return;
    const el = panelRef.current;
    el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    el?.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
  }, [action]);

  const isRowAction = (a: PlatformAdminRow) =>
    !!action && (action.kind === "deactivate" || action.kind === "reactivate" || action.kind === "revokeSessions") && action.admin.id === a.id;
  const isRequestAction = (r: PlatformAdminLifecycleRequest) =>
    !!action && (action.kind === "approve" || action.kind === "reject") && action.request.id === r.id;

  const submit = async () => {
    if (!action) return;
    const c = code.replace(/\D/g, "").slice(0, 6);
    if (NEEDS_REASON.includes(action.kind) && !reason.trim()) {
      setFormError(t(`${K}.reasonRequired`));
      return;
    }
    if (NEEDS_CODE.includes(action.kind) && c.length !== 6) {
      setFormError(t(`${K}.codeRequired`));
      return;
    }
    setFormError("");
    setBusy(true);
    try {
      switch (action.kind) {
        case "invite":
          await requestPlatformAdminInvitation(action.email, reason.trim(), c);
          setInviteEmail("");
          break;
        case "deactivate":
          await deactivatePlatformAdminAPI(action.admin.id, reason.trim(), c);
          break;
        case "reactivate":
          await requestPlatformAdminReactivation(action.admin.id, reason.trim(), c);
          break;
        case "revokeSessions":
          await revokePlatformAdminSessionsAPI(action.admin.id, reason.trim(), c);
          break;
        case "approve":
          await approvePlatformAdminLifecycleRequest(action.request.id, c);
          break;
        case "reject":
          await rejectPlatformAdminLifecycleRequest(action.request.id, reason.trim());
          break;
      }
      toast.success(t(`${K}.done.${action.kind}`));
      setAction(null);
      await load();
    } catch (err) {
      setFormError(toUserFriendlyMessage(err) || t(`${K}.failed`));
    } finally {
      setBusy(false);
    }
  };

  const actionTitle = (a: Action) => {
    switch (a.kind) {
      case "invite":
        return t(`${K}.action.invite`, { email: a.email });
      case "deactivate":
      case "reactivate":
      case "revokeSessions":
        return t(`${K}.action.${a.kind}`, { email: a.admin.email });
      case "approve":
      case "reject":
        return t(`${K}.action.${a.kind}`, { subject: a.request.email ?? emailOf.get(a.request.targetUserId ?? "") ?? t(`${K}.unknownAdmin`) });
    }
  };

  /** The reason / code form, rendered inline where the action was started. */
  const actionPanel = (a: Action) => (
    <div ref={panelRef} className="my-2 rounded-lg border border-border bg-muted/30 p-3 text-left" aria-live="polite" role="group" aria-label={actionTitle(a)}>
      <h3 className="mb-1 text-sm font-semibold">{actionTitle(a)}</h3>
      <p className="ac-field__hint mb-3">{t(`${K}.actionHint.${a.kind}`)}</p>
      <div className="flex flex-col gap-3 sm:max-w-md">
        {NEEDS_REASON.includes(a.kind) ? (
          <label className="flex flex-col gap-1 text-xs">
            {t(`${K}.reason`)}
            <input className="ac-input" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
          </label>
        ) : null}
        {NEEDS_CODE.includes(a.kind) ? (
          <label className="flex flex-col gap-1 text-xs">
            {t(`${K}.code`)}
            <input
              className="ac-input ac-mono"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submit();
              }}
            />
          </label>
        ) : null}
        {formError ? (
          <p className="text-sm font-medium text-destructive" role="alert">{formError}</p>
        ) : null}
        <div className="flex gap-2">
          <button type="button" className="ac-btn ac-btn--primary ac-btn--sm" disabled={busy} onClick={() => void submit()}>
            {t(`${K}.confirm`)}
          </button>
          <button type="button" className="ac-btn ac-btn--ghost ac-btn--sm" disabled={busy} onClick={() => setAction(null)}>
            {t(`${K}.cancel`)}
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <PlatformPage>
      <PlatformPageHeader icon={UserCog} title={t(`${K}.title`)} subtitle={t(`${K}.subtitle`)} />
      <div className="space-y-6">
        {failed ? <p className="text-sm text-destructive">{t(`${K}.loadError`)}</p> : null}

        <section className={`${platformUi.contentCard} overflow-x-auto`}>
          <h2 className="mb-2 text-sm font-semibold">{t(`${K}.adminsTitle`)}</h2>
          {loading ? <p className="text-sm text-muted-foreground">{t(`${K}.loading`)}</p> : null}
          <table className="w-full min-w-[720px] text-xs">
            <thead>
              <tr className="text-left text-muted-foreground">
                <th className="p-1">{t(`${K}.colAdmin`)}</th>
                <th className="p-1">{t(`${K}.colStatus`)}</th>
                <th className="p-1 text-right">{t(`${K}.colSessions`)}</th>
                <th className="p-1">{t(`${K}.colLastActive`)}</th>
                <th className="p-1" />
              </tr>
            </thead>
            <tbody>
              {admins.map((a) => {
                const self = a.id === user?.id;
                const active = a.isActive && a.accountStatus === "active";
                return (
                  <Fragment key={a.id}>
                  <tr className="border-t border-border align-top">
                    <td className="p-1 font-medium">
                      {a.email}
                      {self ? <span className="ml-1 text-muted-foreground">({t(`${K}.you`)})</span> : null}
                    </td>
                    <td className="p-1">
                      <div className="flex flex-wrap gap-1">
                        <PlatformAdminStatusBadge label={t(`${K}.status.${active ? "active" : "deactivated"}`)} tone={active ? "success" : "neutral"} />
                        {!a.twoFactorEnabled ? <PlatformAdminStatusBadge label={t(`${K}.status.mfaPending`)} tone="attention" /> : null}
                        {a.passwordChangeRequired ? <PlatformAdminStatusBadge label={t(`${K}.status.passwordPending`)} tone="attention" /> : null}
                      </div>
                    </td>
                    <td className="p-1 text-right tabular-nums">{a.activeSessions}</td>
                    <td className="p-1">{a.lastActiveAt ? when(a.lastActiveAt) : <span className="text-muted-foreground">{t(`${K}.noActiveSession`)}</span>}</td>
                    <td className="p-1 text-right">
                      <div className="flex flex-wrap justify-end gap-1">
                        {active && !self ? (
                          <button type="button" className="ac-btn ac-btn--ghost ac-btn--sm" onClick={() => open({ kind: "deactivate", admin: a })}>
                            {t(`${K}.deactivate`)}
                          </button>
                        ) : null}
                        {!active ? (
                          <button type="button" className="ac-btn ac-btn--ghost ac-btn--sm" onClick={() => open({ kind: "reactivate", admin: a })}>
                            {t(`${K}.reactivate`)}
                          </button>
                        ) : null}
                        {active && a.activeSessions > 0 ? (
                          <button type="button" className="ac-btn ac-btn--ghost ac-btn--sm" onClick={() => open({ kind: "revokeSessions", admin: a })}>
                            {t(`${K}.revokeSessions`)}
                          </button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                  {action && isRowAction(a) ? (
                    <tr>
                      <td colSpan={5} className="p-1">{actionPanel(action)}</td>
                    </tr>
                  ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </section>

        <section className={`${platformUi.contentCard} overflow-x-auto`}>
          <h2 className="mb-1 text-sm font-semibold">{t(`${K}.requestsTitle`)}</h2>
          <p className="ac-field__hint mb-2">{t(`${K}.requestsHint`)}</p>
          {requests.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t(`${K}.noRequests`)}</p>
          ) : (
            <table className="w-full min-w-[720px] text-xs">
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th className="p-1">{t(`${K}.colRequest`)}</th>
                  <th className="p-1">{t(`${K}.colReason`)}</th>
                  <th className="p-1">{t(`${K}.colRequestedBy`)}</th>
                  <th className="p-1">{t(`${K}.colExpires`)}</th>
                  <th className="p-1" />
                </tr>
              </thead>
              <tbody>
                {requests.map((r) => {
                  const mine = r.initiatedById === user?.id;
                  const subject = r.email ?? emailOf.get(r.targetUserId ?? "") ?? t(`${K}.unknownAdmin`);
                  return (
                    <Fragment key={r.id}>
                    <tr className="border-t border-border align-top">
                      <td className="p-1">
                        <span className="font-medium">{t(`${K}.kind.${r.kind}`)}</span> · {subject}
                        {r.status === "invited" ? <span className="ml-1 text-muted-foreground">({t(`${K}.invitedSent`)})</span> : null}
                      </td>
                      <td className="p-1">{r.reason}</td>
                      <td className="p-1">{emailOf.get(r.initiatedById) ?? r.initiatedById}</td>
                      <td className="p-1">{when(r.status === "invited" ? r.inviteExpiresAt : r.expiresAt)}</td>
                      <td className="p-1 text-right">
                        <div className="flex flex-wrap justify-end gap-1">
                          {r.status === "pending_approval" && !mine ? (
                            <button type="button" className="ac-btn ac-btn--primary ac-btn--sm" onClick={() => open({ kind: "approve", request: r })}>
                              {t(`${K}.approve`)}
                            </button>
                          ) : null}
                          {r.status === "pending_approval" && mine ? (
                            <span className="text-muted-foreground">{t(`${K}.awaitingOther`)}</span>
                          ) : null}
                          <button type="button" className="ac-btn ac-btn--ghost ac-btn--sm" onClick={() => open({ kind: "reject", request: r })}>
                            {r.status === "invited" ? t(`${K}.revokeInvitation`) : t(`${K}.reject`)}
                          </button>
                        </div>
                      </td>
                    </tr>
                    {action && isRequestAction(r) ? (
                      <tr>
                        <td colSpan={5} className="p-1">{actionPanel(action)}</td>
                      </tr>
                    ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          )}
        </section>

        <PlatformAdminMfaResetPanel admins={admins} currentUserId={user?.id} />

        <section className={platformUi.contentCard}>
          <h2 className="mb-1 text-sm font-semibold">{t(`${K}.inviteTitle`)}</h2>
          <p className="ac-field__hint mb-3">{t(`${K}.inviteHint`)}</p>
          <form
            className="flex flex-col gap-2 sm:max-w-md sm:flex-row"
            onSubmit={(e) => {
              e.preventDefault();
              if (inviteEmail.trim()) open({ kind: "invite", email: inviteEmail.trim() });
            }}
          >
            <input
              className="ac-input flex-1"
              type="email"
              autoComplete="off"
              placeholder={t(`${K}.inviteEmail`)}
              aria-label={t(`${K}.inviteEmail`)}
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
            />
            <button type="submit" className="ac-btn ac-btn--secondary ac-btn--sm">
              {t(`${K}.inviteButton`)}
            </button>
          </form>
          {action?.kind === "invite" ? actionPanel(action) : null}
        </section>
      </div>
    </PlatformPage>
  );
}
