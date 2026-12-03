import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { platformUi } from "./platformDashboardUi";
import { PlatformAdminStatusBadge } from "./PlatformPageChrome";
import {
  fetchMyPlatformSessions,
  revokeMyOtherPlatformSessions,
  revokeMyPlatformSession,
  type PlatformAdminSession,
} from "../../lib/api";
import { toUserFriendlyMessage } from "../../lib/errorMessages";
import { logClientError } from "../../lib/clientLog";

const K = "admin.mySessions";

/** The signed-in admin's own active sessions (device hint, network prefix, times) with sign-out. */
export function PlatformMySessionsPanel() {
  const { t, i18n } = useTranslation();
  const [sessions, setSessions] = useState<PlatformAdminSession[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setSessions((await fetchMyPlatformSessions()).sessions);
      setFailed(false);
    } catch (err) {
      logClientError("platform.mySessions.load", err);
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const when = (iso: string) =>
    new Date(iso).toLocaleString(i18n.language, { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Berlin" });

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      toast.success(t(`${K}.revoked`));
      await load();
    } catch (err) {
      toast.error(toUserFriendlyMessage(err) || t(`${K}.failed`));
    } finally {
      setBusy(false);
    }
  };

  const others = (sessions ?? []).filter((s) => !s.current).length;

  return (
    <section className={`${platformUi.contentCard} overflow-x-auto`} aria-labelledby="my-sessions-title">
      <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 id="my-sessions-title" className="mb-1 text-sm font-semibold">{t(`${K}.title`)}</h2>
          <p className="ac-field__hint">{t(`${K}.subtitle`)}</p>
        </div>
        {others > 0 ? (
          <button type="button" className="ac-btn ac-btn--secondary ac-btn--sm" disabled={busy} onClick={() => void run(revokeMyOtherPlatformSessions)}>
            {t(`${K}.revokeOthers`, { count: others })}
          </button>
        ) : null}
      </div>
      {failed ? <p className="text-sm text-destructive">{t(`${K}.loadError`)}</p> : null}
      {sessions ? (
        <table className="w-full min-w-[640px] text-xs">
          <thead>
            <tr className="text-left text-muted-foreground">
              <th className="p-1">{t(`${K}.colDevice`)}</th>
              <th className="p-1">{t(`${K}.colNetwork`)}</th>
              <th className="p-1">{t(`${K}.colStarted`)}</th>
              <th className="p-1">{t(`${K}.colLastUsed`)}</th>
              <th className="p-1">{t(`${K}.colEnds`)}</th>
              <th className="p-1" />
            </tr>
          </thead>
          <tbody>
            {sessions.map((s) => (
              <tr key={s.id} className="border-t border-border align-top">
                <td className="p-1">
                  <span className="line-clamp-2 break-all">{s.userAgent ?? t(`${K}.unknownDevice`)}</span>
                  {s.current ? <PlatformAdminStatusBadge label={t(`${K}.current`)} tone="success" className="mt-1" /> : null}
                </td>
                <td className="p-1 font-mono">{s.ipPrefix ?? <span className="font-sans text-muted-foreground">{t(`${K}.unknownNetwork`)}</span>}</td>
                <td className="p-1">{when(s.startedAt)}</td>
                <td className="p-1">{when(s.lastUsedAt)}</td>
                <td className="p-1">{when(s.expiresAt)}</td>
                <td className="p-1 text-right">
                  {!s.current ? (
                    <button type="button" className="ac-btn ac-btn--ghost ac-btn--sm" disabled={busy} onClick={() => void run(() => revokeMyPlatformSession(s.id))}>
                      {t(`${K}.revoke`)}
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </section>
  );
}
