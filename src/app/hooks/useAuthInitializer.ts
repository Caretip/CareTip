import { useEffect } from "react";

import { toast } from "sonner";

import {
  bootstrapRefreshSession,
  clearClientAuthStorage,
  clearClientSessionRevoked,
  isClientSessionRevoked,
  refreshSessionAPI,
} from "../lib/api";
import { ensureAuthSessionBootstrap } from "../lib/authBootstrap";
import {
  getAuthSessionFlags,
  markOnboardingStatusFromServer,
  markSessionBootstrapDegraded,
  markSessionBootstrapSettled,
} from "../lib/authSessionBootstrap";
import { bumpSessionEpoch, getSessionEpoch } from "../lib/authSessionEpoch";
import { getAuthUser, setAuthUser } from "../lib/authUserStore";
import { publishSessionEnded, subscribeSessionEnded, type SessionEndedReason } from "../lib/authSessionBroadcast";
import { captureLogoutSnapshot, performClientLogoutCleanup } from "../lib/clientLogout";
import { setMemoryAccessToken } from "../lib/accessTokenStore";

import { authDebug } from "../lib/authDebugLog";

import { logClientError } from "../lib/clientLog";

import {
  traceSessionValidationCompleted,
  traceSessionValidationStarted,
  warnLoaderStuck,
} from "../lib/loadingStateDiagnostics";

import { SERVICE_UNAVAILABLE_CLIENT_MESSAGE, userFacingErrorCopy } from "../lib/errorMessages";
import { ACCOUNT_DEACTIVATED_CODE, isApiRequestError } from "../lib/apiError";
import { isPublicAuthenticationPath } from "../lib/authSession";
import { isAuthenticatedAppShellPath } from "../lib/publicRoutes";
import { markSessionExpiredNotice } from "../lib/sessionExpiredNotice";
import { isDefinitiveRefreshFailure } from "../lib/authRefreshFailureClassification";

import type { SessionBootstrapResult } from "../lib/authSessionBootstrap";

import type { AuthResponse, BootstrapRefreshResult } from "../lib/api";

import { parseUser, type User } from "./useAuth";

import { normalizeStoredUser } from "../lib/authUserNormalize";
import {
  markClientSessionHint,
  shouldAttemptBootstrapRefresh,
} from "../lib/authSessionHint";
import { recordAuthSessionDiagnostic } from "../lib/authSessionDiagnostics";
import { subscribeAppResume } from "../lib/appResume";

const USER_STORAGE_KEY = "caretip_user";

const TRANSIENT_BOOTSTRAP_RETRY_MS = 4_000;
const TRANSIENT_BOOTSTRAP_RETRY_MAX = 8;
/** Never block the shell longer than this waiting on /api/auth/refresh. */
const BOOTSTRAP_REFRESH_TIMEOUT_MS = 12_000;
/** After transient refresh failure, unblock the shell in degraded mode (no forced logout). */
const TRANSIENT_DEGRADED_SETTLE_MS = 12_000;

function loadUserFromStorage(): User | null {
  try {
    const saved = localStorage.getItem(USER_STORAGE_KEY);
    if (!saved) return null;
    return normalizeStoredUser(JSON.parse(saved) as unknown);
  } catch (err) {
    logClientError("useAuthInitializer.localStorage", err);
    return null;
  }
}

function clearStoredSession() {
  clearClientAuthStorage();
}

function persistAuthResponse(data: AuthResponse): User {
  clearClientSessionRevoked();
  setMemoryAccessToken(data.token);
  const u = parseUser(data.user);
  localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(u));
  markClientSessionHint();
  markOnboardingStatusFromServer();
  return u;
}

function settleTransientBootstrapDegraded(reason: string): SessionBootstrapResult {
  authDebug("session_bootstrap", { outcome: reason });
  warnLoaderStuck("session-bootstrap-degraded", { reason, ...getAuthSessionFlags() });
  const stored = loadUserFromStorage();
  if (stored) setAuthUser(stored);
  markSessionBootstrapDegraded();
  traceSessionValidationCompleted(true);
  return { kind: "transient_error" };
}

/**
 * A stored session was refused at startup: say why where the user wanted to work (an old session
 * lapsing while browsing public pages is not news) and tell the other tabs.
 */
function announceStartupSessionEnd(accountDeactivated: boolean): void {
  const ended = accountDeactivated ? "deactivated" : "expired";
  const path = window.location.pathname;
  if (isAuthenticatedAppShellPath(path) || (accountDeactivated && isPublicAuthenticationPath(path))) {
    markSessionExpiredNotice(ended);
  }
  publishSessionEnded(ended);
}

function forceDefinitiveLogout(reason: string, accountDeactivated: boolean): SessionBootstrapResult {
  authDebug("session_bootstrap", { outcome: reason });
  recordAuthSessionDiagnostic("AUTH_BOOTSTRAP_REDIRECT_REASON", { reason });
  // Not marked revoked: that browser-wide flag is for sign-out and would stop other tabs verifying.
  // Already ended and announced by the API client when the shell was running degraded.
  const hadStoredSession = loadUserFromStorage() != null;
  clearStoredSession();
  if (hadStoredSession) announceStartupSessionEnd(accountDeactivated);
  setAuthUser(null);
  markSessionBootstrapSettled();
  traceSessionValidationCompleted(true);
  return { kind: "unauthenticated" };
}

async function bootstrapRefreshWithTimeout(
  hadLocalSession: boolean,
): Promise<BootstrapRefreshResult> {
  traceSessionValidationStarted();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<BootstrapRefreshResult>((resolve) => {
      timeoutId = setTimeout(() => {
        authDebug("session_bootstrap", { outcome: "refresh_timeout", hadLocalSession });
        resolve(hadLocalSession ? { kind: "transient_error" } : { kind: "unauthenticated" });
      }, BOOTSTRAP_REFRESH_TIMEOUT_MS);
    });
    return await Promise.race([bootstrapRefreshSession(), timeoutPromise]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

/** Apply bootstrap off the React commit phase — use setAuthUser, not flushSync commitAuthUser. */
function applyBootstrapResult(result: SessionBootstrapResult, epochAtStart: number): void {
  if (getSessionEpoch() !== epochAtStart) {
    markSessionBootstrapSettled();
    return;
  }

  if (result.kind === "authenticated") {
    setAuthUser(persistAuthResponse(result.data));
    markOnboardingStatusFromServer();
    markSessionBootstrapSettled();
    traceSessionValidationCompleted(true);
    return;
  }

  if (result.kind === "unauthenticated") {
    setAuthUser(null);
    markSessionBootstrapSettled();
    traceSessionValidationCompleted(true);
    return;
  }

  const stored = loadUserFromStorage();
  setAuthUser(stored);
}

/**
 * Another tab's session ended. Logout is certain, so follow it. Expiry is that tab's report, so
 * verify with this tab's own coordinated refresh: a refusal clears the session through the normal
 * path, and a network error leaves the user signed in.
 */
function onSessionEndedInAnotherTab(reason: SessionEndedReason): void {
  if (!getAuthUser()) return;
  if (reason === "logout") {
    performClientLogoutCleanup(captureLogoutSnapshot());
    return;
  }
  void refreshSessionAPI()
    .then((data) => {
      setAuthUser(persistAuthResponse(data));
    })
    .catch((err) => {
      authDebug("session_ended_verify_failed", { definitive: isDefinitiveRefreshFailure(err) });
    });
}

/**
 * Runs once at app root — restores session from storage + POST /api/auth/refresh before route guards redirect.
 */
export function useAuthInitializer(): void {
  useEffect(() => subscribeSessionEnded(onSessionEndedInAnotherTab), []);

  useEffect(() => {
    let transientRetryTimer: number | null = null;
    let transientSettleTimer: number | null = null;
    let transientRetryAttempt = 0;
    /** Epoch of the session still waiting on a transient-failure retry (null when none is pending). */
    let transientEpoch: number | null = null;
    let transientRetryInFlight = false;

    const clearTransientTimers = () => {
      if (transientRetryTimer != null) {
        window.clearTimeout(transientRetryTimer);
        transientRetryTimer = null;
      }
      if (transientSettleTimer != null) {
        window.clearTimeout(transientSettleTimer);
        transientSettleTimer = null;
      }
    };

    const scheduleTransientRetry = (epochAtStart: number, delayMs: number) => {
      transientEpoch = epochAtStart;
      transientRetryTimer = window.setTimeout(() => {
        transientRetryTimer = null;
        if (getSessionEpoch() !== epochAtStart) return;
        if (getAuthSessionFlags().sessionValidated && !getAuthSessionFlags().sessionConnectivityDegraded) {
          return;
        }

        transientRetryInFlight = true;
        void refreshSessionAPI()
          .finally(() => {
            transientRetryInFlight = false;
          })
          .then((data) => {
            if (getSessionEpoch() !== epochAtStart) return;
            clearTransientTimers();
            transientEpoch = null;
            transientRetryAttempt = 0;
            setAuthUser(persistAuthResponse(data));
            markOnboardingStatusFromServer();
            markSessionBootstrapSettled();
            traceSessionValidationCompleted(true);
          })
          .catch((err) => {
            if (getSessionEpoch() !== epochAtStart) return;
            if (getAuthSessionFlags().sessionValidated && !getAuthSessionFlags().sessionConnectivityDegraded) {
              return;
            }
            if (isDefinitiveRefreshFailure(err)) {
              clearTransientTimers();
              transientEpoch = null;
              const deactivated = isApiRequestError(err) && err.code === ACCOUNT_DEACTIVATED_CODE;
              applyBootstrapResult(
                forceDefinitiveLogout("transient_retry_auth_invalid", deactivated),
                epochAtStart,
              );
              return;
            }
            transientRetryAttempt += 1;
            if (transientRetryAttempt >= TRANSIENT_BOOTSTRAP_RETRY_MAX) {
              applyBootstrapResult(settleTransientBootstrapDegraded("transient_retry_exhausted"), epochAtStart);
              scheduleTransientRetry(epochAtStart, TRANSIENT_BOOTSTRAP_RETRY_MS * 4);
              return;
            }
            scheduleTransientRetry(epochAtStart, TRANSIENT_BOOTSTRAP_RETRY_MS);
          });
      }, delayMs);
    };

    const scheduleTransientRecovery = (epochAtStart: number) => {
      clearTransientTimers();

      transientSettleTimer = window.setTimeout(() => {
        transientSettleTimer = null;
        if (getSessionEpoch() !== epochAtStart) return;
        if (getAuthSessionFlags().sessionValidated) return;
        applyBootstrapResult(settleTransientBootstrapDegraded("transient_settle_degraded"), epochAtStart);
      }, TRANSIENT_DEGRADED_SETTLE_MS);

      scheduleTransientRetry(epochAtStart, TRANSIENT_BOOTSTRAP_RETRY_MS);
    };

    /**
     * The session could not be confirmed (network down, API unreachable) and the next retry is on a
     * timer of up to 16s. When the app resumes, the network returns, or the user asks, try now.
     */
    const retryTransientNow = () => {
      if (transientEpoch == null || transientRetryInFlight) return;
      if (getSessionEpoch() !== transientEpoch) return;
      const flags = getAuthSessionFlags();
      if (flags.sessionValidated && !flags.sessionConnectivityDegraded) return;
      if (transientRetryTimer != null) {
        window.clearTimeout(transientRetryTimer);
        transientRetryTimer = null;
      }
      scheduleTransientRetry(transientEpoch, 0);
    };
    const unsubscribeResume = subscribeAppResume(retryTransientNow);
    sessionReconnectRequest = retryTransientNow;

    ensureAuthSessionBootstrap(
      async () => {
        if (isClientSessionRevoked()) {
          clearStoredSession();
          return { kind: "unauthenticated" };
        }

        const hadLocalSession = Boolean(loadUserFromStorage());

        if (hadLocalSession) {
          const cached = loadUserFromStorage();
          if (cached) setAuthUser(cached);
        }

        if (!shouldAttemptBootstrapRefresh(hadLocalSession)) {
          authDebug("session_bootstrap", { outcome: "anonymous_skip_refresh" });
          return { kind: "unauthenticated" };
        }

        const refresh = await bootstrapRefreshWithTimeout(hadLocalSession);
        if (refresh.kind === "authenticated") {
          return { kind: "authenticated", data: refresh.data };
        }

        if (refresh.kind === "transient_error") {
          if (hadLocalSession) {
            toast.error(userFacingErrorCopy(SERVICE_UNAVAILABLE_CLIENT_MESSAGE), { id: "caretip-auth-refresh-503" });
            authDebug("session_bootstrap", { outcome: "transient_error" });
            logClientError(
              "useAuthInitializer.sessionBootstrap.transient",
              new Error("bootstrap refresh transient failure"),
            );
            return { kind: "transient_error" };
          }
          authDebug("session_bootstrap", { outcome: "anonymous_transient_error" });
          return { kind: "unauthenticated" };
        }

        if (hadLocalSession) {
          authDebug("session_bootstrap", { outcome: "expired_local_session" });
          recordAuthSessionDiagnostic("AUTH_BOOTSTRAP_REDIRECT_REASON", {
            reason: "expired_local_session",
          });
          clearStoredSession();
          announceStartupSessionEnd(refresh.accountDeactivated === true);
        } else {
          authDebug("session_bootstrap", { outcome: "anonymous_no_refresh_session" });
        }
        return { kind: "unauthenticated" };
      },
      (result, epochAtStart) => {
        applyBootstrapResult(result, epochAtStart);
        if (result.kind === "transient_error") {
          scheduleTransientRecovery(epochAtStart);
        } else {
          clearTransientTimers();
          transientEpoch = null;
        }
      },
    );

    return () => {
      clearTransientTimers();
      unsubscribeResume();
      if (sessionReconnectRequest === retryTransientNow) sessionReconnectRequest = null;
    };
  }, []);
}

let sessionReconnectRequest: (() => void) | null = null;

/** "Try again" while the session is unconfirmed: retries the refresh now instead of on the timer. */
export function requestSessionReconnect(): void {
  sessionReconnectRequest?.();
}
