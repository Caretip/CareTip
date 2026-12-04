import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";
import { toast } from "sonner";
import { getAuthSessionFlags, subscribeAuthSessionFlags } from "../lib/authSessionBootstrap";
import { getAuthUser, subscribeAuthUser } from "../lib/authUserStore";
import { isAuthenticatedAppShellPath } from "../lib/publicRoutes";
import { requestSessionReconnect } from "../hooks/useAuthInitializer";

function subscribeOnline(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

const readOnline = () => (typeof navigator === "undefined" ? true : navigator.onLine !== false);
const readDegraded = () => getAuthSessionFlags().sessionConnectivityDegraded;

/**
 * Says why a signed-in page is not loading when CareTip cannot be reached (offline, or the session
 * could not be confirmed at startup), instead of leaving skeletons with no explanation. Retries happen
 * on their own; "Try again" starts one now. Not shown on public pages or to signed-out visitors.
 */
export function SessionConnectivityBanner() {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const degraded = useSyncExternalStore(subscribeAuthSessionFlags, readDegraded, () => false);
  const online = useSyncExternalStore(subscribeOnline, readOnline, () => true);
  const user = useSyncExternalStore(subscribeAuthUser, getAuthUser, () => null);
  const [retrying, setRetrying] = useState(false);
  const wasDegraded = useRef(false);

  const inApp = Boolean(user) && isAuthenticatedAppShellPath(pathname);
  const show = inApp && (degraded || !online);

  useEffect(() => {
    if (degraded) {
      wasDegraded.current = true;
      return;
    }
    setRetrying(false);
    if (wasDegraded.current && inApp) {
      toast.success(t("common.connectivity.restored"), { id: "caretip-connectivity-restored" });
    }
    wasDegraded.current = false;
  }, [degraded, inApp, t]);

  useEffect(() => {
    if (!retrying) return;
    const id = window.setTimeout(() => setRetrying(false), 4_000);
    return () => window.clearTimeout(id);
  }, [retrying]);

  if (!show) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-x-0 bottom-4 z-[60] flex justify-center px-4 pointer-events-none"
    >
      <div className="pointer-events-auto flex w-full max-w-md items-center gap-3 rounded-xl border border-border bg-card px-4 py-3 text-card-foreground shadow-lg">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold">
            {online ? t("common.connectivity.reconnectingTitle") : t("common.connectivity.offlineTitle")}
          </p>
          <p className="text-xs text-muted-foreground">{t("common.connectivity.body")}</p>
        </div>
        {online ? (
          <button
            type="button"
            className="caretip-btn-primary shrink-0 rounded-lg px-3 py-2 text-sm"
            disabled={retrying}
            aria-busy={retrying}
            onClick={() => {
              setRetrying(true);
              requestSessionReconnect();
            }}
          >
            {t("common.connectivity.retry")}
          </button>
        ) : null}
      </div>
    </div>
  );
}
