/**
 * API client for Caretip backend.
 * Base URL: VITE_API_URL (e.g. http://localhost:3001)
 * All errors are translated to user-friendly messages before being thrown.
 */

import {
  toUserFriendlyMessage,
  fallbackMessageForHttpStatus,
  SERVICE_UNAVAILABLE_CLIENT_MESSAGE,
  API_WAKEUP_NETWORK_MESSAGE,
  CONNECTIVITY_ERROR_FLAG,
  SERVER_ERROR_MESSAGE,
  isAbortError,
  isApiConnectivityError,
} from "./errorMessages";
import {
  ApiRequestError,
  EMAIL_NOT_VERIFIED_CODE,
  GOOGLE_ACCOUNT_NOT_REGISTERED_CODE,
  OAUTH_EMAIL_REQUIRED_CODE,
  OAUTH_SIGN_IN_FAILED_CODE,
  PENDING_VERIFICATION_CODE,
  ACCOUNT_DEACTIVATED_CODE,
  SESSION_REFRESH_REJECTED_CODE,
  SUBSCRIPTION_REQUIRED_CODE,
  PLAN_CAPABILITY_REQUIRED_CODE,
  PLAN_LIMIT_EXCEEDED_CODE,
} from "./apiError";
import { hasClientStoredSession } from "./authUserStore";
import { countCsvRecords, exportRowCountHeader } from "./csvExportIntegrity";
import { hasClientSessionHint } from "./authSessionHint";
import { resolveApiBaseUrl, resolveLegacyApiBaseUrl } from "./apiOrigin";
import { classifyFileUrl } from "./authedFileUrl";
import { withAuthCredentialExchangeDeadline } from "./authCredentialExchangeDeadline";
import { logClientError } from "./clientLog";
import type { OAuthProviderId } from "./oauthProviderIds";
import { captureClientException } from "./sentry";
import { prepareLogoFileForUpload, validateImageFileForUpload } from "./imageClientUpload";
import {
  primeSubscriptionEntitlementsFromSession,
  primeSubscriptionTierFromSession,
} from "./subscriptionSessionCache";
import { resolveSubscriptionTier } from "./subscriptionCapabilities";
import { authDebug } from "./authDebugLog";
import {
  devTrackDeduped,
  devTrackEnd,
  devTrackStart,
  resolveDashboardApiDebugTarget,
} from "./dashboardDevDebug";
import {
  getAuthSessionFlags,
  isSessionBootstrapInProgress,
  whenSessionBootstrapSettled,
} from "./authSessionBootstrap";
import { logDashboardTenantRequest } from "./dashboardTenantLog";
import {
  clearFacebookOAuthDiagnostic,
  facebookOAuthDiagnosticHeaderName,
  getFacebookOAuthDiagnosticId,
  logFacebookOAuthDiagnostic,
} from "./facebookOAuthDiagnostic";
import { clearClientSessionHint } from "./authSessionHint";
import { notifyAuthStorageSync } from "./authStorageSync";
import { publishSessionEnded } from "./authSessionBroadcast";
import {
  clearMemoryAccessToken,
  getMemoryAccessToken,
  migrateLegacyAccessTokenFromStorage,
  setMemoryAccessToken,
} from "./accessTokenStore";
import { guestQrScanHeaders, getOrCreateQrScanSessionId } from "./qrScanSession";
import { coerceLocationReviewLinkFields, sanitizeGuestExternalReviews } from "./externalReviewLinks";
import {
  coordinateCrossTabRefresh,
  hasRecentPeerRefreshSuccess,
  RefreshCoordinationTimeoutError,
} from "./authRefreshCoordination";
import { clearSessionExpiredNotice, markSessionExpiredNotice } from "./sessionExpiredNotice";
import { getSessionEpoch } from "./authSessionEpoch";
import { clearSessionConnectivityDegraded } from "./authSessionBootstrap";
import { subscribeAppResume } from "./appResume";
import { recordAuthSessionDiagnostic } from "./authSessionDiagnostics";
import {
  AUTH_REFRESH_PATHNAME,
  clearPageOriginAuthRefresh,
  resolveBrowserAuthRefreshUrl,
} from "./pageOriginAuthRefresh";
import {
  type LegacySessionMigrationResult,
  isLegacySessionMigrationDone,
  migrateLegacySession,
  noteCurrentHostSessionEstablished,
  shouldAttemptLegacySessionMigration,
} from "./legacySessionMigration";

export { preferPageOriginAuthRefresh, clearPageOriginAuthRefresh } from "./pageOriginAuthRefresh";

export { migrateLegacyAccessTokenFromStorage } from "./accessTokenStore";

/** Set on explicit logout; blocks silent refresh until the next successful sign-in. */
export const SESSION_REVOKED_STORAGE_KEY = "caretip_session_revoked";

export function isClientSessionRevoked(): boolean {
  try {
    return localStorage.getItem(SESSION_REVOKED_STORAGE_KEY) != null;
  } catch {
    return false;
  }
}

export function markClientSessionRevoked(): void {
  try {
    localStorage.setItem(SESSION_REVOKED_STORAGE_KEY, String(Date.now()));
  } catch {
    // ignore
  }
}

/** IANA timezone from the browser (e.g. Europe/Berlin) for login security emails. */
export function getBrowserTimeZone(): string | undefined {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === "string" && tz.trim() ? tz.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function clearClientSessionRevoked(): void {
  clearSessionExpiredNotice();
  try {
    localStorage.removeItem(SESSION_REVOKED_STORAGE_KEY);
  } catch {
    // ignore
  }
}

const LOGOUT_PENDING_STORAGE_KEY = "caretip_logout_pending";

/** True while explicit sign-out is in flight (route loaders show signing-out copy). */
export function isLogoutPending(): boolean {
  try {
    return sessionStorage.getItem(LOGOUT_PENDING_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function markLogoutPending(): void {
  try {
    sessionStorage.setItem(LOGOUT_PENDING_STORAGE_KEY, "1");
  } catch {
    // ignore
  }
}

export function clearLogoutPending(): void {
  try {
    sessionStorage.removeItem(LOGOUT_PENDING_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function cancelPendingSessionRefresh(): void {
  refreshSingleton = null;
}

function isAuthRefreshRequestUrl(url: string): boolean {
  return requestUrlPathname(url) === AUTH_REFRESH_PATHNAME;
}

type RefreshSessionResult =
  | { ok: true; data: AuthResponse }
  | { ok: false; status: number; shouldClearSession: boolean; accountDeactivated?: boolean };

/** Single-flight refresh: shared by `refreshSessionAPI` and 401 recovery (`refreshAccessToken`). */
let refreshSingleton: Promise<RefreshSessionResult> | null = null;
let refreshFailureCooldownUntil = 0;
const REFRESH_FAILURE_COOLDOWN_MS = 15_000;

/** Read-only: a refresh (including legacy-host session migration) is in flight in this tab. */
export function isSessionRefreshInFlight(): boolean {
  return refreshSingleton !== null;
}

/** Validates `{ token, user }` auth payloads from login, OAuth, refresh, and MFA completion. */
export function parseAuthResponsePayload(data: unknown): AuthResponse | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (typeof d.token !== "string" || !d.token.trim()) return null;
  const u = d.user;
  if (!u || typeof u !== "object") return null;
  const ur = u as Record<string, unknown>;
  if (typeof ur.id !== "string" || typeof ur.email !== "string" || typeof ur.role !== "string") return null;
  return data as AuthResponse;
}

function parseAuthRefreshPayload(data: unknown): AuthResponse | null {
  return parseAuthResponsePayload(data);
}

/**
 * POST /api/auth/refresh.
 * A refresh POST rotates the cookie server-side, so it is only re-sent when the server confirmed
 * this attempt changed nothing (409 conflict, or 503 with `retryable: true`). Network failures and
 * other 5xx are ambiguous — the rotation may have committed — and are handed back as transient
 * failures; later recovery relies on the server's bounded rotation grace window.
 * Stops after auth rejection (401/403) immediately.
 * After final failure: caller should clear session (handled in {@link ensureRefreshedSession}).
 */
type RefreshAttemptOptions = {
  /** When true, bypass the post-transient refresh cooldown (401 recovery must always try). */
  bypassCooldown?: boolean;
};

const REFRESH_CONFLICT_RETRY_DELAY_MS = 400;

/** A refresh that lands after a newer sign-in / sign-out must not put the old account's token back. */
const SUPERSEDED_REFRESH: RefreshSessionResult = { ok: false, status: 0, shouldClearSession: false };

async function readRefreshRetryable(res: Response): Promise<boolean> {
  const body = (await res.json().catch(() => null)) as { retryable?: unknown } | null;
  return body?.retryable === true;
}

async function runRefreshAuthWithRetries(
  options?: RefreshAttemptOptions,
  signal?: AbortSignal,
): Promise<RefreshSessionResult> {
  if (isClientSessionRevoked()) {
    clearAuthStorage();
    return { ok: false, shouldClearSession: true, status: 401 };
  }

  // Cooldown avoids hammering refresh after transient 503s while a token still works.
  // When memory has no JWT (HMR, new tab), always attempt restore via HttpOnly cookie.
  // 401 recovery passes bypassCooldown — a stale in-memory JWT must not block refresh.
  if (
    !options?.bypassCooldown &&
    Date.now() < refreshFailureCooldownUntil &&
    getToken()?.trim()
  ) {
    return { ok: false, shouldClearSession: false, status: 503 };
  }

  const epochAtStart = getSessionEpoch();
  for (let attempt = 0; attempt < 2; attempt++) {
    let res: Response;
    try {
      const refreshHeaders: Record<string, string> = {
        "Content-Type": "application/json",
        "X-CareTip-Client": "1",
      };
      res = await fetch(resolveBrowserAuthRefreshUrl(resolveApiBaseUrl()), {
        method: "POST",
        headers: refreshHeaders,
        body: EMPTY_JSON_BODY,
        credentials: "include",
        signal,
      });
    } catch (err) {
      refreshFailureCooldownUntil = Date.now() + REFRESH_FAILURE_COOLDOWN_MS;
      if (isAbortError(err) || signal?.aborted) {
        recordAuthSessionDiagnostic("AUTH_REFRESH_FAILURE_CLASS", { reason: "refresh_aborted_deadline" });
        return { ok: false, shouldClearSession: false, status: 504 };
      }
      logClientError("api.runRefreshAuthWithRetries.fetch", err, { attempt });
      recordAuthSessionDiagnostic("AUTH_REFRESH_FAILURE_CLASS", { reason: "refresh_network_ambiguous" });
      return { ok: false, shouldClearSession: false, status: 0 };
    }

    if (res.ok) {
      const raw = await res.json().catch(() => null);
      if (getSessionEpoch() !== epochAtStart) return SUPERSEDED_REFRESH;
      const parsed = parseAuthRefreshPayload(raw);
      if (parsed) {
        setToken(parsed.token);
        refreshFailureCooldownUntil = 0;
        noteCurrentHostSessionEstablished();
        return { ok: true, data: parsed };
      }
      // A 200 that is not our payload (captive portal, SPA fallback page) says nothing about the session.
      refreshFailureCooldownUntil = Date.now() + REFRESH_FAILURE_COOLDOWN_MS;
      return { ok: false, shouldClearSession: false, status: 502 };
    }

    if (getSessionEpoch() !== epochAtStart) return SUPERSEDED_REFRESH;

    if (res.status === 401) {
      const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
      if (body?.code === "REFRESH_COOKIE_MISSING" && shouldAttemptLegacySessionMigration()) {
        const migration = await migrateLegacySession(signal);
        if (getSessionEpoch() !== epochAtStart) return SUPERSEDED_REFRESH;
        return completeLegacySessionMigration(migration);
      }
      return {
        ok: false,
        shouldClearSession: true,
        status: res.status,
        accountDeactivated: body?.code === ACCOUNT_DEACTIVATED_CODE,
      };
    }
    // Only the API itself can refuse a session; a firewall or proxy page answers 403 with HTML.
    if (res.status === 403 && (res.headers.get("content-type") ?? "").includes("application/json")) {
      return { ok: false, shouldClearSession: true, status: res.status };
    }

    const confirmedNoCommit =
      res.status === 409 || (res.status === 503 && (await readRefreshRetryable(res)));
    if (confirmedNoCommit && attempt === 0) {
      try {
        await abortableDelay(
          res.status === 409 ? REFRESH_CONFLICT_RETRY_DELAY_MS : resolveApiBaseUrl() ? 2000 : 500,
          signal,
        );
      } catch {
        return { ok: false, shouldClearSession: false, status: 504 };
      }
      continue;
    }

    // 409, 429, 5xx, and anything the refresh endpoint never answers (404 during a deploy, 405, ...).
    refreshFailureCooldownUntil = Date.now() + REFRESH_FAILURE_COOLDOWN_MS;
    return { ok: false, shouldClearSession: false, status: res.status };
  }

  refreshFailureCooldownUntil = Date.now() + REFRESH_FAILURE_COOLDOWN_MS;
  return { ok: false, shouldClearSession: false, status: 0 };
}

function completeLegacySessionMigration(result: LegacySessionMigrationResult): RefreshSessionResult {
  if (result.kind === "migrated" || result.kind === "legacy_only") {
    const parsed = parseAuthRefreshPayload(result.data);
    if (parsed) {
      setToken(parsed.token);
      refreshFailureCooldownUntil = 0;
      recordAuthSessionDiagnostic("AUTH_REFRESH_FAILURE_CLASS", { reason: `api_host_${result.kind}` });
      return { ok: true, data: parsed };
    }
    return { ok: false, shouldClearSession: false, status: 502 };
  }
  if (result.kind === "transient") {
    refreshFailureCooldownUntil = Date.now() + REFRESH_FAILURE_COOLDOWN_MS;
    return { ok: false, shouldClearSession: false, status: result.status };
  }
  return { ok: false, shouldClearSession: true, status: 401 };
}

function mayClearClientAuthStorage(): boolean {
  const { authHydrated, sessionValidated } = getAuthSessionFlags();
  return authHydrated && sessionValidated;
}

async function ensureRefreshedSession(options?: RefreshAttemptOptions): Promise<RefreshSessionResult> {
  if (refreshSingleton) {
    devTrackDeduped("auth:refresh", "auth:refresh", { inflight: true });
    return refreshSingleton;
  }
  devTrackStart("auth:refresh", "auth:refresh");
  refreshSingleton = (async (): Promise<RefreshSessionResult> => {
    try {
      let out = await coordinateCrossTabRefresh((signal) => runRefreshAuthWithRetries(options, signal));
      if (
        !out.ok &&
        out.shouldClearSession &&
        out.status === 401 &&
        hasRecentPeerRefreshSuccess()
      ) {
        out = await coordinateCrossTabRefresh((signal) => runRefreshAuthWithRetries(options, signal));
      }
      if (!out.ok && out.shouldClearSession && mayClearClientAuthStorage()) {
        recordAuthSessionDiagnostic("AUTH_REFRESH_FAILURE_CLASS", {
          reason: "refresh_definitive_failure",
          status: out.status,
          bypassCooldown: Boolean(options?.bypassCooldown),
        });
        clearAuthStorageForDefinitiveFailure(out.status, "definitive_auth_failure", out.accountDeactivated);
      } else if (out.ok) {
        clearSessionConnectivityDegraded();
      }
      devTrackEnd("auth:refresh", "auth:refresh", "completed");
      return out;
    } catch (err) {
      devTrackEnd("auth:refresh", "auth:refresh", "error", err);
      if (err instanceof RefreshCoordinationTimeoutError) {
        return { ok: false, shouldClearSession: false, status: 504 };
      }
      throw err;
    } finally {
      refreshSingleton = null;
    }
  })();
  return refreshSingleton;
}

async function refreshAccessToken(
  options?: RefreshAttemptOptions,
): Promise<{ token: string | null; shouldClearAccessToken: boolean }> {
  const r = await ensureRefreshedSession(options);
  if (r.ok) return { token: r.data.token, shouldClearAccessToken: false };
  return { token: null, shouldClearAccessToken: r.shouldClearSession };
}

/** Absolute path (starts with /) or full URL; honors Vite proxy when base is empty. */
function apiPath(path: string): string {
  const base = resolveApiBaseUrl();
  if (path.startsWith("http://") || path.startsWith("https://")) return path;
  const p = path.startsWith("/") ? path : `/${path}`;
  return base ? `${base}${p}` : p;
}

/** Absolute API URL for full-page OAuth form posts (Facebook redirect). */
export function getApiAbsoluteUrl(path: string): string {
  return apiPath(path);
}

function getToken(): string | null {
  return getMemoryAccessToken();
}

export function hasClientAccessToken(): boolean {
  const t = getToken();
  return typeof t === "string" && t.trim().length > 0;
}

function setToken(token: string | null): void {
  setMemoryAccessToken(token);
}

/** Clears in-memory access token + user snapshot (keeps {@link SESSION_REVOKED_STORAGE_KEY} when set). */
export function clearClientAuthStorage(options?: { notifySync?: boolean }): void {
  cancelPendingSessionRefresh();
  refreshFailureCooldownUntil = 0;
  clearPageOriginAuthRefresh();
  clearEmployeeProfileClientCache();
  try {
    clearMemoryAccessToken();
    localStorage.removeItem("caretip_token");
    localStorage.removeItem("caretip_user");
    clearClientSessionHint();
    if (options?.notifySync !== false) {
      notifyAuthStorageSync();
    }
  } catch {
    // ignore
  }
}

/**
 * Session-expired toast is for unrecoverable auth invalidation — never intentional logout.
 * {@link markClientSessionRevoked} / {@link markLogoutPending} are set before trailing API work can finish.
 */
export function shouldMarkSessionExpiredNotice(): boolean {
  return !isClientSessionRevoked() && !isLogoutPending();
}

function clearAuthStorage(options?: { sessionEnded?: "expired" | "deactivated" }): void {
  if (options?.sessionEnded && shouldMarkSessionExpiredNotice()) {
    markSessionExpiredNotice(options.sessionEnded);
  }
  clearClientAuthStorage();
}

/** Only a browser that held a session can lose one: a visitor's 401 is not an expiry. */
function hasClientSessionEvidence(): boolean {
  return Boolean(getToken()?.trim()) || hasClientStoredSession() || hasClientSessionHint();
}

function clearAuthStorageForDefinitiveFailure(
  status: number,
  reason = "definitive_auth_failure",
  accountDeactivated = false,
): void {
  // Nothing to end: never signed in, or a concurrent 401 already ended it (and announced it once).
  if (!hasClientSessionEvidence()) return;
  recordAuthSessionDiagnostic("AUTH_SESSION_INVALIDATION_REASON", { reason, status });
  if (status === 401 || status === 403) {
    const ended = accountDeactivated ? "deactivated" : "expired";
    clearAuthStorage({ sessionEnded: ended });
    publishSessionEnded(ended);
    return;
  }
  clearAuthStorage();
}

/** Pathname for CareTip API URLs whether `url` is relative or absolute (e.g. `VITE_API_URL` + `/api/...`). */
function requestUrlPathname(url: string): string {
  try {
    const base =
      typeof window !== "undefined" && window.location?.origin ? window.location.origin : "http://localhost";
    return new URL(url, base).pathname;
  } catch {
    if (url.startsWith("/")) {
      const q = url.indexOf("?");
      const path = q === -1 ? url : url.slice(0, q);
      const h = path.indexOf("#");
      return h === -1 ? path : path.slice(0, h);
    }
    return "";
  }
}

/**
 * Anonymous credential exchanges. A 401 here means the presented credentials were rejected (wrong
 * password, expired MFA/OAuth hand-off), not that a session expired: never refresh-and-retry them.
 * Retrying re-submitted the same password (two failed attempts per click against lockout / rate
 * limits) and kept the sign-in waiting on a refresh round-trip before the error could show.
 */
export function isCredentialExchangeAuthPath(p: string): boolean {
  return (
    p === "/api/auth/signin" ||
    p === "/api/auth/register" ||
    p === "/api/auth/oauth" ||
    p.startsWith("/api/auth/login/mfa/") ||
    p === "/api/auth/facebook/complete" ||
    p === "/api/auth/resend-verification-email" ||
    p === "/api/auth/mobile-web-handoff/consume"
  );
}

function requestUsesCaretipProtectedApi(url: string): boolean {
  const p = requestUrlPathname(url);
  if (isPublicGuestTipApiPath(p)) return false;
  return p.startsWith("/api/") || p.startsWith("/uploads/");
}

/** Public guest tip APIs must not wait on auth bootstrap. */
function isPublicGuestTipApiPath(p: string): boolean {
  if (p.startsWith("/api/staff/")) return true;
  if (p.startsWith("/api/tipping-context")) return true;
  if (p.startsWith("/api/payments/create-tip-session")) return true;
  if (p.startsWith("/api/payments/tip-session")) return true;
  if (p.startsWith("/api/payments/tip-availability")) return true;
  if (p.startsWith("/api/qr/scan")) return true;
  if (/^\/api\/employees\/(?!me(?:\/|$))[^/]+$/.test(p)) return true;
  return false;
}

/**
 * Merge the latest access token from storage into `init` immediately before `fetch`.
 * Overwrites any stale `Authorization` header from a captured `RequestInit`.
 */
function attachLatestBearer(init?: RequestInit): RequestInit {
  try {
    // Diagnostic: never run in production builds (avoids any opt-in debug output from shipping).
    if (
      import.meta.env.DEV &&
      typeof localStorage !== "undefined" &&
      localStorage.getItem("caretip_auth_debug") === "1"
    ) {
      const t = getToken();
      console.log("Auth token:", t && t.trim() ? "present (memory)" : "absent");
    }
  } catch {
    // ignore
  }

  const next: RequestInit = { ...(init ?? {}) };
  const token = getToken()?.trim();
  const headers = new Headers();
  const h = next.headers;
  if (h instanceof Headers) {
    h.forEach((v, k) => {
      if (k.toLowerCase() !== "authorization") headers.set(k, v);
    });
  } else if (Array.isArray(h)) {
    for (const [k, v] of h) {
      if (String(k).toLowerCase() !== "authorization") headers.set(k, v);
    }
  } else if (h && typeof h === "object") {
    for (const [k, v] of Object.entries(h as Record<string, string>)) {
      if (k.toLowerCase() !== "authorization" && v != null) headers.set(k, String(v));
    }
  }
  if (token) headers.set("Authorization", `Bearer ${token}`);
  next.headers = headers;
  if (!next.credentials && typeof window !== "undefined") {
    next.credentials = "include";
  }
  return next;
}

/** Restore access JWT from HttpOnly refresh cookie when memory was cleared (HMR, new tab, etc.). */
async function ensureAccessTokenForProtectedRequest(url: string): Promise<void> {
  if (isAuthRefreshRequestUrl(url) || !requestUsesCaretipProtectedApi(url)) return;
  if (isCredentialExchangeAuthPath(requestUrlPathname(url))) {
    // Signing in needs no session, so it starts no refresh. One already in flight must settle first:
    // its response could otherwise replace the new session's cookie with the old account's.
    if (refreshSingleton) await refreshSingleton.catch(() => undefined);
    return;
  }
  if (getToken()?.trim()) return;
  if (isClientSessionRevoked()) return;
  if (!hasClientStoredSession() && !hasClientSessionHint()) return;
  await refreshAccessToken();
}

/** Valid empty JSON object for POST routes that have no fields (refresh, logout, etc.). */
const EMPTY_JSON_BODY = "{}";

function getHeaders(): HeadersInit {
  const headers: HeadersInit = { "Content-Type": "application/json" };
  const token = getToken();
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return headers;
}

function getGuestJsonHeaders(): HeadersInit {
  return { "Content-Type": "application/json", ...guestQrScanHeaders() };
}

/** Always produces valid JSON; never double-encodes an already-serialized JSON string. */
function toJsonRequestBody(data: unknown): string {
  if (typeof data === "string") {
    const trimmed = data.trim();
    if (trimmed.length > 0) {
      try {
        JSON.parse(trimmed);
        return trimmed;
      } catch {
        // not JSON text — stringify below
      }
    }
  }
  return JSON.stringify(data);
}

/** Bearer only — use with FormData (do not set Content-Type). */
function getAuthHeadersOnly(): HeadersInit {
  const headers: HeadersInit = {};
  const token = getToken();
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return headers;
}

const INVALID_API_RESPONSE_MESSAGE =
  "We received an unexpected response from the server. Please try again in a moment.";

async function handleRes<T>(res: Response, opts?: { silent?: boolean; method?: string }): Promise<T> {
  const ct = res.headers.get("content-type") ?? "";
  let data: unknown = {};
  /** A 2xx whose body is not usable JSON must not be handed to callers as data (they render
   *  misleading empty states, e.g. "No active subscription", or crash on missing fields). */
  let invalidSuccessBody = false;
  let emptyBody = false;
  if (ct.includes("application/json")) {
    const text = await res.text().catch(() => "");
    emptyBody = !text.trim();
    if (text.trim()) {
      try {
        data = JSON.parse(text);
      } catch {
        data = {};
        invalidSuccessBody = true;
      }
    }
  } else {
    const text = await res.text().catch(() => "");
    const trimmed = text.trim();
    emptyBody = !trimmed;
    data = trimmed ? { message: trimmed.slice(0, 300) } : {};
    // SPA fallback / proxy error pages answered with 200 instead of reaching the API.
    if (/^<(!doctype|html)/i.test(trimmed)) invalidSuccessBody = true;
  }
  // Reads always return a body in this API; an empty 200 to a GET is a broken response, not "no data".
  // Writes may legitimately answer with an empty body, so they keep returning {}.
  if (res.ok && emptyBody && res.status !== 204 && (opts?.method ?? "").toUpperCase() === "GET") {
    invalidSuccessBody = true;
  }
  if (res.ok && invalidSuccessBody) {
    logClientError("api.handleRes.invalidBody", new Error("Invalid API response body"), {
      status: res.status,
      url: res.url,
      contentType: ct,
    });
    throw new ApiRequestError(INVALID_API_RESPONSE_MESSAGE, res.status, "INVALID_API_RESPONSE");
  }
  if (!res.ok) {
    const refreshPath = typeof res.url === "string" && res.url.includes(AUTH_REFRESH_PATHNAME);
    const body = data as { message?: string; code?: string; canResend?: boolean };
    const isExpectedPendingVerification =
      res.status === 403 &&
      (body.code === PENDING_VERIFICATION_CODE ||
        body.message?.toLowerCase().includes("pending verification"));
    const isExpectedSubscriptionRequired =
      res.status === 403 &&
      (body.code === SUBSCRIPTION_REQUIRED_CODE ||
        body.code === PLAN_CAPABILITY_REQUIRED_CODE ||
        body.code === PLAN_LIMIT_EXCEEDED_CODE);
    const isExpectedAuthSession =
      res.status === 401 ||
      body.code === "SESSION_STALE" ||
      body.code === "TOKEN_EXPIRED" ||
      body.code === "TOKEN_INVALID";
    if (
      !opts?.silent &&
      !(refreshPath && res.status >= 500) &&
      !isExpectedPendingVerification &&
      !isExpectedSubscriptionRequired &&
      !isExpectedAuthSession
    ) {
      const apiErr = new Error(`HTTP ${res.status}`);
      logClientError("api.handleRes", apiErr, {
        status: res.status,
        url: res.url,
        body: data,
      });
      if (res.status >= 500) {
        captureClientException(apiErr, {
          scope: "api.handleRes",
          status: res.status,
          url: res.url,
        });
      }
    }
    const bodyMsg = body.message?.trim();
    const fromStatus = fallbackMessageForHttpStatus(res.status);
    const statusText = res.statusText?.trim();
    const base =
      bodyMsg ||
      fromStatus ||
      (statusText && statusText.length > 0 && statusText !== "Unknown" ? statusText : "") ||
      `Request failed (${res.status})`;
    if (body.code === EMAIL_NOT_VERIFIED_CODE) {
      throw new ApiRequestError(base, res.status, body.code, body.canResend === true);
    }
    if (body.code === GOOGLE_ACCOUNT_NOT_REGISTERED_CODE) {
      throw new ApiRequestError(base, res.status, body.code);
    }
    if (body.code === SUBSCRIPTION_REQUIRED_CODE) {
      throw new ApiRequestError(base, res.status, body.code);
    }
    if (body.code === PENDING_VERIFICATION_CODE) {
      throw new ApiRequestError(base, res.status, body.code);
    }
    throw new ApiRequestError(base, res.status, body.code, body.canResend === true);
  }
  return data as T;
}

function apiConfigHintForFailedFetch(url: string): string {
  if (!url.startsWith("/api")) return "";
  if (import.meta.env.DEV) {
    return " In local dev, relative /api URLs are proxied by Vite to the backend (see vite.config.ts). Start the API on port 3001 (e.g. from the backend folder: npm run dev). If .env sets VITE_API_URL, it must be a reachable http(s) URL or omit it to use the proxy.";
  }
  return " For this deployed build, set VITE_API_URL in your host (e.g. Netlify: Site configuration → Environment variables) to your backend origin, e.g. https://api.caretip.de. Then trigger a new deploy.";
}

const NETWORK_RETRY_DELAY_MS = 2500;
/**
 * A read with no response by now is treated as a network failure. Without this a stalled connection
 * never settles, and whatever waits on it stays in its loading state indefinitely.
 */
const API_READ_TIMEOUT_MS = 25_000;

function isCrossOriginApi(): boolean {
  return Boolean(resolveApiBaseUrl());
}

function abortableDelay(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (!signal) return;
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isNetworkFetchFailure(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  if (err instanceof Error) {
    return /failed to fetch|networkerror|load failed|network request failed|the network connection was lost/i.test(
      err.message,
    );
  }
  return false;
}

type CaretipRequestInit = RequestInit & {
  __caretipRetried?: boolean;
  __caretipDelayedRetried?: boolean;
  __caretipNetworkRetried?: boolean;
  caretipSilentErrors?: boolean;
};

/**
 * A network failure does not say whether the server acted, so a write that moves money or starts a
 * payment must never be replayed automatically. The user decides whether to try again.
 */
export function isUnsafeToReplay(pathname: string, method: string | undefined): boolean {
  const verb = (method ?? "GET").toUpperCase();
  if (verb === "GET" || verb === "HEAD") return false;
  return /\/(instant-payout|bank-payout-schedule|employee-tip-payout-mode|tip-distribution|billing|checkout|create-tip-session|create-billing-session)(\/|$)/.test(
    pathname,
  );
}

/** /api reads waiting for response headers, so a resume can restart the ones the pause cut off. */
const inFlightReads = new Set<{ startedAt: number; interrupt: () => void }>();
let readResumeHookInstalled = false;

/**
 * A read sent before the tab was backgrounded, frozen or put to sleep often rode a connection the OS
 * dropped meanwhile: it never answers and only gives up at {@link API_READ_TIMEOUT_MS}. The dashboard's
 * own refetch on return then joined that same dead read (identical reads are shared), so the page kept
 * its spinners for the whole timeout. On resume, such reads restart once on a fresh connection.
 */
function installReadResumeHook(): void {
  if (readResumeHookInstalled) return;
  readResumeHookInstalled = true;
  subscribeAppResume(({ pausedSince }) => {
    for (const read of [...inFlightReads]) {
      if (read.startedAt <= pausedSince) read.interrupt();
    }
  });
}

/**
 * Bounds how long an /api read waits for response headers. Writes are never timed out or restarted:
 * their outcome would be unknown. A read cut off by a pause is restarted once (reads are safe to repeat).
 */
async function fetchWithReadTimeout(url: string, init?: RequestInit): Promise<Response> {
  const verb = (init?.method ?? "GET").toUpperCase();
  if ((verb !== "GET" && verb !== "HEAD") || !requestUrlPathname(url).startsWith("/api/")) {
    return fetch(url, init);
  }
  installReadResumeHook();
  const callerSignal = init?.signal ?? undefined;
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    let timedOut = false;
    let interruptedByPause = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, API_READ_TIMEOUT_MS);
    const forwardAbort = () => controller.abort();
    if (callerSignal?.aborted) controller.abort();
    else callerSignal?.addEventListener("abort", forwardAbort, { once: true });
    const entry = {
      startedAt: Date.now(),
      interrupt: () => {
        if (attempt > 0) return;
        interruptedByPause = true;
        controller.abort();
      },
    };
    inFlightReads.add(entry);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } catch (err) {
      if (interruptedByPause && !timedOut && !callerSignal?.aborted) {
        authDebug("api_read_restarted_after_pause", { path: requestUrlPathname(url) });
        continue;
      }
      // A TypeError takes the same path as a dropped connection, including the single retry below.
      if (timedOut) throw new TypeError("Failed to fetch: request timed out");
      throw err;
    } finally {
      inFlightReads.delete(entry);
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", forwardAbort);
    }
  }
}

/** One delayed retry for cross-origin /api calls when the host is cold-starting (e.g. Render free tier). */
async function fetchWithNetworkRetry(url: string, init?: RequestInit): Promise<Response> {
  const flags = init as CaretipRequestInit | undefined;
  try {
    return await fetchWithReadTimeout(url, init);
  } catch (err) {
    if (isAbortError(err)) throw err;
    if (flags?.__caretipNetworkRetried || !isCrossOriginApi() || !isNetworkFetchFailure(err)) {
      throw err;
    }
    const pathname = requestUrlPathname(url);
    if (!pathname.startsWith("/api/")) throw err;
    // Replaying a refresh POST with an unknown outcome would present an already-rotated cookie.
    if (pathname === AUTH_REFRESH_PATHNAME) throw err;
    if (isUnsafeToReplay(pathname, init?.method)) throw err;

    await abortableDelay(NETWORK_RETRY_DELAY_MS, init?.signal ?? undefined);
    const retried: CaretipRequestInit = { ...(init ?? {}), __caretipNetworkRetried: true };
    try {
      return await fetchWithReadTimeout(url, retried);
    } catch (retryErr) {
      if (isNetworkFetchFailure(retryErr)) {
        throw new Error(API_WAKEUP_NETWORK_MESSAGE);
      }
      throw retryErr;
    }
  }
}

export { wakeRemoteApi } from "./wakeRemoteApi";

type SharedRead = { promise: Promise<unknown>; controller: AbortController; waiters: number };

/** Identical reads in flight right now. Entries live only until the response lands; nothing is cached here. */
const sharedReads = new Map<string, SharedRead>();

function sharedReadKey(url: string, init?: RequestInit): string {
  const silent = (init as CaretipRequestInit | undefined)?.caretipSilentErrors === true;
  // The token keeps one account from ever joining a read started by another.
  return `${getToken() ?? ""}|${silent ? "silent" : "loud"}|${url}`;
}

/** Waits for a shared read on behalf of one caller. The request is cancelled only once nobody is waiting. */
function waitForSharedRead<T>(entry: SharedRead, signal: AbortSignal | null | undefined, joined: boolean): Promise<T> {
  // Callers may keep and patch what they receive, so a joiner gets its own copy.
  const settled = entry.promise.then((value) => (joined ? structuredClone(value) : value) as T);
  if (!signal) return settled;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      entry.waiters -= 1;
      if (entry.waiters === 0) entry.controller.abort();
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    settled.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Sends one request for identical concurrent reads: several widgets on a page often ask for the same
 * resource as they mount. A write clears the table, so a read started afterwards never joins one
 * that began before the change.
 */
async function apiRequest<T>(url: string, init?: RequestInit): Promise<T> {
  if ((init?.method ?? "GET").toUpperCase() !== "GET") {
    sharedReads.clear();
    return apiRequestOnce<T>(url, init);
  }
  if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");

  const key = sharedReadKey(url, init);
  const existing = sharedReads.get(key);
  if (existing) {
    existing.waiters += 1;
    return waitForSharedRead<T>(existing, init?.signal, true);
  }

  const controller = new AbortController();
  const promise = apiRequestOnce<unknown>(url, { ...init, signal: controller.signal });
  const entry: SharedRead = { promise, controller, waiters: 1 };
  sharedReads.set(key, entry);
  const release = () => {
    if (sharedReads.get(key) === entry) sharedReads.delete(key);
  };
  promise.then(release, release);
  return waitForSharedRead<T>(entry, init?.signal, false);
}

/** Wraps fetch + handleRes and translates network/API errors to user-friendly messages */
async function apiRequestOnce<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  const initFlags = init as CaretipRequestInit | undefined;
  const devDebug = resolveDashboardApiDebugTarget(url);

  if (
    requestUsesCaretipProtectedApi(url) &&
    !isAuthRefreshRequestUrl(url) &&
    isSessionBootstrapInProgress()
  ) {
    await whenSessionBootstrapSettled();
  }

  if (!isPublicGuestTipApiPath(requestUrlPathname(url))) {
    await ensureAccessTokenForProtectedRequest(url);
  }

  try {
    if (devDebug) devTrackStart(devDebug.group, devDebug.key, devDebug.meta);
    const guestTip = isPublicGuestTipApiPath(requestUrlPathname(url));
    res = await fetchWithNetworkRetry(url, guestTip ? init : attachLatestBearer(init));
  } catch (err) {
    if (isAbortError(err)) {
      if (devDebug) devTrackEnd(devDebug.group, devDebug.key, "aborted", err);
      throw err;
    }
    if (isApiConnectivityError(err)) {
      authDebug("api_request_network", { path: requestUrlPathname(url) });
    } else if (!initFlags?.caretipSilentErrors) {
      logClientError("api.apiRequest", err, { url });
    }
    if (devDebug) devTrackEnd(devDebug.group, devDebug.key, "error", err);
    const connectivity = isApiConnectivityError(err);
    if (import.meta.env.DEV && connectivity) {
      // Setup hint for developers only: kept out of the message users see.
      const devHint = apiConfigHintForFailedFetch(url).trim();
      if (devHint) console.warn(`[CareTip] ${requestUrlPathname(url)}: ${devHint}`);
    }
    // The message is display copy (any language); the flag keeps it classifiable as a connectivity failure.
    throw Object.assign(new Error(toUserFriendlyMessage(err)), { [CONNECTIVITY_ERROR_FLAG]: connectivity });
  }

  if (res.status === 401) {
    const isCaretipApi = requestUsesCaretipProtectedApi(url);
    const isAuthRefresh = isAuthRefreshRequestUrl(url);
    const tokenAtStart = getToken();
    const tokenIsSet = typeof tokenAtStart === "string" && tokenAtStart.trim().length > 0;
    /** HttpOnly refresh cookie can restore a session even when the access token is missing from storage. */
    const canAttemptRefresh =
      isCaretipApi && !isAuthRefresh && !isCredentialExchangeAuthPath(requestUrlPathname(url));
    const alreadyRetried = initFlags?.__caretipRetried === true;
    let refreshDeemedInvalid = false;
    let refreshTemporarilyUnavailable = false;

    authDebug("apiRequest 401", {
      url,
      pathname: requestUrlPathname(url),
      isCaretipApi,
      hasToken: tokenIsSet,
      isAuthRefresh,
    });

    if (isAuthRefresh && isCaretipApi) {
      refreshDeemedInvalid = true;
      if (mayClearClientAuthStorage()) {
        clearAuthStorageForDefinitiveFailure(401, "auth_refresh_endpoint_401");
      }
    } else if (canAttemptRefresh && !alreadyRetried) {
      let { token: nextToken, shouldClearAccessToken } = await refreshAccessToken({ bypassCooldown: true });
      if (!nextToken && !shouldClearAccessToken && hasRecentPeerRefreshSuccess()) {
        ({ token: nextToken, shouldClearAccessToken } = await refreshAccessToken({ bypassCooldown: true }));
      }
      if (shouldClearAccessToken) refreshDeemedInvalid = true;
      else if (!nextToken) refreshTemporarilyUnavailable = true;
      if (nextToken) {
        const retriedInit: CaretipRequestInit = { ...(init ?? {}), __caretipRetried: true };
        res = await fetchWithNetworkRetry(url, attachLatestBearer(retriedInit));
      } else if (shouldClearAccessToken && mayClearClientAuthStorage()) {
        clearAuthStorageForDefinitiveFailure(401, "api_401_refresh_invalid");
      }
    }

    // If we're still unauthorized, do a single short-delay retry before clearing auth.
    // This avoids \"logout on first login\" caused by timing/race conditions around initial auth state.
    if (!isAuthRefresh && canAttemptRefresh && res.status === 401) {
      const alreadyDelayedRetry = initFlags?.__caretipDelayedRetried === true;
      if (!alreadyDelayedRetry) {
        await abortableDelay(250, init?.signal ?? undefined);
        const delayedInit: CaretipRequestInit = { ...(init ?? {}), __caretipDelayedRetried: true };
        res = await fetchWithNetworkRetry(url, attachLatestBearer(delayedInit));
      }
    }

    // Only clear when refresh proved the session is invalid — not for resource-level 401s or
    // transient refresh failures (aligns with fetchAuthedObjectUrl).
    if (
      res.status === 401 &&
      isCaretipApi &&
      !isCredentialExchangeAuthPath(requestUrlPathname(url)) &&
      mayClearClientAuthStorage()
    ) {
      const hasTokenAfterRecovery = Boolean(getToken()?.trim());
      if (refreshDeemedInvalid || (!hasTokenAfterRecovery && !refreshTemporarilyUnavailable)) {
        recordAuthSessionDiagnostic("AUTH_API_401_OUTCOME", {
          outcome: "session_cleared",
          pathname: requestUrlPathname(url),
          refreshDeemedInvalid,
          hasTokenAfterRecovery,
        });
        clearAuthStorageForDefinitiveFailure(401, "api_401_persistent_after_recovery");
      } else {
        recordAuthSessionDiagnostic("AUTH_API_401_OUTCOME", {
          outcome: "resource_denied_session_preserved",
          pathname: requestUrlPathname(url),
        });
      }
    }
  }

  try {
    const out = await handleRes<T>(res, {
      silent: initFlags?.caretipSilentErrors === true,
      method: (init?.method ?? "GET").toUpperCase(),
    });
    if (devDebug) devTrackEnd(devDebug.group, devDebug.key, "completed");
    return out;
  } catch (err) {
    if (devDebug) devTrackEnd(devDebug.group, devDebug.key, "error", err);
    throw err;
  }
}

/** Fetch a protected file (PDF/image) with Bearer auth and return an object URL. */
export async function fetchAuthedObjectUrl(inputUrl: string): Promise<string> {
  const trimmed = inputUrl.trim();
  if (trimmed.startsWith("kyc-object:") || trimmed.startsWith("kyc-disk:")) {
    const data = await apiRequest<{ url: string; mode?: string }>(
      apiPath(`/api/media/secure-access?ref=${encodeURIComponent(trimmed)}`),
    );
    if (data.mode === "signed") {
      return data.url;
    }
    return fetchAuthedObjectUrl(data.url);
  }

  // Only CareTip's own file URLs may carry the user's bearer token and cookies. Public storage
  // objects (e.g. business logos on Supabase) open directly with no credentials; anything else is
  // refused without making a request.
  const decision = classifyFileUrl(apiPath(inputUrl), {
    pageOrigin: typeof window !== "undefined" ? window.location.origin : "http://localhost",
    apiBase: resolveApiBaseUrl(),
    legacyApiBase: resolveLegacyApiBaseUrl(),
  });
  if (decision.kind === "public") return decision.url;
  if (decision.kind === "refused") throw new Error("This file link can't be opened.");
  const url = decision.url;
  if (requestUsesCaretipProtectedApi(url) && isSessionBootstrapInProgress()) {
    await whenSessionBootstrapSettled();
  }
  const baseGet: RequestInit = { method: "GET", credentials: "include" };
  let res = await fetch(url, attachLatestBearer(baseGet));
  let refreshDeemedInvalid = false;
  let refreshTemporarilyUnavailable = false;

  if (res.status === 401 && requestUsesCaretipProtectedApi(url)) {
    let { token: nextToken, shouldClearAccessToken } = await refreshAccessToken({ bypassCooldown: true });
    if (!nextToken && !shouldClearAccessToken && hasRecentPeerRefreshSuccess()) {
      ({ token: nextToken, shouldClearAccessToken } = await refreshAccessToken({ bypassCooldown: true }));
    }
    if (shouldClearAccessToken) refreshDeemedInvalid = true;
    else if (!nextToken) refreshTemporarilyUnavailable = true;
    if (nextToken) {
      res = await fetch(url, attachLatestBearer(baseGet));
    } else if (shouldClearAccessToken && mayClearClientAuthStorage()) {
      clearAuthStorageForDefinitiveFailure(401, "authed_object_url_refresh_invalid");
    }
  }

  if (res.status === 401 && requestUsesCaretipProtectedApi(url) && mayClearClientAuthStorage()) {
    const t = getToken()?.trim();
    if (refreshDeemedInvalid || (!t && !refreshTemporarilyUnavailable)) {
      clearAuthStorageForDefinitiveFailure(401, "authed_object_url_persistent_401");
    }
  }

  if (!res.ok) {
    // Reuse error formatting for consistent messages.
    await handleRes(res);
    throw new Error("Failed to fetch file");
  }

  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

// Auth
export type OnboardingVerificationStatus =
  | "draft"
  | "submitted"
  | "approved"
  | "rejected";

export type KycVerificationStatus =
  | "not_started"
  | "awaiting_upload"
  | "pending_review"
  | "verified"
  | "rejected";

export interface RegisterPendingResponse {
  requiresEmailVerification: true;
  user: AuthResponse["user"];
}

export interface AuthResponse {
  token: string;
  user: {
    id: string;
    email: string;
    role: string;
    name: string;
    emailVerified?: boolean;
    hasCompletedOnboarding?: boolean;
    onboardingStep?: number;
    businessId?: string;
    employeeId?: string;
    avatar?: string | null;
    impersonation?: boolean;
    impersonatedBy?: string;
    /** Legacy KYC mirror column; prefer `kycVerificationStatus`. */
    businessVerificationStatus?: "pending" | "verified" | "rejected";
    onboardingVerificationStatus?: OnboardingVerificationStatus;
    kycVerificationStatus?: KycVerificationStatus;
    /** `en` | `de` — UI + transactional email language. */
    preferredLocale?: string | null;
    isPlatformAdmin?: boolean;
    /** Platform admins only: the initial (operator-issued) password must be replaced first. */
    passwordChangeRequired?: boolean;
  };
}

export interface MfaLoginChallenge {
  mfaRequired: true;
  mfaSetupRequired: boolean;
  pendingMfaToken: string;
}

export type LoginApiResult = AuthResponse | MfaLoginChallenge;

export function isMfaLoginChallenge(data: unknown): data is MfaLoginChallenge {
  if (!data || typeof data !== "object") return false;
  const d = data as Record<string, unknown>;
  return d.mfaRequired === true && typeof d.pendingMfaToken === "string";
}

export async function registerAPI(payload: {
  email: string;
  password: string;
  name?: string;
  role: "business" | "employee";
  inviteCode?: string;
  /** Sent as `locale` for email + `users.preferred_locale` on sign-up. */
  locale?: "en" | "de";
  /** Required for business (merchant) registration. */
  merchantLegalAccepted?: boolean;
}): Promise<RegisterPendingResponse> {
  return withAuthCredentialExchangeDeadline((signal) =>
    apiRequest<RegisterPendingResponse>(apiPath("/api/auth/register"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: toJsonRequestBody(payload),
      credentials: "include",
      signal,
    }),
  );
}

/** Backend Prisma enum; API sign-in rejects frontend labels (business / employee / platform_admin). */
function toBackendIntendedRole(
  intendedRole: "business" | "employee" | "platform_admin",
): "MANAGER" | "EMPLOYEE" | "SUPER_ADMIN" {
  switch (intendedRole) {
    case "business":
      return "MANAGER";
    case "employee":
      return "EMPLOYEE";
    case "platform_admin":
      return "SUPER_ADMIN";
    default:
      return "EMPLOYEE";
  }
}

export async function loginAPI(
  email: string,
  password: string,
  locale?: "en" | "de"
): Promise<LoginApiResult> {
  clearPageOriginAuthRefresh();
  const timeZone = getBrowserTimeZone();
  return withAuthCredentialExchangeDeadline((signal) =>
    apiRequest<LoginApiResult>(apiPath("/api/auth/signin"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: toJsonRequestBody({
        email,
        password,
        ...(locale ? { locale } : {}),
        ...(timeZone ? { timeZone } : {}),
      }),
      credentials: "include",
      signal,
    }),
  );
}

export async function loginMfaSetupAPI(pendingMfaToken: string): Promise<{ otpauthUrl: string; qrDataUrl: string }> {
  return withAuthCredentialExchangeDeadline((signal) =>
    apiRequest(apiPath("/api/auth/login/mfa/setup"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: toJsonRequestBody({ pendingMfaToken }),
      credentials: "include",
      signal,
    }),
  );
}

export async function loginMfaEnableAPI(
  pendingMfaToken: string,
  code: string,
): Promise<AuthResponse> {
  clearPageOriginAuthRefresh();
  return withAuthCredentialExchangeDeadline((signal) =>
    apiRequest<AuthResponse>(apiPath("/api/auth/login/mfa/enable"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: toJsonRequestBody({ pendingMfaToken, code }),
      credentials: "include",
      signal,
    }),
  );
}

export async function loginMfaVerifyAPI(
  pendingMfaToken: string,
  code: string,
): Promise<AuthResponse> {
  clearPageOriginAuthRefresh();
  return withAuthCredentialExchangeDeadline((signal) =>
    apiRequest<AuthResponse>(apiPath("/api/auth/login/mfa/verify"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: toJsonRequestBody({ pendingMfaToken, code }),
      credentials: "include",
      signal,
    }),
  );
}

export async function logoutAPI(): Promise<void> {
  await logoutAPIWithTimeout();
}

export type LogoutAPIResult = {
  /** The API confirmed the logout (and the previous API host too, while a migration is pending). */
  ok: boolean;
  timedOut: boolean;
  durationMs: number;
  apiStartMs: number;
  /** Previous API host logout outcome; undefined when it was not needed. */
  legacyConfirmed?: boolean;
};

const LOGOUT_API_TIMEOUT_MS = 8_000;

/**
 * POST /api/auth/logout with HttpOnly cookie + optional Bearer token.
 * Non-blocking for UX — call after local cleanup; times out after 8s and logs failure.
 * Server-side refresh invalidation / audit still attempted when the request completes in time.
 */
export async function logoutAPIWithTimeout(options?: {
  capturedToken?: string | null;
  timeoutMs?: number;
  /** Monotonic time at logout click — used for dev timeline logs only. */
  clickStartedAt?: number;
}): Promise<LogoutAPIResult> {
  const timeoutMs = options?.timeoutMs ?? LOGOUT_API_TIMEOUT_MS;
  const apiStartMs = performance.now();
  cancelPendingSessionRefresh();

  const token = options?.capturedToken?.trim() || getToken()?.trim();

  let timedOut = false;
  let serverConfirmed = false;
  let legacyConfirmed: boolean | undefined;
  authDebug("logout_api_start", {
    timeoutMs,
    hasBearer: Boolean(token),
    msSinceClick:
      options?.clickStartedAt != null ? Math.round(apiStartMs - options.clickStartedAt) : undefined,
  });

  try {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const logoutHeaders: Record<string, string> = {
        "Content-Type": "application/json",
        "X-CareTip-Client": "1",
      };
      if (token) {
        logoutHeaders.Authorization = `Bearer ${token.trim()}`;
      }

      const legacyBase = resolveLegacyApiBaseUrl();
      // Session may still live on the previous API host's cookie (host-only, so only that host
      // can revoke and clear it).
      const legacyLogout =
        legacyBase && !isLegacySessionMigrationDone()
          ? fetch(`${legacyBase}/api/auth/logout`, {
              method: "POST",
              headers: logoutHeaders,
              body: EMPTY_JSON_BODY,
              credentials: "include",
              signal: controller.signal,
            }).then(
              (r) => r.ok,
              () => false,
            )
          : null;
      const response = await fetch(apiPath("/api/auth/logout"), {
        method: "POST",
        headers: logoutHeaders,
        body: EMPTY_JSON_BODY,
        credentials: "include",
        signal: controller.signal,
      });
      serverConfirmed = response.ok;
      if (!response.ok) {
        logClientError("api.logoutAPI.status", new Error(`logout HTTP ${response.status}`));
      }
      if (legacyLogout) {
        legacyConfirmed = await legacyLogout;
        if (!legacyConfirmed) {
          logClientError("api.logoutAPI.legacy", new Error("previous API host logout not confirmed"));
        }
      }
    } finally {
      window.clearTimeout(timeoutId);
    }
  } catch (err) {
    if (timedOut) {
      logClientError(
        "api.logoutAPI.timeout",
        new Error(`logout API exceeded ${timeoutMs}ms — continuing with local session cleared`),
      );
    } else {
      logClientError("api.logoutAPI", err);
    }
  } finally {
    clearClientAuthStorage();
  }

  const durationMs = performance.now() - apiStartMs;
  // Only a confirmed server response counts; network errors and 5xx are not reported as revoked.
  const ok = !timedOut && serverConfirmed && legacyConfirmed !== false;
  authDebug("logout_api_complete", {
    ok,
    legacyConfirmed,
    timedOut,
    durationMs: Math.round(durationMs),
    msSinceClick:
      options?.clickStartedAt != null
        ? Math.round(performance.now() - options.clickStartedAt)
        : undefined,
  });

  return { ok, timedOut, durationMs, apiStartMs, legacyConfirmed };
}

export async function resendVerificationEmailAPI(
  email: string,
  password: string,
  locale?: "en" | "de"
): Promise<{ ok: boolean; message: string }> {
  return apiRequest<{ ok: boolean; message: string }>(apiPath("/api/auth/resend-verification-email"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, ...(locale ? { locale } : {}) }),
    credentials: "include",
  });
}

/** While logged in with an unverified account (e.g. check-email page after signup). Uses Bearer token. */
export async function resendVerificationEmailSessionAPI(
  locale?: "en" | "de"
): Promise<{ ok: boolean; message: string }> {
  return apiRequest<{ ok: boolean; message: string }>(apiPath("/api/auth/resend-verification-email/session"), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify(locale ? { locale } : {}),
    credentials: "include",
  });
}

export {
  ApiRequestError,
  EMAIL_NOT_VERIFIED_CODE,
  GOOGLE_ACCOUNT_NOT_REGISTERED_CODE,
  OAUTH_ACCOUNT_NOT_REGISTERED_CODE,
  OAUTH_LINKING_REQUIRED_CODE,
  OAUTH_SIGN_IN_FAILED_CODE,
  OAUTH_EMAIL_REQUIRED_CODE,
  OAUTH_TOKEN_VERIFICATION_FAILED_CODE,
  OAUTH_DEMO_ACCOUNT_LINK_FORBIDDEN_CODE,
  isApiRequestError,
} from "./apiError";

export async function requestPasswordReset(
  email: string,
  locale?: "en" | "de"
): Promise<{ ok: boolean; message: string }> {
  return apiRequest<{ ok: boolean; message: string }>(apiPath("/api/auth/forgot-password"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, ...(locale ? { locale } : {}) }),
    credentials: "include",
  });
}

export async function resetPasswordWithToken(
  token: string,
  password: string
): Promise<{ ok: boolean; message: string }> {
  return apiRequest<{ ok: boolean; message: string }>(apiPath("/api/auth/reset-password"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, password }),
    credentials: "include",
  });
}

const postPublicToken = (path: string, body: unknown) =>
  apiRequest<{ ok: boolean }>(apiPath(path), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    credentials: "include",
  });

export const requestAccountRecovery = (body: { loginEmail: string; replacementEmail: string; statement: string }) =>
  postPublicToken("/api/auth/account-recovery/request", body);
export const confirmAccountRecovery = (token: string) => postPublicToken("/api/auth/account-recovery/confirm", { token });
export const cancelAccountRecovery = (token: string) => postPublicToken("/api/auth/account-recovery/cancel", { token });

export type AccountRecoveryRequestRow = {
  id: string;
  status: string;
  loginEmailAtRequest: string;
  replacementEmail: string;
  statement: string;
  eligibleAt: string | null;
};

const postRecoveryReview = (id: string, action: string, body: unknown) =>
  apiRequest<{ ok: boolean }>(apiPath(`/api/platform/account-recovery/${encodeURIComponent(id)}/${action}`), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify(body),
    credentials: "include",
  });

export const fetchAccountRecoveryRequests = () =>
  apiRequest<{ requests: AccountRecoveryRequestRow[] }>(apiPath("/api/platform/account-recovery"), {
    headers: getHeaders(),
    credentials: "include",
  });
export const verifyAccountRecoveryIdentity = (id: string, body: { code: string; method: string; evidenceRef: string }) =>
  postRecoveryReview(id, "verify-identity", body);
export const approveAccountRecoveryRequest = (id: string, body: { code: string; reason: string }) =>
  postRecoveryReview(id, "approve", body);
export const rejectAccountRecoveryRequest = (id: string, body: { reason: string }) =>
  postRecoveryReview(id, "reject", body);

export async function approveEmailChange(token: string): Promise<{ ok: boolean }> {
  return apiRequest<{ ok: boolean }>(apiPath("/api/auth/email-change/approve"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
    credentials: "include",
  });
}

export async function confirmEmailChange(token: string): Promise<{ ok: boolean }> {
  return apiRequest<{ ok: boolean }>(apiPath("/api/auth/email-change/confirm"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
    credentials: "include",
  });
}

export async function activateEmployeeWithToken(
  token: string,
  password: string
): Promise<AuthResponse> {
  return apiRequest<AuthResponse>(apiPath("/api/auth/activate-employee"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, password }),
    credentials: "include",
  });
}

export async function getActivateEmployeeBranding(
  token: string
): Promise<{ businessName: string; businessLogo: string | null }> {
  const t = String(token ?? "").trim();
  if (!t) throw new Error("Activation token is required");
  return apiRequest<{ businessName: string; businessLogo: string | null }>(
    apiPath(`/api/auth/activate-employee-branding?token=${encodeURIComponent(t)}`),
    { method: "GET" }
  );
}

/** Deduplicate in-flight verification for the same token (React StrictMode / effect retries / double navigation). */
const verifyEmailInFlight = new Map<string, Promise<{ ok: true; message: string }>>();

export async function verifyEmailWithToken(token: string): Promise<{ ok: true; message: string }> {
  const key = String(token ?? "").trim();
  if (!key) {
    return Promise.reject(new Error("Verification link is invalid or has expired."));
  }
  let p = verifyEmailInFlight.get(key);
  if (!p) {
    const sp = new URLSearchParams({ token: key });
    p = apiRequest<{ ok: true; message: string }>(apiPath(`/api/auth/verify-email?${sp.toString()}`), {
      method: "GET",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
    }).finally(() => {
      verifyEmailInFlight.delete(key);
    });
    verifyEmailInFlight.set(key, p);
  }
  return p;
}

export type { OAuthProviderId };

export async function oauthAPI(payload: {
  provider: OAuthProviderId;
  idToken: string;
  isLogin: boolean;
  /** Sign-up only; omitted on login (role from database). */
  intendedRole?: "business" | "employee";
  name?: string;
  businessName?: string;
  businessType?: string;
  location?: string;
  inviteCode?: string;
  locale?: "en" | "de";
  merchantLegalAccepted?: boolean;
}): Promise<LoginApiResult> {
  clearPageOriginAuthRefresh();
  const timeZone = getBrowserTimeZone();
  const isFacebook = payload.provider === "facebook";
  const facebookDiagnosticId = isFacebook ? getFacebookOAuthDiagnosticId() : null;
  if (isFacebook) {
    logFacebookOAuthDiagnostic("api_oauth_request", {
      correlationId: facebookDiagnosticId ?? undefined,
      provider: "facebook",
      isLogin: payload.isLogin,
      hasIdToken: Boolean(payload.idToken?.trim()),
    });
  }
  try {
    const raw = await withAuthCredentialExchangeDeadline((signal) =>
      apiRequest<unknown>(apiPath("/api/auth/oauth"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(facebookDiagnosticId
        ? { [facebookOAuthDiagnosticHeaderName()]: facebookDiagnosticId }
        : {}),
    },
    signal,
    body: toJsonRequestBody({
      provider: payload.provider,
      idToken: payload.idToken,
      isLogin: payload.isLogin,
      ...(payload.intendedRole
        ? { intendedRole: toBackendIntendedRole(payload.intendedRole) }
        : {}),
      ...(payload.name ? { name: payload.name } : {}),
      ...(payload.businessName ? { businessName: payload.businessName } : {}),
      ...(payload.businessType ? { businessType: payload.businessType } : {}),
      ...(payload.location ? { location: payload.location } : {}),
      ...(payload.inviteCode ? { inviteCode: payload.inviteCode } : {}),
      ...(payload.locale ? { locale: payload.locale } : {}),
      ...(payload.merchantLegalAccepted === true ? { merchantLegalAccepted: true } : {}),
      ...(timeZone ? { timeZone } : {}),
    }),
      credentials: "include",
    }),
    );
    if (isMfaLoginChallenge(raw)) {
      if (isFacebook) {
        logFacebookOAuthDiagnostic("api_oauth_mfa_challenge", {
          correlationId: facebookDiagnosticId ?? undefined,
        });
      }
      return raw;
    }
    const parsed = parseAuthResponsePayload(raw);
    if (!parsed) {
      logClientError("api.oauthAPI", new Error("Incomplete OAuth auth response"), {
        body: raw,
        bodyKeys: raw && typeof raw === "object" ? Object.keys(raw as object) : [],
      });
      throw new Error(
        "Social sign-in returned an incomplete response. Please try again. If this continues, refresh the page or use email sign-in.",
      );
    }
    if (isFacebook) {
      logFacebookOAuthDiagnostic("api_oauth_success", {
        correlationId: facebookDiagnosticId ?? undefined,
      });
    }
    return parsed;
  } catch (err) {
    if (isFacebook) {
      const apiCode =
        err instanceof ApiRequestError && typeof err.code === "string" ? err.code : undefined;
      logFacebookOAuthDiagnostic("api_oauth_error", {
        correlationId: facebookDiagnosticId ?? undefined,
        errorClass: err instanceof Error ? err.name : "Error",
        ...(apiCode ? { errorCode: apiCode } : {}),
        ...(apiCode === OAUTH_EMAIL_REQUIRED_CODE ? { case: "D" as const } : {}),
        ...(apiCode === OAUTH_SIGN_IN_FAILED_CODE ? { case: "F" as const } : {}),
      });
    }
    throw err;
  } finally {
    if (isFacebook) {
      clearFacebookOAuthDiagnostic();
    }
  }
}

export type LinkedOAuthAccount = {
  provider: OAuthProviderId;
  emailAtLink: string | null;
  linkedAt: string;
};

/** Which factors the server asks for again before a sign-in method changes. */
export type OAuthLinkReauthRequirements = { password: boolean; totp: boolean; recentLogin: boolean };

/** Re-entered factors for link/unlink (never stored). */
export type OAuthLinkReauth = { currentPassword?: string; code?: string };

export type LinkedOAuthAccountsResponse = {
  providers: LinkedOAuthAccount[];
  hasPassword: boolean;
  reauth?: OAuthLinkReauthRequirements;
};

export async function listLinkedOAuthAccountsAPI(): Promise<LinkedOAuthAccountsResponse> {
  return apiRequest<LinkedOAuthAccountsResponse>(apiPath("/api/auth/oauth/accounts"), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function linkOAuthAccountAPI(
  provider: OAuthProviderId,
  idToken: string,
  reauth: OAuthLinkReauth = {},
): Promise<{ provider: OAuthProviderId; linked: true }> {
  return apiRequest<{ provider: OAuthProviderId; linked: true }>(apiPath("/api/auth/oauth/link"), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify({ provider, idToken, ...reauth }),
    credentials: "include",
  });
}

export async function unlinkOAuthAccountAPI(
  provider: OAuthProviderId,
  reauth: OAuthLinkReauth = {},
): Promise<{ provider: OAuthProviderId; unlinked: true }> {
  return apiRequest<{ provider: OAuthProviderId; unlinked: true }>(apiPath("/api/auth/oauth/unlink"), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify({ provider, ...reauth }),
    credentials: "include",
  });
}

export async function refreshSessionAPI(): Promise<AuthResponse> {
  const r = await ensureRefreshedSession();
  if (r.ok) return r.data;
  if (r.status === 503) {
    throw new Error(SERVICE_UNAVAILABLE_CLIENT_MESSAGE);
  }
  if (r.status === 500) {
    const m = fallbackMessageForHttpStatus(500);
    logClientError("api.refreshSessionAPI", new Error(`HTTP ${r.status}`), { status: r.status });
    throw new Error(m ?? SERVER_ERROR_MESSAGE);
  }
  if (r.status === 401 || r.status === 403) {
    if (!r.shouldClearSession) throw new Error(SERVICE_UNAVAILABLE_CLIENT_MESSAGE);
    throw new ApiRequestError(
      fallbackMessageForHttpStatus(401) ?? "Your session has expired. Please sign in again.",
      r.status,
      r.accountDeactivated ? ACCOUNT_DEACTIVATED_CODE : SESSION_REFRESH_REJECTED_CODE,
    );
  }
  if (r.status === 0) {
    throw new Error(fallbackMessageForHttpStatus(503) ?? SERVICE_UNAVAILABLE_CLIENT_MESSAGE);
  }
  if (!r.shouldClearSession) {
    // Conflict, deadline abort, 429, 5xx: the session may be fine — never phrase it as expiry.
    throw new Error(SERVICE_UNAVAILABLE_CLIENT_MESSAGE);
  }
  const fallback = fallbackMessageForHttpStatus(r.status);
  throw new Error(fallback ?? "Your session has expired. Please sign in again.");
}

export type BootstrapRefreshResult =
  | { kind: "authenticated"; data: AuthResponse }
  | { kind: "unauthenticated"; accountDeactivated?: boolean }
  | { kind: "transient_error" };

/**
 * App-startup refresh — never throws for missing/expired refresh cookies (401/403).
 * Anonymous visitors and expired sessions are normal `unauthenticated` outcomes.
 */
export async function bootstrapRefreshSession(): Promise<BootstrapRefreshResult> {
  const r = await ensureRefreshedSession();
  if (r.ok) return { kind: "authenticated", data: r.data };
  if (
    !r.shouldClearSession ||
    r.status === 0 ||
    r.status === 503 ||
    r.status === 502 ||
    r.status === 504 ||
    r.status === 429 ||
    r.status >= 500
  ) {
    return { kind: "transient_error" };
  }
  return { kind: "unauthenticated", accountDeactivated: r.accountDeactivated };
}

// Business
export async function generateInviteCode(): Promise<{ inviteCode: string; expiresAt: string }> {
  try {
    return await apiRequest(apiPath("/api/business/generate-invite"), {
      method: "POST",
      headers: getHeaders(),
      body: EMPTY_JSON_BODY,
      credentials: "include",
    });
  } catch (err) {
    logClientError("api.generateInviteCode", err);
    throw err;
  }
}

export interface BusinessDashboardStats {
  name?: string;
  slug?: string | null;
  kycVerificationStatus?: KycVerificationStatus;
  onboardingVerificationStatus?: OnboardingVerificationStatus;
  /** Selected period for totals and charts (matches query). */
  timeframe?: "week" | "month" | "year" | "all";
  totalTips?: number;
  tipCount?: number;
  employeeCount?: number;
  /** One row per bucket: week = Mon–Sun, month = day 1–N, year = Jan–Dec. Amounts match `totalTips` sum. */
  dailyTipDistribution?: Array<{ day: string; amount: number }>;
  employees?: Array<{
    id: string;
    name: string;
    jobTitle: string;
    slug?: string | null;
    avatar: string | null;
    phone?: string | null;
    tipsTotal: number;
    tipCount: number;
    rating: number | null;
    email?: string;
    /** Mirrors `User.email_verified`; used with activationStatus for roster display. */
    emailVerified?: boolean;
    /** True when `User.password_hash` is set or OAuth is linked — from DB only, never the hash. */
    passwordIsSet?: boolean;
    isActive?: boolean;
    /** Venue roster includes deactivated rows until deleted; activation is per-row in DB. */
    activationStatus?: "active" | "pending_activation" | "pending_verification";
    monthlyGoal?: number | null;
    locationId?: string | null;
    assignedTableIds?: string[];
    /** Neutral Stripe payout-account connection — not a claim that tips are routed there. */
    payoutConnectState?: EmployeePayoutConnectionState;
  }>;
  /** Employee-created tip goals (read-only for managers). */
  employeeGoals?: Array<{
    employeeId: string;
    name: string;
    goalAmount: number;
    goalPeriod: GoalPeriod;
    startDate: string;
    currentAmount: number;
    percent: number;
    status: EmployeeGoalProgressStatus;
  }>;
  /** Timeframe-agnostic live snapshot (hero). Body cards use `timeframe` totals. */
  operationalPulse?: {
    tipsLast60m: { amount: number; count: number };
    tipsToday: { amount: number; count: number };
    tippingReadyEmployees: number;
    rosterTotal: number;
    employeesMissingQr: number;
    goalsTracked: number;
    goalsOnTrackOrBetter: number;
  };
  /** SQL location rankings for selected timeframe (not tip-feed samples). */
  locationRankings?: Array<{ id: string | null; name: string; tipsEur: number; tipCount: number }>;
  /** SQL table rankings for selected timeframe. */
  tableRankings?: Array<{ id: string | null; name: string; tipsEur: number; tipCount: number }>;
  /** Prior equal-length window tip totals for growth %. */
  priorPeriod?: { totalTips: number; tipCount: number };
  /** Period-over-prior growth % from SQL (null when prior volume is 0). */
  growthPercent?: number | null;
  /** Venue-local peak tip hour 0–23 from SQL (null if no tips). */
  peakHour?: number | null;
  /** Best shift key from SQL: morning | afternoon | evening | late. */
  bestShift?: "morning" | "afternoon" | "evening" | "late" | null;
  /** periodTips ÷ completed (day×shift) buckets; null when no completed shifts. */
  avgTipsPerShift?: number | null;
  completedShifts?: number;
}

/**
 * Dashboard stats for the authenticated business owner (business resolved from JWT, not URL).
 * Avoids 404 when `caretip_user.businessId` is stale vs the database.
 */
/** In-flight dedupe + short TTL so aborted/remounted loads reuse fresh responses. */
const businessStatsInflight = new Map<string, Promise<BusinessDashboardStats>>();
const businessStatsResultCache = new Map<
  string,
  { at: number; value: BusinessDashboardStats }
>();
/** Align with DASHBOARD_SWR_METRICS_TTL_MS — shorter stale window, same hit rate under sockets. */
const BUSINESS_STATS_CLIENT_RESULT_TTL_MS = 45_000;

export type BusinessStatsScope = "summary" | "roster" | "analytics" | "full" | "aboveFold";

function businessStatsClientCacheKey(timeframe: string, scope: BusinessStatsScope = "full"): string {
  // Endpoint is scoped to the authenticated session (business resolved from JWT),
  // so using `caretip_user.id` here can cause *real* duplicate fetches during auth bootstrap
  // (first call sees anon, next call sees user) while the request is still in-flight.
  return `me:${scope}:${timeframe}`;
}

/** Merge summary + analytics payloads from split dashboard stats requests. */
export function mergeBusinessDashboardStats(
  summary: Partial<BusinessDashboardStats> | null | undefined,
  analytics: Partial<BusinessDashboardStats> | null | undefined,
): BusinessDashboardStats | null {
  if (!summary && !analytics) return null;
  const pulseS = summary?.operationalPulse;
  const pulseA = analytics?.operationalPulse;
  return {
    ...(analytics ?? {}),
    ...(summary ?? {}),
    totalTips:
      summary?.totalTips != null ? summary.totalTips : (analytics?.totalTips ?? summary?.totalTips),
    tipCount:
      summary?.tipCount != null ? summary.tipCount : (analytics?.tipCount ?? summary?.tipCount),
    employeeCount:
      summary?.employeeCount != null
        ? summary.employeeCount
        : (analytics?.employeeCount ?? summary?.employeeCount ?? 0),
    dailyTipDistribution:
      analytics?.dailyTipDistribution ?? summary?.dailyTipDistribution,
    locationRankings: analytics?.locationRankings ?? summary?.locationRankings,
    tableRankings: analytics?.tableRankings ?? summary?.tableRankings,
    priorPeriod: analytics?.priorPeriod ?? summary?.priorPeriod,
    growthPercent: analytics?.growthPercent ?? summary?.growthPercent,
    peakHour: analytics?.peakHour ?? summary?.peakHour,
    bestShift: analytics?.bestShift ?? summary?.bestShift,
    avgTipsPerShift: analytics?.avgTipsPerShift ?? summary?.avgTipsPerShift,
    completedShifts: analytics?.completedShifts ?? summary?.completedShifts,
    employees: analytics?.employees ?? summary?.employees,
    employeeGoals: analytics?.employeeGoals ?? summary?.employeeGoals,
    operationalPulse:
      pulseS || pulseA
        ? {
            tipsLast60m: pulseS?.tipsLast60m ?? { amount: 0, count: 0 },
            tipsToday: pulseS?.tipsToday ?? { amount: 0, count: 0 },
            tippingReadyEmployees: pulseS?.tippingReadyEmployees ?? 0,
            rosterTotal: pulseS?.rosterTotal ?? 0,
            employeesMissingQr: pulseS?.employeesMissingQr ?? 0,
            goalsTracked: pulseA?.goalsTracked ?? pulseS?.goalsTracked ?? 0,
            goalsOnTrackOrBetter:
              pulseA?.goalsOnTrackOrBetter ?? pulseS?.goalsOnTrackOrBetter ?? 0,
          }
        : undefined,
  } as BusinessDashboardStats;
}

export function clearBusinessStatsClientCache(timeframe?: "week" | "month" | "year" | "all"): void {
  if (timeframe) {
    for (const key of [...businessStatsInflight.keys()]) {
      if (key.includes(`:${timeframe}`)) {
        businessStatsInflight.delete(key);
      }
    }
    for (const key of [...businessStatsResultCache.keys()]) {
      if (key.includes(`:${timeframe}`)) {
        businessStatsResultCache.delete(key);
      }
    }
    return;
  }
  businessStatsInflight.clear();
  businessStatsResultCache.clear();
}

export function invalidateBusinessStatsClientCache(timeframe?: "week" | "month" | "year" | "all"): void {
  clearBusinessStatsClientCache(timeframe);
}

export type BusinessQrAnalyticsTimeframe = "week" | "month" | "year";

export type BusinessQrAnalytics = {
  timeframe: BusinessQrAnalyticsTimeframe;
  totalScans: number;
  uniqueScans: number;
  repeatScans: number;
  scansByLocation: Array<{ label: string; id: string; count: number }>;
  scansByEmployee: Array<{ label: string; id: string; count: number }>;
  scansByTable: Array<{ label: string; id: string; count: number }>;
  scansByQrSlug: Array<{ qrSlug: string; count: number }>;
  scansByDevice: Array<{ deviceType: string; count: number }>;
  scanTrend: Array<{ label: string; count: number }>;
  recentScans: Array<{ scannedAt: string; scanType: string; label: string }>;
};

export async function getBusinessQrAnalytics(
  timeframe: BusinessQrAnalyticsTimeframe = "month",
  opts?: { signal?: AbortSignal; silent?: boolean },
): Promise<BusinessQrAnalytics> {
  const statsUrl = apiPath(
    `/api/business/qr-analytics?${new URLSearchParams({ timeframe }).toString()}`,
  );
  return apiRequest<BusinessQrAnalytics>(statsUrl, {
    headers: getHeaders(),
    credentials: "include",
    signal: opts?.signal,
    caretipSilentErrors: opts?.silent === true,
  } as CaretipRequestInit);
}

/** Lets one caller stop waiting without failing the others sharing the same in-flight request. */
function untilCallerAborts<T>(shared: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return shared;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    shared.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export async function getBusinessStats(
  timeframe?: "week" | "month" | "year" | "all",
  opts?: {
    silent?: boolean;
    signal?: AbortSignal;
    scope?: BusinessStatsScope;
    revalidate?: boolean;
  },
): Promise<BusinessDashboardStats> {
  const tf = timeframe ?? "month";
  const scope = opts?.scope ?? "full";
  if (opts?.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  const cacheKey = businessStatsClientCacheKey(tf, scope);
  if (opts?.revalidate) {
    businessStatsResultCache.delete(cacheKey);
  }
  const resultHit = businessStatsResultCache.get(cacheKey);
  if (
    !opts?.revalidate &&
    resultHit &&
    Date.now() - resultHit.at < BUSINESS_STATS_CLIENT_RESULT_TTL_MS
  ) {
    return resultHit.value;
  }
  const inflight = businessStatsInflight.get(cacheKey);
  const statsUrl = apiPath(
    `/api/business/me/stats?${new URLSearchParams({ timeframe: tf, scope }).toString()}`,
  );
  logDashboardTenantRequest("GET /api/business/me/stats", { timeframe: tf, scope });
  if (inflight) {
    if (opts?.revalidate) {
      businessStatsInflight.delete(cacheKey);
    } else {
      const target = resolveDashboardApiDebugTarget(statsUrl);
      if (target) devTrackDeduped(target.group, target.key, { ...target.meta, inflight: true });
      return untilCallerAborts(inflight, opts?.signal);
    }
  }

  // Shared by every caller for this key, so it must not carry one caller's signal: a dashboard
  // aborting a period switch would otherwise reject the Analytics page waiting on the same request.
  const promise = apiRequest<BusinessDashboardStats>(
    statsUrl,
    {
      headers: getHeaders(),
      credentials: "include",
      caretipSilentErrors: opts?.silent === true,
    } as CaretipRequestInit,
  )
    .then((value) => {
      // A newer revalidate replaced this request: its result must not overwrite fresher data.
      if (businessStatsInflight.get(cacheKey) === promise) {
        businessStatsResultCache.set(cacheKey, { at: Date.now(), value });
      }
      return value;
    })
    .finally(() => {
      if (businessStatsInflight.get(cacheKey) === promise) {
        businessStatsInflight.delete(cacheKey);
      }
    });

  businessStatsInflight.set(cacheKey, promise);
  return untilCallerAborts(promise, opts?.signal);
}

/**
 * Downloads all tips for the authenticated business as CSV (server resolves business from JWT only).
 * Filename: CareTip_Transactions_YYYY-MM-DD.csv
 */
export { countCsvRecords, exportRowCountHeader };

export type BusinessTipsExportFilters = {
  range?: "today" | "week" | "month" | "year" | "custom";
  fromDate?: string;
  toDate?: string;
  status?: "success" | "pending" | "failed";
  employeeId?: string;
  locationId?: string;
  tableId?: string;
  q?: string;
};

/**
 * Complete server-side CSV (every matching row, streamed; same filters as the Tips Activity list).
 * The server enforces the csvExport plan feature and the manager's own business; this client only
 * forwards filters. A response shorter than X-CareTip-Export-Row-Count is rejected, never saved.
 */
export async function downloadBusinessTransactionsExport(
  rangeOrFilters?: "week" | "month" | "year" | BusinessTipsExportFilters,
): Promise<void> {
  const filters: BusinessTipsExportFilters =
    typeof rangeOrFilters === "string" ? { range: rangeOrFilters } : (rangeOrFilters ?? {});
  const range = filters.range;
  const token = getToken();
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(filters)) {
    if (typeof v === "string" && v.trim()) sp.set(k, v.trim());
  }
  const qs = sp.toString() ? `?${sp.toString()}` : "";
  const res = await fetch(apiPath(`/api/transactions/export${qs}`), {
    method: "GET",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: "include",
  });

  if (!res.ok) {
    const ct = res.headers.get("content-type") ?? "";
    let errData: unknown = {};
    if (ct.includes("application/json")) {
      errData = await res.json().catch(() => ({}));
    } else {
      const text = await res.text().catch(() => "");
      errData = text.trim() ? { message: text.trim().slice(0, 300) } : {};
    }
    logClientError("api.downloadBusinessTransactionsExport", new Error(`HTTP ${res.status}`), {
      status: res.status,
      body: errData,
    });
    throw new Error("Export failed. Please try again.");
  }

  const expectedRows = exportRowCountHeader(res);
  const blob = await res.blob();
  if (Number.isFinite(expectedRows) && expectedRows >= 0) {
    // Header record + one record per tip. Count CSV records, not lines (quoted fields may hold newlines).
    const text = await blob.text();
    const records = countCsvRecords(text) - 1;
    if (records !== expectedRows) {
      logClientError("api.downloadBusinessTransactionsExport", new Error("incomplete export"), {
        expectedRows,
        records,
      });
      throw new Error("Export failed. Please try again.");
    }
  }
  const { venueLocalTodayKey, resolveBusinessTimezone } = await import("./businessVenueTime");
  const dateStr = venueLocalTodayKey(resolveBusinessTimezone());
  const rangeSuffix = range ? `_${range}` : "";
  const filename = `CareTip_Transactions${rangeSuffix}_${dateStr}.csv`;
  const { downloadBlobAsFile } = await import("./downloadBlobAsFile");
  downloadBlobAsFile(blob, filename);

  try {
    const { recordFeatureUtilizationNow } = await import("./commercial/featureUtilizationTracker");
    recordFeatureUtilizationNow("csv_export");
  } catch {
    // ignore
  }
}

export interface BusinessInfo {
  id: string;
  name: string;
  /** Alias returned by public/manager profile DTOs — same as `name`. */
  businessName?: string;
  /** Public directory path: `/{slug}` */
  slug?: string | null;
  logo: string | null;
  location?: string | null;
  registeredAddress?: string | null;
  type?: string | null;
  contactPhone?: string | null;
  /** Manager profile only — used to prefill Physical QR delivery. */
  legalContactName?: string | null;
  contactEmail?: string | null;
  website?: string | null;
  /** IANA venue timezone (manager profile) — Activity Center calendar labels. */
  timezone?: string | null;
  /** Present on manager profile only — not returned by public GET /api/business/:id */
  employeeCount?: number;
  /** @deprecated Legacy KYC mirror — use `kycVerificationStatus`. */
  verificationStatus?: "pending" | "verified" | "rejected";
  onboardingVerificationStatus?: OnboardingVerificationStatus;
  kycVerificationStatus?: KycVerificationStatus;
  /** SaaS tier for entitlement UI; manager profile only. Null when no subscription. */
  subscriptionTier?: "basic" | "premium" | "enterprise" | null;
  subscriptionStatus?: "none" | "trialing" | "active" | "past_due" | "canceled" | "unpaid" | "incomplete" | "paused";
  hasActiveSubscription?: boolean;
  accessSource?: "none" | "subscription" | "sponsored";
  sponsoredProgrammeKey?: string | null;
  sponsoredProgrammeLabelKey?: string | null;
  capabilities?: import("./subscriptionCapabilities").SubscriptionCapability[];
  limits?: import("./subscriptionCapabilities").PlanLimits;
  /** Explicit finish persisted on the user row. */
  onboardingCompleted?: boolean;
  /** Resume wizard at 1–3 from saved profile fields. */
  onboardingStep?: number;
  /** Guest-facing branding (tier-resolved on public API). */
  branding?: import("./businessBranding").PublicGuestBranding;
}

export type BusinessBrandingSettings = import("./businessBranding").BusinessBrandingSettings;

export function invalidateBusinessProfileCache(): void {
  businessProfileCache = null;
  businessProfileInflight = null;
}

export async function getBusinessById(businessId: string): Promise<BusinessInfo | null> {
  return apiRequest(apiPath(`/api/business/${encodeURIComponent(businessId)}`), {
    headers: { ...getHeaders(), ...guestQrScanHeaders() },
  });
}

export async function fetchPublicSocketRoomToken(opts: {
  businessId?: string;
  businessSlug?: string;
}): Promise<{ businessId: string; token: string; expiresAt: string }> {
  const params = new URLSearchParams();
  if (opts.businessId?.trim()) params.set("businessId", opts.businessId.trim());
  if (opts.businessSlug?.trim()) params.set("businessSlug", opts.businessSlug.trim());
  return apiRequest(apiPath(`/api/socket/public-room-token?${params.toString()}`));
}

/** Authenticated manager: returns only the business tied to the JWT (not arbitrary IDs). */
let businessProfileInflight: Promise<BusinessInfo> | null = null;
let businessProfileCache: { at: number; data: BusinessInfo } | null = null;
const BUSINESS_PROFILE_CLIENT_TTL_MS = 15_000;

export function clearBusinessProfileClientCache(): void {
  businessProfileCache = null;
  businessProfileInflight = null;
}

let brandingSettingsCache: { at: number; data: BusinessBrandingSettings } | null = null;
let brandingSettingsInflight: Promise<BusinessBrandingSettings> | null = null;
const BUSINESS_BRANDING_SETTINGS_TTL_MS = 15_000;

export function clearBusinessBrandingSettingsClientCache(): void {
  brandingSettingsCache = null;
  brandingSettingsInflight = null;
}

function primeBusinessSubscriptionTier(profile: BusinessInfo): void {
  const tier = resolveSubscriptionTier(profile.subscriptionTier);
  const accessSource = profile.accessSource ?? (tier ? "subscription" : "none");
  const status = profile.subscriptionStatus ?? (accessSource !== "none" ? "active" : "none");
  primeSubscriptionEntitlementsFromSession({ tier, status, accessSource });
  primeSubscriptionTierFromSession(tier ?? undefined);
}

export async function fetchBusinessProfile(opts?: {
  silent?: boolean;
  /** Bypass the in-memory TTL (e.g. after Stripe checkout webhook sync). */
  revalidate?: boolean;
}): Promise<BusinessInfo> {
  const now = Date.now();
  if (
    !opts?.revalidate &&
    businessProfileCache &&
    now - businessProfileCache.at < BUSINESS_PROFILE_CLIENT_TTL_MS
  ) {
    primeBusinessSubscriptionTier(businessProfileCache.data);
    if (businessProfileCache.data.timezone) {
      void import("./businessVenueTime").then(({ setCachedBusinessVenueTimezone }) => {
        setCachedBusinessVenueTimezone(businessProfileCache!.data.timezone);
      });
    }
    return businessProfileCache.data;
  }
  if (businessProfileInflight) return businessProfileInflight;

  const promise = apiRequest<BusinessInfo>(apiPath("/api/business/profile"), {
    headers: getHeaders(),
    credentials: "include",
    caretipSilentErrors: opts?.silent === true,
  } as CaretipRequestInit)
    .then((data) => {
      businessProfileCache = { at: Date.now(), data };
      primeBusinessSubscriptionTier(data);
      if (data.timezone) {
        void import("./businessVenueTime").then(({ setCachedBusinessVenueTimezone }) => {
          setCachedBusinessVenueTimezone(data.timezone);
        });
      }
      return data;
    })
    .finally(() => {
      businessProfileInflight = null;
    });

  businessProfileInflight = promise;
  return promise;
}

export async function regenerateBusinessSlug(): Promise<{ slug: string }> {
  return apiRequest<{ slug: string }>(apiPath("/api/business/profile/slug/regenerate"), {
    method: "POST",
    headers: getHeaders(),
    body: EMPTY_JSON_BODY,
    credentials: "include",
  });
}

export async function validateInviteCode(code: string): Promise<{
  ok: true;
  businessName?: string;
  businessId?: string;
  businessSlug?: string;
  businessLocation?: string | null;
  acceptingMembers?: boolean;
}> {
  const sp = new URLSearchParams({ code: String(code ?? "").trim() });
  const result = await apiRequest<{
    ok: true;
    businessName?: string;
    businessId?: string;
    businessSlug?: string;
    businessLocation?: string | null;
    acceptingMembers?: boolean;
  }>(apiPath(`/api/business/invite/validate?${sp.toString()}`), {
    method: "GET",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
  });
  // Team full (or not entitled): stop before the sign-up form, with the same neutral message the
  // server returns on a refused redemption (INVITE_TEAM_UNAVAILABLE). The server re-checks anyway.
  if (result.acceptingMembers === false) {
    throw new ApiRequestError(
      "This team can't accept new members right now. Please ask your manager.",
      409,
      "INVITE_TEAM_UNAVAILABLE",
    );
  }
  return result;
}

export async function patchMyOnboardingStatus(hasCompletedOnboarding: boolean): Promise<AuthResponse> {
  return apiRequest<AuthResponse>(apiPath("/api/auth/me"), {
    method: "PATCH",
    headers: getHeaders(),
    body: JSON.stringify({ hasCompletedOnboarding }),
    credentials: "include",
  });
}

export async function patchBusinessProfile(body: {
  name?: string;
  legalBusinessName?: string;
  businessType?: string | null;
  location?: string | null;
  registeredAddress?: string | null;
  contactPhone?: string | null;
  contactPhoneCountry?: string | null;
  website?: string | null;
}): Promise<BusinessInfo> {
  const result = await apiRequest<BusinessInfo>(apiPath("/api/business/profile"), {
    method: "PATCH",
    headers: getHeaders(),
    body: JSON.stringify(body),
    credentials: "include",
  });
  invalidateBusinessProfileCache();
  return result;
}

export type KycDocumentType = "registration" | "address" | "governmentId" | "additional";
export type KycUiStatus = "PENDING_UPLOAD" | "UNDER_REVIEW" | "APPROVED" | "REJECTED";

export type KycStatusResponse = {
  businessId: string;
  verificationStatus: "pending" | "verified" | "rejected";
  kycUiStatus: KycUiStatus;
  kycDocuments: {
    registration?: string | null;
    address?: string | null;
    governmentId?: string | null;
    additional?: string[];
  };
  kycSubmittedAt: string | null;
  requiredDocumentTypes: KycDocumentType[];
  timeline: Array<{ status: string; at: string; label: string }>;
};

export async function fetchKycStatus(): Promise<KycStatusResponse> {
  return apiRequest<KycStatusResponse>(apiPath("/api/business/kyc/status"), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function uploadKycDocument(
  documentType: KycDocumentType,
  file: File,
): Promise<{
  success: boolean;
  path: string;
  documentType: KycDocumentType;
  kycUiStatus: KycUiStatus;
  kycDocuments: KycStatusResponse["kycDocuments"];
}> {
  const form = new FormData();
  form.append("file", file);
  form.append("documentType", documentType);
  const token = getToken();
  const headers: Record<string, string> = {};
  if (token?.trim()) headers.Authorization = `Bearer ${token.trim()}`;
  const res = await fetch(apiPath("/api/business/kyc/documents"), {
    method: "POST",
    headers,
    body: form,
    credentials: "include",
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error((err as { message?: string }).message ?? "Upload failed");
  }
  return res.json() as Promise<{
    success: boolean;
    path: string;
    documentType: KycDocumentType;
    kycUiStatus: KycUiStatus;
    kycDocuments: KycStatusResponse["kycDocuments"];
  }>;
}

export async function submitKycForReview(): Promise<KycStatusResponse> {
  const r = await apiRequest<KycStatusResponse & { success?: boolean }>(
    apiPath("/api/business/kyc/submit"),
    {
      method: "POST",
      headers: getHeaders(),
      body: EMPTY_JSON_BODY,
      credentials: "include",
    },
  );
  invalidateBusinessProfileCache();
  return r;
}

/** Same payload as PATCH — PUT for clients that expect REST “replace” semantics. */
export async function putBusinessProfile(body: {
  name?: string;
  businessType?: string | null;
  location?: string | null;
  registeredAddress?: string | null;
  contactPhone?: string | null;
  website?: string | null;
}): Promise<BusinessInfo> {
  const result = await apiRequest<BusinessInfo>(apiPath("/api/business/profile"), {
    method: "PUT",
    headers: getHeaders(),
    body: JSON.stringify(body),
    credentials: "include",
  });
  businessProfileCache = { at: Date.now(), data: result };
  businessProfileInflight = null;
  primeBusinessSubscriptionTier(result);
  if (result.timezone) {
    void import("./businessVenueTime").then(({ setCachedBusinessVenueTimezone }) => {
      setCachedBusinessVenueTimezone(result.timezone);
    });
  }
  return result;
}

export async function uploadMyBusinessLogo(file: File): Promise<{ success: boolean; path: string }> {
  const prepared = await prepareLogoFileForUpload(file);
  const form = new FormData();
  form.append("file", prepared);
  return apiRequest(apiPath("/api/business/profile/logo"), {
    method: "POST",
    headers: getAuthHeadersOnly(),
    body: form,
    credentials: "include",
  });
}

export async function fetchBusinessBrandingSettings(): Promise<BusinessBrandingSettings> {
  const now = Date.now();
  if (brandingSettingsCache && now - brandingSettingsCache.at < BUSINESS_BRANDING_SETTINGS_TTL_MS) {
    return brandingSettingsCache.data;
  }
  if (brandingSettingsInflight) return brandingSettingsInflight;

  const promise = apiRequest<BusinessBrandingSettings>(apiPath("/api/business/profile/branding"), {
    headers: getHeaders(),
    credentials: "include",
  }).then((data) => {
    brandingSettingsCache = { at: Date.now(), data };
    return data;
  });

  brandingSettingsInflight = promise.finally(() => {
    brandingSettingsInflight = null;
  });
  return brandingSettingsInflight;
}

export async function patchBusinessBrandingSettings(body: {
  brandPrimaryColor?: string;
  brandSecondaryColor?: string;
  welcomeMessage?: string | null;
  thankYouMessage?: string | null;
  brandDisplayName?: string | null;
  brandTagline?: string | null;
  qrTemplate?: string;
  qrBorderStyle?: string;
  qrShape?: string;
  qrAccentColor?: string | null;
  qrBackgroundColor?: string;
}): Promise<BusinessBrandingSettings> {
  const result = await apiRequest<BusinessBrandingSettings>(apiPath("/api/business/profile/branding"), {
    method: "PATCH",
    headers: getHeaders(),
    body: JSON.stringify(body),
    credentials: "include",
  });
  brandingSettingsCache = { at: Date.now(), data: result };
  return result;
}

export async function uploadMyBusinessBanner(file: File): Promise<{ success: boolean; path: string }> {
  const check = validateImageFileForUpload(file);
  if (!check.ok) {
    throw new Error(toUserFriendlyMessage(new Error(check.message)));
  }
  const form = new FormData();
  form.append("file", file);
  return apiRequest(apiPath("/api/business/profile/banner"), {
    method: "POST",
    headers: getAuthHeadersOnly(),
    body: form,
    credentials: "include",
  });
}

/** Coerce list endpoints that may return a bare array or `{ items | data | … }`. */
function normalizeApiList<T>(raw: unknown, nestedKeys: string[]): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    for (const key of nestedKeys) {
      const nested = record[key];
      if (Array.isArray(nested)) return nested as T[];
    }
  }
  return [];
}

// Employees
export interface EmployeeItem {
  id: string;
  slug: string | null;
  name: string;
  role: string;
  avatar: string | null;
  /** Successful tip count — present only when the signed-in manager owns the business. */
  tips?: number;
}

export async function getEmployees(businessId: string): Promise<EmployeeItem[]> {
  const raw = await apiRequest<unknown>(
    apiPath(`/api/employees?businessId=${encodeURIComponent(businessId)}`),
    { headers: getHeaders() },
  );
  return normalizeApiList<EmployeeItem>(raw, ["employees", "items", "data"]);
}

export async function regenerateEmployeeSlug(employeeId: string): Promise<{
  id: string;
  name: string;
  jobTitle: string;
  slug: string | null;
  avatar: string | null;
  email: string;
}> {
  return apiRequest(apiPath(`/api/employees/${encodeURIComponent(employeeId)}/regenerate-slug`), {
    method: "POST",
    headers: getHeaders(),
    body: EMPTY_JSON_BODY,
    credentials: "include",
  });
}

/** Idempotent: create staff slug if missing (manager). Does not rotate existing slugs. */
export async function ensureEmployeeSlugForBusiness(employeeId: string): Promise<{
  id: string;
  name: string;
  jobTitle: string;
  slug: string | null;
  avatar: string | null;
  email: string;
}> {
  return apiRequest(apiPath(`/api/employees/${encodeURIComponent(employeeId)}/ensure-slug`), {
    method: "POST",
    headers: getHeaders(),
    body: EMPTY_JSON_BODY,
    credentials: "include",
  });
}

/** QR Studio SSOT — ensure every tipping-ready employee has a public slug. */
export async function ensureMissingEmployeeSlugs(): Promise<{
  ensured: Array<{ id: string; slug: string }>;
  skipped: Array<{ id: string; reason: string }>;
}> {
  return apiRequest(apiPath("/api/employees/ensure-slugs"), {
    method: "POST",
    headers: getHeaders(),
    body: EMPTY_JSON_BODY,
    credentials: "include",
  });
}

export interface EmployeeDetail {
  id: string;
  name: string;
  role: string;
  bio?: string | null;
  avatar: string | null;
  businessId: string;
  businessSlug: string | null;
  /** API path or URL for venue logo on customer flows. */
  businessLogo?: string | null;
  businessName?: string;
  branding?: import("./businessBranding").PublicGuestBranding | null;
  slug: string | null;
  locationId?: string | null;
  locationName?: string | null;
}

export async function getEmployeeById(employeeId: string): Promise<EmployeeDetail> {
  return apiRequest(apiPath(`/api/employees/${encodeURIComponent(employeeId)}`), {
    headers: getGuestJsonHeaders(),
  });
}

export interface StaffBySlugResponse {
  id: string;
  name: string;
  slug: string | null;
  avatar: string | null;
  jobTitle: string;
  bio: string | null;
  businessId: string;
  businessName: string;
  businessSlug: string;
  businessLogo?: string | null;
  branding?: import("./businessBranding").PublicGuestBranding | null;
  locationId?: string | null;
  locationName?: string | null;
}

export async function getStaffBySlug(slug: string): Promise<StaffBySlugResponse> {
  return apiRequest(apiPath(`/api/staff/${encodeURIComponent(slug)}`), {
    headers: getGuestJsonHeaders(),
  });
}

export async function getStaffByBusinessEmployeeSlug(
  businessSlug: string,
  employeeSlug: string
): Promise<StaffBySlugResponse> {
  return apiRequest(
    apiPath(
      `/api/staff/directory/business/${encodeURIComponent(businessSlug)}/employee/${encodeURIComponent(employeeSlug)}`
    ),
    { headers: getGuestJsonHeaders() }
  );
}

export interface BusinessDirectoryEmployee {
  id: string;
  name: string;
  slug: string | null;
  jobTitle: string;
  avatar: string | null;
}

export interface BusinessDirectoryResponse {
  business: {
    id: string;
    name: string;
    slug: string | null;
    logo?: string | null;
    type?: string | null;
    location?: string | null;
  };
  employees: BusinessDirectoryEmployee[];
}

/** Public: active staff for business team QR (/business/:slug) */
export async function getBusinessStaffDirectory(
  businessSlug: string
): Promise<BusinessDirectoryResponse> {
  return apiRequest<BusinessDirectoryResponse>(
    apiPath(`/api/staff/directory/business/${encodeURIComponent(businessSlug)}`),
    { headers: { ...getHeaders(), ...guestQrScanHeaders() } }
  );
}

export async function createEmployee(payload: {
  name: string;
  role: string;
  email: string;
  phone?: string;
  locationId?: string | null;
  tableIds?: string[];
  /** Invite email language (`en` / `de`). */
  locale?: "en" | "de";
}): Promise<{
  id: string;
  name: string;
  jobTitle: string;
  email: string;
  locationId?: string | null;
  assignedTableIds?: string[];
  expiresAt?: string;
}> {
  return apiRequest(apiPath("/api/employees"), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify(payload),
    credentials: "include",
  });
}

export async function updateEmployee(
  employeeId: string,
  payload: {
    name?: string;
    role?: string;
    jobTitle?: string;
    isActive?: boolean;
    email?: string;
    locationId?: string | null;
    tableIds?: string[];
  }
): Promise<{
  id: string;
  name: string;
  jobTitle: string;
  slug: string | null;
  avatar: string | null;
  monthlyGoal: number | null;
  isActive: boolean;
  email: string;
  locationId?: string | null;
  assignedTableIds?: string[];
  /** The employee must approve from their current address, so `email` has not changed yet. */
  emailChangePending?: boolean;
}> {
  return apiRequest(apiPath(`/api/employees/${encodeURIComponent(employeeId)}`), {
    method: "PATCH",
    headers: getHeaders(),
    body: JSON.stringify(payload),
    credentials: "include",
  });
}

export async function updateEmployeeStatus(
  employeeId: string,
  isActive: boolean
): Promise<{
  id: string;
  name: string;
  jobTitle: string;
  slug: string | null;
  avatar: string | null;
  monthlyGoal: number | null;
  isActive: boolean;
  email: string;
  locationId?: string | null;
  assignedTableIds?: string[];
}> {
  return apiRequest(apiPath(`/api/employees/${encodeURIComponent(employeeId)}/status`), {
    method: "PATCH",
    headers: getHeaders(),
    body: JSON.stringify({ isActive }),
    credentials: "include",
  });
}

export async function deleteEmployee(employeeId: string): Promise<void> {
  await apiRequest<void>(apiPath(`/api/employees/${encodeURIComponent(employeeId)}`), {
    method: "DELETE",
    headers: getHeaders(),
    credentials: "include",
  });
}

// Tips
export interface TipItem {
  id: string;
  amount: number;
  status: string;
  createdAt: string;
}

export type TipStatus = "success" | "pending" | "failed";

export type TipActivityRow = {
  id: string;
  amount: number;
  status: TipStatus | string;
  createdAt: string;
  employeeId: string;
  locationId: string | null;
  tableId: string | null;
  staffName: string | null;
  locationName: string | null;
  tableName: string | null;
};

export async function listBusinessTips(params: {
  take?: number;
  skip?: number;
  q?: string;
  status?: TipStatus;
  /** Optional preset range handled by backend in business timezone */
  range?: "today" | "week" | "month" | "custom";
  /** Custom local dates (YYYY-MM-DD). Backend converts using business timezone. */
  fromDate?: string;
  toDate?: string;
  /** Legacy UTC instants (kept for backwards compatibility) */
  from?: string;
  to?: string;
  employeeId?: string;
  locationId?: string;
  tableId?: string;
}): Promise<{ timezone?: string; total: number; items: TipActivityRow[] }> {
  const sp = new URLSearchParams();
  if (params.take != null) sp.set("take", String(params.take));
  if (params.skip != null) sp.set("skip", String(params.skip));
  if (params.q?.trim()) sp.set("q", params.q.trim());
  if (params.status) sp.set("status", params.status);
  if (params.range) sp.set("range", params.range);
  if (params.fromDate) sp.set("fromDate", params.fromDate);
  if (params.toDate) sp.set("toDate", params.toDate);
  if (params.from) sp.set("from", params.from);
  if (params.to) sp.set("to", params.to);
  if (params.employeeId) sp.set("employeeId", params.employeeId);
  if (params.locationId) sp.set("locationId", params.locationId);
  if (params.tableId) sp.set("tableId", params.tableId);
  const qs = sp.toString();
  return apiRequest(apiPath(`/api/tips/business${qs ? `?${qs}` : ""}`), { headers: getHeaders(), credentials: "include" });
}

/** Activity Center — SSOT feed from BusinessActivityEvent (cursor + source filter). */
export type ActivityEventSource =
  | "TIPS"
  | "QR"
  | "GOALS"
  | "STAFF"
  | "PAYMENTS"
  | "SYSTEM";

export type ActivityEventPriority = "LOW" | "NORMAL" | "HIGH";

export type BusinessActivityFeedItem = {
  id: string;
  type: string;
  source: ActivityEventSource;
  priority: ActivityEventPriority;
  occurredAt: string;
  titleKey: string;
  params: Record<string, unknown>;
  subject: { type: string; id: string } | null;
  actorEmployeeId: string | null;
  locationId: string | null;
  tableId: string | null;
};

export type BusinessActivityListResult = {
  items: BusinessActivityFeedItem[];
  nextCursor: string | null;
};

export async function fetchBusinessActivity(params?: {
  limit?: number;
  cursor?: string | null;
  source?: ActivityEventSource | "all";
}): Promise<BusinessActivityListResult> {
  const q = new URLSearchParams();
  if (params?.limit != null) q.set("limit", String(params.limit));
  if (params?.cursor) q.set("cursor", params.cursor);
  if (params?.source && params.source !== "all") q.set("source", params.source);
  const suffix = q.toString() ? `?${q.toString()}` : "";
  const raw = await apiRequest<BusinessActivityListResult>(apiPath(`/api/business/activity${suffix}`), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
    caretipSilentErrors: true,
  } as CaretipRequestInit);
  return {
    items: Array.isArray(raw.items) ? raw.items : [],
    nextCursor: raw.nextCursor ?? null,
  };
}

export type TeamStripeReminderResult = {
  success: true;
  reminded: number;
  alreadyReminded: number;
  eligible: number;
};

/** Inbox + push to team members whose Stripe is not ready; at most once per employee per 24 h. */
export async function remindTeamToConnectStripe(): Promise<TeamStripeReminderResult> {
  return apiRequest<TeamStripeReminderResult>(apiPath("/api/business/me/team/stripe-connect-reminders"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({}),
  });
}

export async function listEmployeeTips(params: {
  take?: number;
  skip?: number;
  q?: string;
  status?: TipStatus;
  /** Optional preset range handled by backend in business timezone */
  range?: "today" | "week" | "month" | "custom";
  /** Custom local dates (YYYY-MM-DD). Backend converts using business timezone. */
  fromDate?: string;
  toDate?: string;
  /** Legacy UTC instants (kept for backwards compatibility) */
  from?: string;
  to?: string;
}): Promise<{ timezone?: string; total: number; items: TipActivityRow[] }> {
  const sp = new URLSearchParams();
  if (params.take != null) sp.set("take", String(params.take));
  if (params.skip != null) sp.set("skip", String(params.skip));
  if (params.q?.trim()) sp.set("q", params.q.trim());
  if (params.status) sp.set("status", params.status);
  if (params.range) sp.set("range", params.range);
  if (params.fromDate) sp.set("fromDate", params.fromDate);
  if (params.toDate) sp.set("toDate", params.toDate);
  if (params.from) sp.set("from", params.from);
  if (params.to) sp.set("to", params.to);
  const qs = sp.toString();
  return apiRequest(apiPath(`/api/tips/employee/list${qs ? `?${qs}` : ""}`), { headers: getHeaders(), credentials: "include" });
}

export type GoalPeriod = "daily" | "weekly" | "monthly";

export type EmployeeGoalProgressStatus = "achieved" | "on_track" | "below_target";

export interface EmployeeGoalProgress {
  id: string;
  employeeId: string;
  name?: string;
  lifecycleStatus?: "active" | "archived";
  goalAmount: number;
  goalPeriod: GoalPeriod;
  startDate: string;
  currentAmount: number;
  percent: number;
  status: EmployeeGoalProgressStatus;
}

export interface EmployeeTipsResponse {
  tips: TipItem[];
  monthlyGoal: number | null;
  currentMonthTotal: number;
  goal: EmployeeGoalProgress | null;
  businessTimezone?: string;
  /** Server aggregate for selected period — matches `tips` and `chartSeries` */
  periodAmountEur?: number;
  periodTipCount?: number;
  chartSeries?: Array<{ label: string; amount: number }>;
  /** Summary scope includes chart/tips from the same SQL bundle (skip analytics round-trip). */
  analyticsBundled?: boolean;
  /** Gross customer tip volume before CareTip fees. */
  grossTipsEur?: number;
  /** Net employee entitlement (payable ledger, direct_to_employee). */
  employeeEarningsEur?: number;
  /** Successfully on employee Stripe Connect. */
  paidToStripeEur?: number;
  /** Owed but not yet transferred to Connect. */
  pendingReleaseEur?: number;
  /** Gross tips without payable row (pre-ledger era). */
  prePayableGrossTipsEur?: number;
  /** @deprecated Legacy alias — gross tip volume, not net earnings. */
  totalEarningsEur?: number;
  /** @deprecated Prefer paidToStripeEur */
  availableBalanceEur?: number;
  /** @deprecated Prefer paidToStripeEur */
  paidOutEur?: number;
  totalSupporters?: number;
  /** Paid/Pending are verifiable for at least one tip (CareTip-managed). */
  hasCareTipManagedTips?: boolean;
  /** Some tips are paid out by the business itself (not verifiable by CareTip). */
  hasBusinessManagedTips?: boolean;
  /** Business-managed tips settled to the workplace's Stripe account, not yet recorded as distributed. */
  businessHeldEur?: number;
  /** Period-scoped guest ratings (summary scope). */
  averageRating?: number | null;
  ratingCount?: number;
}

export type EmployeeGoalStatus = "active" | "archived";

export type EmployeeGoalRow = {
  id: string;
  name: string;
  goalAmount: number;
  goalPeriod: GoalPeriod;
  status: EmployeeGoalStatus;
  startDate: string;
  createdAt: string;
  updatedAt: string;
};

export async function listMyGoals(): Promise<{ goals: EmployeeGoalRow[] }> {
  return apiRequest(apiPath("/api/goals"), { headers: getHeaders(), credentials: "include" });
}

export async function createMyGoal(payload: {
  name: string;
  goalAmount: number;
  goalPeriod: GoalPeriod;
  startDate: string;
}): Promise<{ goal: EmployeeGoalRow }> {
  return apiRequest(apiPath("/api/goals"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify(payload),
  });
}

export async function updateMyGoal(
  goalId: string,
  payload: Partial<{ name: string; goalAmount: number; goalPeriod: GoalPeriod; startDate: string }>
): Promise<{ goal: EmployeeGoalRow }> {
  return apiRequest(apiPath(`/api/goals/${encodeURIComponent(goalId)}`), {
    method: "PUT",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify(payload),
  });
}

export async function archiveMyGoal(goalId: string): Promise<{ goal: EmployeeGoalRow }> {
  return apiRequest(apiPath(`/api/goals/${encodeURIComponent(goalId)}/archive`), {
    method: "POST",
    headers: getHeaders(),
    body: EMPTY_JSON_BODY,
    credentials: "include",
  });
}

export async function deleteMyGoalById(goalId: string): Promise<void> {
  await apiRequest<void>(apiPath(`/api/goals/${encodeURIComponent(goalId)}`), {
    method: "DELETE",
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function getEmployeeGoal(): Promise<{ goal: EmployeeGoalProgress | null }> {
  return apiRequest(apiPath("/api/employees/me/goal"), { headers: getHeaders(), credentials: "include" });
}

export async function upsertEmployeeGoal(payload: {
  goalAmount: number;
  goalPeriod: GoalPeriod;
  startDate: string;
}): Promise<{ goal: EmployeeGoalProgress }> {
  return apiRequest(apiPath("/api/employees/me/goal"), {
    method: "PUT",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify(payload),
  });
}

export async function deleteEmployeeGoal(): Promise<void> {
  await apiRequest<void>(apiPath("/api/employees/me/goal"), {
    method: "DELETE",
    headers: getHeaders(),
    credentials: "include",
  });
}

/** In-flight dedupe only — no TTL metric cache (dashboards are live-first). */
const employeeTipsInflight = new Map<string, Promise<EmployeeTipsResponse>>();

export type EmployeeTipsScope = "account" | "summary" | "analytics" | "full";

export type EmployeeAccountSnapshot = {
  grossTipsEur: number;
  employeeEarningsEur: number;
  paidToStripeEur: number;
  pendingReleaseEur: number;
  prePayableGrossTipsEur: number;
  /** @deprecated Gross tip volume — not net earnings. */
  totalEarningsEur: number;
  /** @deprecated Prefer paidToStripeEur */
  availableBalanceEur: number;
  /** @deprecated Prefer paidToStripeEur */
  paidOutEur: number;
  totalSupporters: number;
  /** Paid/Pending are verifiable for at least one tip (CareTip-managed). Absent on older responses. */
  hasCareTipManagedTips?: boolean;
  /** Some tips are paid out by the business itself, which CareTip cannot verify. */
  hasBusinessManagedTips?: boolean;
  /** Business-managed tips settled to the workplace's Stripe account, not yet recorded as distributed. */
  businessHeldEur?: number;
};

function employeeTipsCacheKey(timeframe: string, scope: EmployeeTipsScope = "full"): string {
  // Endpoint is scoped to the authenticated session (employee resolved from JWT),
  // so using `caretip_user.id` can cause *real* duplicate fetches during auth bootstrap.
  return `me:${scope}:${timeframe}`;
}

export function mergeEmployeeTipsResponse(
  summary: Partial<EmployeeTipsResponse> | null | undefined,
  analytics: Partial<EmployeeTipsResponse> | null | undefined,
): EmployeeTipsResponse | null {
  if (!summary && !analytics) return null;
  return {
    tips: analytics?.tips ?? summary?.tips ?? [],
    monthlyGoal: summary?.monthlyGoal ?? analytics?.monthlyGoal ?? null,
    currentMonthTotal: summary?.currentMonthTotal ?? analytics?.currentMonthTotal ?? 0,
    goal: summary?.goal ?? analytics?.goal ?? null,
    businessTimezone: summary?.businessTimezone ?? analytics?.businessTimezone,
    periodAmountEur:
      typeof summary?.periodAmountEur === "number"
        ? summary.periodAmountEur
        : analytics?.periodAmountEur,
    periodTipCount:
      typeof summary?.periodTipCount === "number"
        ? summary.periodTipCount
        : analytics?.periodTipCount,
    averageRating:
      summary?.averageRating !== undefined
        ? summary.averageRating
        : (analytics?.averageRating ?? null),
    ratingCount:
      typeof summary?.ratingCount === "number"
        ? summary.ratingCount
        : (analytics?.ratingCount ?? 0),
    chartSeries: analytics?.chartSeries ?? summary?.chartSeries ?? [],
    grossTipsEur: summary?.grossTipsEur ?? analytics?.grossTipsEur,
    employeeEarningsEur: summary?.employeeEarningsEur ?? analytics?.employeeEarningsEur,
    paidToStripeEur: summary?.paidToStripeEur ?? analytics?.paidToStripeEur,
    pendingReleaseEur: summary?.pendingReleaseEur ?? analytics?.pendingReleaseEur,
    prePayableGrossTipsEur: summary?.prePayableGrossTipsEur ?? analytics?.prePayableGrossTipsEur,
    totalEarningsEur: summary?.totalEarningsEur ?? analytics?.totalEarningsEur,
    availableBalanceEur: summary?.availableBalanceEur ?? analytics?.availableBalanceEur,
    paidOutEur:
      summary?.paidOutEur ??
      analytics?.paidOutEur ??
      summary?.paidToStripeEur ??
      analytics?.paidToStripeEur ??
      summary?.availableBalanceEur ??
      analytics?.availableBalanceEur,
    totalSupporters: summary?.totalSupporters ?? analytics?.totalSupporters,
  };
}

export function clearEmployeeTipsClientCache(timeframe?: "today" | "week" | "month"): void {
  if (timeframe) {
    for (const key of [...employeeTipsInflight.keys()]) {
      if (key.includes(`:${timeframe}`)) {
        employeeTipsInflight.delete(key);
      }
    }
    return;
  }
  employeeTipsInflight.clear();
}

export function clearEmployeeAccountClientCache(): void {
  for (const key of [...employeeTipsInflight.keys()]) {
    if (key.includes(":account:")) {
      employeeTipsInflight.delete(key);
    }
  }
}

export async function getEmployeeAccountSnapshot(
  init?: CaretipRequestInit & { silent?: boolean },
): Promise<EmployeeAccountSnapshot> {
  const data = await getTipsByEmployee("today", { ...init, scope: "account" });
  const paid =
    typeof data.paidOutEur === "number"
      ? data.paidOutEur
      : typeof data.availableBalanceEur === "number"
        ? data.availableBalanceEur
        : 0;
  const gross = typeof data.grossTipsEur === "number" ? data.grossTipsEur : data.totalEarningsEur ?? 0;
  const paidToStripe =
    typeof data.paidToStripeEur === "number" ? data.paidToStripeEur : paid;
  return {
    grossTipsEur: gross,
    employeeEarningsEur:
      typeof data.employeeEarningsEur === "number" ? data.employeeEarningsEur : 0,
    paidToStripeEur: paidToStripe,
    pendingReleaseEur:
      typeof data.pendingReleaseEur === "number" ? data.pendingReleaseEur : 0,
    prePayableGrossTipsEur:
      typeof data.prePayableGrossTipsEur === "number" ? data.prePayableGrossTipsEur : 0,
    totalEarningsEur: gross,
    availableBalanceEur: paidToStripe,
    paidOutEur: paidToStripe,
    totalSupporters: typeof data.totalSupporters === "number" ? data.totalSupporters : 0,
    hasCareTipManagedTips:
      typeof data.hasCareTipManagedTips === "boolean" ? data.hasCareTipManagedTips : undefined,
    hasBusinessManagedTips:
      typeof data.hasBusinessManagedTips === "boolean" ? data.hasBusinessManagedTips : undefined,
    businessHeldEur: typeof data.businessHeldEur === "number" ? data.businessHeldEur : undefined,
  };
}

export async function getTipsByEmployee(
  timeframe?: "today" | "week" | "month",
  init?: CaretipRequestInit & { silent?: boolean; scope?: EmployeeTipsScope },
): Promise<EmployeeTipsResponse> {
  const tf = timeframe ?? "today";
  const scope = init?.scope ?? "full";
  if (init?.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  const cacheKey = employeeTipsCacheKey(tf, scope);
  const inflight = employeeTipsInflight.get(cacheKey);
  const tipsUrl = apiPath(
    `/api/tips/employee?${new URLSearchParams({ timeframe: tf, scope }).toString()}`,
  );
  logDashboardTenantRequest("GET /api/tips/employee", { timeframe: tf, scope });
  if (inflight && !init?.signal) {
    const target = resolveDashboardApiDebugTarget(tipsUrl);
    if (target) devTrackDeduped(target.group, target.key, { ...target.meta, inflight: true });
    return inflight;
  }

  const promise = apiRequest<EmployeeTipsResponse>(
    tipsUrl,
    {
      headers: getHeaders(),
      credentials: "include",
      signal: init?.signal,
      caretipSilentErrors: init?.silent === true,
    } as CaretipRequestInit,
  ).finally(() => {
    if (employeeTipsInflight.get(cacheKey) === promise) {
      employeeTipsInflight.delete(cacheKey);
    }
  });

  employeeTipsInflight.set(cacheKey, promise);
  return promise;
}

export interface EmployeeSelfAssignmentLocation {
  id: string;
  name: string;
  description: string | null;
}

export interface EmployeeSelfAssignmentTable {
  id: string;
  name: string;
  location: { id: string; name: string };
}

export interface EmployeeSelfAssignment {
  location: EmployeeSelfAssignmentLocation | null;
  tables: EmployeeSelfAssignmentTable[];
}

export interface EmployeeSelfProfile {
  id: string;
  name: string;
  email: string;
  jobTitle: string;
  bio: string | null;
  avatar: string | null;
  phone?: string | null;
  monthlyGoal: number | null;
  emailNotifications: boolean;
  pushNotifications: boolean;
  tipInAppNotifications: boolean;
  tipPushNotifications: boolean;
  tipEmailNotifications: boolean;
  businessId: string;
  /** Public `Business.slug` for `/{businessSlug}/{employeeSlug}` URLs */
  businessSlug: string | null;
  /** Public URL for venue branding. */
  businessLogo: string | null;
  /** Venue display name. */
  businessName: string;
  /** Public /staff/[slug] segment */
  slug: string | null;
  /** Business IANA timezone for analytics reporting. */
  businessTimezone?: string;
  /** Venue SaaS tier for entitlement UI. Null when no subscription. */
  subscriptionTier?: "basic" | "premium" | "enterprise" | null;
  subscriptionStatus?: "none" | "trialing" | "active" | "past_due" | "canceled" | "unpaid" | "incomplete" | "paused";
  hasActiveSubscription?: boolean;
  accessSource?: "none" | "subscription" | "sponsored";
  sponsoredProgrammeKey?: string | null;
  /** Manager-assigned venue location and tables (read-only for the employee). */
  assignment: EmployeeSelfAssignment;
  /** CareTip QR pause after 45 days without an eligible tip. Stripe stays connected. */
  receivingPaused?: boolean;
}

const EMPLOYEE_PROFILE_CACHE_TTL_MS = 30_000;
let employeeProfileCache: { data: EmployeeSelfProfile; at: number } | null = null;
let employeeProfileInflight: Promise<EmployeeSelfProfile> | null = null;

/** Last fetched employee profile, even if the short TTL has expired (remount paint). */
export function peekEmployeeProfileSession(): EmployeeSelfProfile | null {
  return employeeProfileCache?.data ?? null;
}

/** Synchronous read of the in-memory employee profile TTL cache (no network). */
export function peekEmployeeProfileCache(): EmployeeSelfProfile | null {
  if (!employeeProfileCache) return null;
  if (Date.now() - employeeProfileCache.at >= EMPLOYEE_PROFILE_CACHE_TTL_MS) return null;
  return employeeProfileCache.data;
}

export function clearEmployeeProfileClientCache(): void {
  employeeProfileCache = null;
  employeeProfileInflight = null;
}

function primeEmployeeSubscriptionTier(profile: EmployeeSelfProfile): void {
  const tier = resolveSubscriptionTier(profile.subscriptionTier);
  const accessSource = profile.accessSource ?? (profile.hasActiveSubscription ? "subscription" : "none");
  const status = profile.subscriptionStatus ?? (accessSource !== "none" ? "active" : "none");
  primeSubscriptionEntitlementsFromSession({ tier, status, accessSource });
  primeSubscriptionTierFromSession(tier ?? undefined);
}

export async function getEmployeeProfile(
  init?: CaretipRequestInit & { silent?: boolean },
): Promise<EmployeeSelfProfile> {
  const now = Date.now();
  if (employeeProfileCache && now - employeeProfileCache.at < EMPLOYEE_PROFILE_CACHE_TTL_MS) {
    primeEmployeeSubscriptionTier(employeeProfileCache.data);
    return employeeProfileCache.data;
  }
  if (employeeProfileInflight && !init?.signal) return employeeProfileInflight;

  const requestInit: CaretipRequestInit = {
    headers: getHeaders(),
    credentials: "include",
    signal: init?.signal ?? undefined,
    caretipSilentErrors: init?.silent === true || init?.caretipSilentErrors === true,
  };
  const promise = apiRequest<EmployeeSelfProfile>(apiPath("/api/employees/me"), requestInit).then((data) => {
    employeeProfileCache = { data, at: Date.now() };
    primeEmployeeSubscriptionTier(data);
    return data;
  });

  if (!init?.signal) {
    employeeProfileInflight = promise.finally(() => {
      employeeProfileInflight = null;
    });
    return employeeProfileInflight;
  }
  return promise;
}

/** Ensures a unique staff slug exists (for QR / public page). Safe to call when slug already set. */
export async function ensureEmployeeSlug(): Promise<EmployeeSelfProfile> {
  return apiRequest(apiPath("/api/employees/me/ensure-slug"), {
    method: "POST",
    headers: getHeaders(),
    body: EMPTY_JSON_BODY,
    credentials: "include",
  });
}

export async function patchEmployeeProfile(payload: {
  name?: string;
  bio?: string | null;
  phone?: string | null;
  monthlyGoal?: number | null;
  emailNotifications?: boolean;
  pushNotifications?: boolean;
  tipInAppNotifications?: boolean;
  tipPushNotifications?: boolean;
  tipEmailNotifications?: boolean;
}): Promise<EmployeeSelfProfile> {
  return apiRequest(apiPath("/api/employees/me"), {
    method: "PATCH",
    headers: getHeaders(),
    body: JSON.stringify(payload),
    credentials: "include",
  });
}

export async function uploadEmployeeAvatar(file: File): Promise<{ avatar: string }> {
  const check = validateImageFileForUpload(file);
  if (!check.ok) {
    throw new Error(toUserFriendlyMessage(new Error(check.message)));
  }
  const fd = new FormData();
  fd.append("avatar", file);
  return apiRequest<{ avatar: string }>(apiPath("/api/employees/me/avatar"), {
    method: "POST",
    headers: getAuthHeadersOnly(),
    body: fd,
    credentials: "include",
  });
}

export async function changePasswordAPI(currentPassword: string, newPassword: string): Promise<void> {
  await apiRequest(apiPath("/api/auth/change-password"), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify({ currentPassword, newPassword }),
    credentials: "include",
  });
}

export type MyAccountSettings = {
  tipReceivedNotifications: boolean;
  summaryEmails: boolean;
  systemAlerts: boolean;
  notifyNewLogin: boolean;
  preferredLocale?: string | null;
};

export type FirebaseWebConfig = {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
  vapidKey: string;
};

export async function fetchPushFirebaseConfig(): Promise<FirebaseWebConfig | null> {
  try {
    const res = await fetch(apiPath("/api/push/config"), {
      headers: { "Content-Type": "application/json" },
    });
    if (!res.ok) return null;
    return (await res.json()) as FirebaseWebConfig;
  } catch (err) {
    if (!isApiConnectivityError(err)) {
      logClientError("api.fetchPushFirebaseConfig", err);
    }
    return null;
  }
}

export async function registerPushDeviceTokenApi(
  token: string,
  opts?: { silent?: boolean },
): Promise<void> {
  await apiRequest<void>(apiPath("/api/push/tokens"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({ token }),
    caretipSilentErrors: opts?.silent === true,
  } as CaretipRequestInit);
}

export async function deletePushDeviceTokenApi(token: string): Promise<void> {
  await apiRequest<void>(apiPath("/api/push/tokens"), {
    method: "DELETE",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({ token }),
  });
}

export async function deleteAllPushDeviceTokensApi(): Promise<void> {
  await apiRequest<void>(apiPath("/api/push/tokens/all"), {
    method: "DELETE",
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function getMyAccountSettings(): Promise<MyAccountSettings> {
  return apiRequest(apiPath("/api/me/settings"), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function patchMyAccountSettings(
  payload: Partial<MyAccountSettings> & { preferredLocale?: "en" | "de" | null },
): Promise<MyAccountSettings> {
  return apiRequest(apiPath("/api/me/settings"), {
    method: "PATCH",
    headers: getHeaders(),
    body: JSON.stringify(payload),
    credentials: "include",
  });
}

export type SubscriptionPlanKey = "basic" | "premium" | "enterprise";
export type SubscriptionBillingCycle = "monthly" | "yearly";
export type SubscriptionStatus =
  | "trialing"
  | "active"
  | "past_due"
  | "canceled"
  | "unpaid"
  | "incomplete";

export type BillingTimelineEvent = {
  id: string;
  auditType: string;
  occurredAt: string;
  processingResult: string;
  payload: Record<string, unknown> | null;
};

export type BillingStatus = {
  planKey: SubscriptionPlanKey | null;
  billingCycle: SubscriptionBillingCycle | null;
  status: SubscriptionStatus | "none";
  trialStartedAt: string | null;
  trialEndsAt: string | null;
  isTrial: boolean;
  trialDaysRemaining: number | null;
  currentPeriodEnd: string | null;
  renewalDate: string | null;
  cancelAtPeriodEnd: boolean;
  cancellationEffective: string | null;
  hasStripeBilling: boolean;
  stripeCustomerId: string | null;
  subscriptionCreatedAt: string | null;
  syncedAt: string | null;
  subscriptionTier: SubscriptionPlanKey | null;
  billingEnabled: boolean;
  stripeConfigured: boolean;
  accessSource?: "none" | "subscription" | "sponsored";
  sponsoredProgrammeKey?: string | null;
  sponsoredProgrammeLabelKey?: string | null;
  trialEligible?: boolean;
  canStartTrial?: boolean;
  trialUsed?: boolean;
  trialPlanKey?: SubscriptionPlanKey | null;
  lastTrialPlanKey?: SubscriptionPlanKey | null;
  events: BillingTimelineEvent[];
};

export async function fetchBillingStatus(opts?: { signal?: AbortSignal }): Promise<BillingStatus> {
  return apiRequest<BillingStatus>(apiPath("/api/me/billing"), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
    signal: opts?.signal,
  });
}

/** Stripe Connect Express status (Phase 1) — no account id / secrets. */
export type ConnectStatus = {
  status:
    | "not_connected"
    | "onboarding_required"
    | "onboarding_incomplete"
    | "requires_information"
    | "ready"
    | "restricted";
  stripeConfigured: boolean;
  hasAccount: boolean;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
  requirementsDueCount: number;
  disabledReason: string | null;
  updatedAt: string | null;
  readyForPayouts: boolean;
};

export async function getConnectStatus(): Promise<ConnectStatus> {
  return apiRequest<ConnectStatus>(apiPath("/api/me/connect/status"), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

/** Starts/resumes Express onboarding — server creates Account Link; no client return URLs. */
export async function createConnectAccountLink(): Promise<{ url: string }> {
  return apiRequest(apiPath("/api/me/connect/account-link"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({}),
  });
}

/** Express Dashboard Login Link — server uses stored stripeAccountId; generated on click. */
export async function createConnectLoginLink(): Promise<{ url: string }> {
  return apiRequest(apiPath("/api/me/connect/login-link"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({}),
  });
}

export type EmployeePayoutConnectionState =
  | "not_connected"
  | "setup_required"
  | "action_required"
  | "restricted"
  | "connected";

export interface EmployeeConnectStatus {
  connectionState: EmployeePayoutConnectionState;
  stripeConfigured: boolean;
  hasAccount: boolean;
  detailsSubmitted: boolean;
  payoutsEnabled: boolean;
  canOpenDashboard: boolean;
  updatedAt: string | null;
  heldPlatformCents?: number;
  destinationSettledCents?: number;
  transferredCents?: number;
  refundedCents?: number;
  disputedOpenCents?: number;
  disputedLostCents?: number;
  /** Current Business routing setting for this employee's venue. Server-resolved. */
  employeeTipPayoutMode?: EmployeeTipPayoutMode;
}

export type EmployeeTipPayoutMode = "direct_to_employee" | "business_distribution";

export async function getEmployeeTipPayoutMode(): Promise<{ mode: EmployeeTipPayoutMode }> {
  return apiRequest(apiPath("/api/me/connect/employee-tip-payout-mode"), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function patchEmployeeTipPayoutMode(
  mode: EmployeeTipPayoutMode,
): Promise<{ mode: EmployeeTipPayoutMode }> {
  return apiRequest(apiPath("/api/me/connect/employee-tip-payout-mode"), {
    method: "PATCH",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({ mode }),
  });
}

export type ManagerEmployeeStripeConnection = {
  id: string;
  name: string;
  connectionState: EmployeePayoutConnectionState;
  accountSuffix: string | null;
};

export type ManagerEmployeeStripeConnections = {
  employees: ManagerEmployeeStripeConnection[];
  truncated: boolean;
};

export async function getEmployeeStripeConnections(): Promise<ManagerEmployeeStripeConnections> {
  return apiRequest(apiPath("/api/me/connect/employee-stripe-connections"), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

const EMPLOYEE_CONNECT_STATUS_CACHE_TTL_MS = 45_000;
let employeeConnectStatusCache: { data: EmployeeConnectStatus; at: number } | null = null;
let employeeConnectStatusInflight: Promise<EmployeeConnectStatus> | null = null;

export function peekEmployeeConnectStatusCache(): EmployeeConnectStatus | null {
  if (!employeeConnectStatusCache) return null;
  if (Date.now() - employeeConnectStatusCache.at >= EMPLOYEE_CONNECT_STATUS_CACHE_TTL_MS) {
    return null;
  }
  return employeeConnectStatusCache.data;
}

export function clearEmployeeConnectStatusClientCache(): void {
  employeeConnectStatusCache = null;
  employeeConnectStatusInflight = null;
}

export async function getEmployeeConnectStatus(opts?: {
  forceNetwork?: boolean;
}): Promise<EmployeeConnectStatus> {
  if (!opts?.forceNetwork) {
    const cached = peekEmployeeConnectStatusCache();
    if (cached) return cached;
    if (employeeConnectStatusInflight) return employeeConnectStatusInflight;
  }

  const run = apiRequest<EmployeeConnectStatus>(apiPath("/api/me/employee-connect/status"), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  }).then((data) => {
    employeeConnectStatusCache = { data, at: Date.now() };
    return data;
  });

  if (!opts?.forceNetwork) {
    employeeConnectStatusInflight = run;
  }

  try {
    return await run;
  } finally {
    if (employeeConnectStatusInflight === run) {
      employeeConnectStatusInflight = null;
    }
  }
}

export type EmployeePayableActivityStatus =
  | "held_platform"
  | "held_business"
  | "destination_settled"
  | "transferring"
  | "transferred"
  | "transfer_failed"
  | "refunded";

export type EmployeePayablePresentationKind =
  | "held"
  | "held_venue"
  /** Business recorded an off-platform distribution for this tip. Not a Stripe payout. */
  | "venue_distributed"
  | "transferring"
  | "transferred"
  | "destination_routed"
  | "refunded"
  | "failed"
  | "disputed";

export type EmployeePayableActivityFilter =
  | "all"
  | "tips"
  | "transfers"
  | "pending"
  | "distributed"
  | "issues";

/** Off-platform distribution progress for a venue-routed tip (display only). */
export type EmployeePayableDistributionState = "not_applicable" | "awaiting" | "partial" | "distributed";

export interface EmployeePayableActivityItem {
  id: string;
  createdAt: string;
  updatedAt?: string;
  /** Preferred display timestamp from API (failure/transfer rows use updatedAt). */
  activityAt?: string;
  status: EmployeePayableActivityStatus;
  routingMode?: "direct_to_employee" | "business_distribution";
  chargeModel?: "destination_employee" | "destination_business" | "platform_hold";
  presentationKind?: EmployeePayablePresentationKind;
  grossCents?: number;
  /** CareTip fee after its share of refunds (same figure as employee analytics). */
  platformFeeCents?: number;
  /** CareTip fee share of refunds. */
  feeRefundedCents?: number;
  /** stripe_verified | proportional | unverified | null (legacy). */
  refundAllocationStatus?: string | null;
  payableCents: number;
  transferredCents: number;
  reversedCents: number;
  /** Payable share of refunds. */
  refundedCents: number;
  remainingPayableCents: number;
  disputedOpenCents: number;
  disputedLostCents: number;
  activityCents: number;
  transactionId?: string;
  transactionCreatedAt?: string;
  receiptNumber?: string | null;
  locationName?: string | null;
  tableName?: string | null;
  /** Sum of the business's recorded distribution allocations for this tip (cents). */
  distributedCents?: number;
  /** Date of the latest distribution batch that covered this tip. */
  lastDistributedAt?: string | null;
  distributionState?: EmployeePayableDistributionState;
  businessName?: string | null;
}

export async function listEmployeePayableActivity(params?: {
  take?: number;
  skip?: number;
  filter?: EmployeePayableActivityFilter;
}): Promise<{ items: EmployeePayableActivityItem[]; total: number }> {
  const q = new URLSearchParams();
  if (params?.take != null) q.set("take", String(params.take));
  if (params?.skip != null) q.set("skip", String(params.skip));
  if (params?.filter && params.filter !== "all") q.set("filter", params.filter);
  const suffix = q.toString() ? `?${q.toString()}` : "";
  return apiRequest(apiPath(`/api/me/employee-connect/payables${suffix}`), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function createEmployeeConnectAccountLink(): Promise<{ url: string }> {
  clearEmployeeConnectStatusClientCache();
  return apiRequest(apiPath("/api/me/employee-connect/account-link"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({}),
  });
}

export async function createEmployeeConnectLoginLink(): Promise<{ url: string }> {
  clearEmployeeConnectStatusClientCache();
  return apiRequest(apiPath("/api/me/employee-connect/login-link"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({}),
  });
}

export async function reactivateEmployeeReceiving(): Promise<EmployeeSelfProfile & { receivingPaused: boolean }> {
  return apiRequest(apiPath("/api/employees/me/reactivate-receiving"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({}),
  });
}

export type EmployeeInstantPayoutEligibility = InstantPayoutEligibility & {
  minPayoutCents: number;
  stakeholderMinCents: number;
  stripeMinCents: number;
  feeSource: "stripe_platform_pricing" | "unknown";
};

/**
 * Live balances and Instant eligibility from Stripe. `deferReleases`: return as soon as the balances are
 * read; release dates then come from getEmployeePendingReleases (they never delay the balances).
 */
export async function getEmployeeInstantPayoutEligibility(opts?: {
  deferReleases?: boolean;
  signal?: AbortSignal;
}): Promise<EmployeeInstantPayoutEligibility> {
  const q = opts?.deferReleases ? "?releases=defer" : "";
  return apiRequest(apiPath(`/api/me/employee-connect/instant-payout${q}`), {
    headers: getHeaders(),
    credentials: "include",
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });
}

/** Release dates for the employee's pending balance (display only), read separately from the balances. */
export type EmployeePendingReleases = {
  balancesRetrieved: boolean;
  currency: string;
  pendingCents: number;
  pendingReleases: PendingRelease[] | null;
  pendingReleasesComplete: boolean;
};

export async function getEmployeePendingReleases(opts?: { signal?: AbortSignal }): Promise<EmployeePendingReleases> {
  return apiRequest(apiPath("/api/me/employee-connect/pending-releases"), {
    headers: getHeaders(),
    credentials: "include",
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });
}

export async function createEmployeeInstantPayout(
  idempotencyKey: string,
  termsVersion: string,
): Promise<{
  payout: {
    requestId: string;
    amountCents: number;
    currency: string;
    status: string;
    method: "instant";
  };
  eligibility: EmployeeInstantPayoutEligibility;
}> {
  return apiRequest(apiPath("/api/me/employee-connect/instant-payout"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({ idempotencyKey, termsVersion }),
  });
}

export type EmployeeStripeBankPayoutItem = {
  stripePayoutId?: string | null;
  createdAt: string;
  arrivalDate?: string | null;
  amountCents: number;
  currency: string;
  status: string;
  method: "instant" | "standard" | "unknown";
  destinationLast4?: string | null;
  payoutType?: string | null;
  failureCode?: string | null;
  failureMessage?: string | null;
  initiationKind?: "caretip_scheduled" | "caretip_instant" | null;
};

export async function listEmployeeStripeBankPayouts(params?: {
  take?: number;
}): Promise<{
  items: EmployeeStripeBankPayoutItem[];
  stripeReadable: boolean;
  bankPayoutSchedule: string | null;
  /** R11: "mirror" (webhook-synced history) or "stripe" (live fallback). Absent on older APIs. */
  source?: "mirror" | "stripe";
  fallbackReason?: string;
  /** Most recent change to a listed mirror row (ISO). */
  mirrorUpdatedAt?: string | null;
}> {
  const q = params?.take != null ? `?take=${encodeURIComponent(String(params.take))}` : "";
  return apiRequest(apiPath(`/api/me/employee-connect/stripe-payouts${q}`), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export type EmployeeAnalyticsPeriod = "today" | "week" | "month" | "year" | "all";

export type EmployeeAnalyticsReconciliationStatus =
  | "MATCHED"
  | "CARETIP_PENDING"
  | "STRIPE_TRANSFER_MISSING"
  | "STRIPE_VERIFICATION_INCOMPLETE"
  | "AMOUNT_MISMATCH"
  | "DESTINATION_MISMATCH"
  | "DUPLICATE_TRANSFER";

export type EmployeeAnalyticsBundle = {
  period: EmployeeAnalyticsPeriod;
  periodStart: string;
  periodEnd: string;
  periodBasis: string;
  businessTimezone: string;
  metrics: {
    scope: "period";
    grossTipsEur: number;
    employeeEarningsEur: number;
    totalSupporters: number;
    caretipFeesFromPayablesEur: number | null;
    feesExact: boolean;
    tipCount: number;
    averageTipEur: number;
    largestTipEur: number;
  };
  lifetimeMetrics: {
    grossTipsEur: number;
    employeeEarningsEur: number;
    paidToStripeEur: number;
    pendingReleaseEur: number;
    totalSupporters: number;
    prePayableGrossTipsEur: number;
  };
  tipRecords: Array<{
    id: string;
    createdAt: string;
    receiptNumber: string | null;
    grossEur: number;
    platformFeeEur: number | null;
    employeeEarningsEur: number | null;
    routingMode: string | null;
    chargeModel: string | null;
    payoutStatus: string;
    payoutStatusLabel: string;
    hasPayable: boolean;
  }>;
  chartSeries: Array<{ label: string; grossEur: number; earningsEur: number }>;
  reconciliation: {
    rows: Array<{
      payableId: string;
      transactionId: string;
      status: EmployeeAnalyticsReconciliationStatus;
      caretipPayableCents: number;
      caretipTransferredCents: number;
      caretipRemainingCents: number;
      caretipStatus: string;
      stripeTransferId: string | null;
      stripeTransferAmountCents: number | null;
      stripeTransferCreatedAt: string | null;
      stripeDestination: string | null;
      employeeStripeAccountId: string | null;
    }>;
    needsAttention: boolean;
    stripeReadable: boolean;
    complete: boolean;
    examinedPayableCount: number;
    totalPayableCount: number;
    payablesTruncated: boolean;
    transfersHasMore: boolean;
    checkedAt: string;
  };
  stripe: {
    readable: boolean;
    availableCents: number | null;
    pendingCents: number | null;
    /** Stripe available_on per day for pendingCents; null when Stripe could not be read. */
    pendingReleases?: PendingRelease[] | null;
    pendingReleasesComplete?: boolean;
    /** True when release dates were deferred to getEmployeePendingReleases (funds are pending). */
    pendingReleasesDeferred?: boolean;
    instantAvailableCents: number | null;
    currency: string | null;
    transfers: Array<{
      id: string;
      createdAt: string;
      amountCents: number;
      currency: string;
      destination: string | null;
      caretipPayableId: string | null;
      reversed: boolean;
    }>;
    bankPayouts: { items: EmployeeStripeBankPayoutItem[]; stripeReadable: boolean };
  };
};

/** Database-only analytics (KPIs, chart, tip records); Stripe parts come from getEmployeeAnalyticsStripe. */
export type EmployeeAnalyticsCoreBundle = Omit<EmployeeAnalyticsBundle, "reconciliation" | "stripe"> & {
  reconciliation: null;
  stripe: null;
  stripeSections: "separate";
};

export type EmployeeAnalyticsStripeSections = Pick<EmployeeAnalyticsBundle, "reconciliation" | "stripe">;

export async function getEmployeeAnalyticsCore(
  period: EmployeeAnalyticsPeriod = "month",
  opts?: { signal?: AbortSignal },
): Promise<EmployeeAnalyticsCoreBundle> {
  const q = new URLSearchParams({ period, sections: "db" });
  return apiRequest(apiPath(`/api/me/employee-connect/analytics?${q.toString()}`), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });
}

/** Reconciliation + Stripe balances, transfers and bank payouts. Independent of the analytics period. */
export async function getEmployeeAnalyticsStripe(opts?: {
  deferReleases?: boolean;
  signal?: AbortSignal;
}): Promise<EmployeeAnalyticsStripeSections> {
  const q = opts?.deferReleases ? "?releases=defer" : "";
  return apiRequest(apiPath(`/api/me/employee-connect/analytics/stripe${q}`), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });
}

/** Transfer reconciliation only (what the pending-transfer poll needs). */
export async function getEmployeeTransferStatus(opts?: {
  signal?: AbortSignal;
}): Promise<Pick<EmployeeAnalyticsBundle, "reconciliation">> {
  return apiRequest(apiPath("/api/me/employee-connect/analytics/transfer-status"), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });
}

export async function getEmployeeAnalytics(
  period: EmployeeAnalyticsPeriod = "month",
  opts?: { signal?: AbortSignal },
): Promise<EmployeeAnalyticsBundle> {
  const q = new URLSearchParams({ period });
  return apiRequest(apiPath(`/api/me/employee-connect/analytics?${q.toString()}`), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });
}

export type InstantPayoutReason =
  | "not_connected"
  | "stripe_not_configured"
  | "business_closed"
  | "payouts_disabled"
  | "country_unsupported"
  | "no_instant_destination"
  | "zero_balance"
  | "below_minimum"
  | "eligible";

export type InstantPayoutTermsRequirement = {
  documentType: "terms_conditions";
  version: string;
  language: string;
  path: "/terms";
  context: "instant_payout_employee" | "instant_payout_business";
};

export type PendingRelease = {
  /** ISO timestamp: start of the Stripe settlement day (UTC). */
  availableOn: string;
  amountCents: number;
};

export type InstantPayoutEligibility = {
  connected: boolean;
  eligible: boolean;
  reason: InstantPayoutReason;
  payoutsEnabled: boolean;
  currency: string | null;
  instantAvailableGrossCents: number;
  instantAvailableNetCents: number;
  availableCents: number;
  pendingCents: number;
  /** False when Stripe Balance was not retrieved — do not treat cents as €0.00. */
  balancesRetrieved?: boolean;
  /** When pending funds become available (Stripe available_on), oldest first. Null if unreadable. */
  pendingReleases?: PendingRelease[] | null;
  /** True when pendingReleases add up to pendingCents. */
  pendingReleasesComplete?: boolean;
  /** True when the request deferred release dates (read them with getEmployeePendingReleases). */
  pendingReleasesDeferred?: boolean;
  platformFeeCents: number;
  feeConfigured: boolean;
  targetTotalFeeBps: number;
  displayedFeeBps: number | null;
  destinationLast4: string | null;
  destinationKind: "card" | "bank_account" | null;
  canOpenExpressDashboard: boolean;
  terms?: InstantPayoutTermsRequirement;
};

export type BusinessBankPayoutSchedule =
  | "daily"
  | "every_3_days"
  | "weekly"
  | "monthly"
  | "manual";

export type SettlementDelayReadSource = "balance_settings" | "accounts_v1_fallback" | "unavailable";

export type SettlementDelayRead = {
  source: SettlementDelayReadSource;
  delayDays: number | null;
  delayDaysOverride: number | null;
  effectiveDelayDays: number | null;
};

export type ConnectPayoutPolicyApplyResponse = {
  schedule: {
    status: string;
    message: string;
    expectedStripeInterval: string;
    verifiedStripeInterval: string | null;
    scheduleDrift: boolean;
  };
  settlement: {
    status: string;
    message: string;
    stripeSupportMayBeRequired: boolean;
  } | null;
  policyComplete: boolean;
};

export type BusinessBankPayoutScheduleResponse = {
  schedule: BusinessBankPayoutSchedule;
  nextScheduledPayoutAt: string | null;
  careTipControlled: boolean;
  stripeScheduleInterval: string | null;
  scheduleDrift: boolean;
  settlement: SettlementDelayRead;
  /** Present after PATCH; null on GET. */
  lastPolicyApply: ConnectPayoutPolicyApplyResponse | null;
  /** @deprecated Use settlement.effectiveDelayDays */
  effectiveSettlementDelayDays: number | null;
};

export async function getBusinessBankPayoutSchedule(): Promise<BusinessBankPayoutScheduleResponse> {
  return apiRequest(apiPath("/api/me/connect/bank-payout-schedule"), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function patchBusinessBankPayoutSchedule(
  schedule: BusinessBankPayoutSchedule,
): Promise<BusinessBankPayoutScheduleResponse> {
  return apiRequest(apiPath("/api/me/connect/bank-payout-schedule"), {
    method: "PATCH",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({ schedule }),
  });
}

export type EmployeeBankPayoutSchedule = BusinessBankPayoutSchedule;

export type EmployeeBankPayoutScheduleResponse = BusinessBankPayoutScheduleResponse & {
  /** Employer business IANA timezone for the stored next-payout instant. */
  businessTimezone: string | null;
};

export async function getEmployeeBankPayoutSchedule(): Promise<EmployeeBankPayoutScheduleResponse> {
  return apiRequest(apiPath("/api/me/employee-connect/bank-payout-schedule"), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function patchEmployeeBankPayoutSchedule(
  schedule: EmployeeBankPayoutSchedule,
): Promise<EmployeeBankPayoutScheduleResponse> {
  return apiRequest(apiPath("/api/me/employee-connect/bank-payout-schedule"), {
    method: "PATCH",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({ schedule }),
  });
}

export async function getInstantPayoutEligibility(): Promise<InstantPayoutEligibility> {
  return apiRequest(apiPath("/api/me/connect/instant-payout"), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function createInstantPayout(
  idempotencyKey: string,
  termsVersion: string,
): Promise<{
  payout: ConnectPayout;
  eligibility: InstantPayoutEligibility;
}> {
  return apiRequest(apiPath("/api/me/connect/instant-payout"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({ idempotencyKey, termsVersion }),
  });
}

export type ConnectPayoutStatus =
  | "pending"
  | "in_transit"
  | "paid"
  | "failed"
  | "canceled"
  | "unknown";

export type ConnectPayoutReconciliationStatus =
  | "pending"
  | "in_progress"
  | "complete"
  | "partial"
  | "failed"
  | "stripe_observed"
  | "ledger";

export type ConnectPayoutBalanceLine = {
  reportingCategory: string | null;
  type: string;
  amountCents: number;
  feeCents: number;
  netCents: number;
  amountEur: number;
  netEur: number;
  currency: string;
};

export type ConnectPayout = {
  id: string;
  stripePayoutId: string;
  amountCents: number;
  amountEur: number;
  currency: string;
  status: ConnectPayoutStatus;
  arrivalDate: string | null;
  method: string | null;
  payoutType: string | null;
  description: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  createdAt: string;
  stripeCreatedAt: string;
  paidAt: string | null;
  failedAt: string | null;
  /** Set when the bank returned this paid payout; status stays "paid" for history. */
  returnedAt?: string | null;
  returnFailureCode?: string | null;
  canceledAt: string | null;
  reconciliationStatus: ConnectPayoutReconciliationStatus;
  reconciliationLastError?: string | null;
  balanceLineCount: number;
  balanceLines?: ConnectPayoutBalanceLine[];
  applicationFeeAmountCents?: number | null;
  stripeApplicationFeeId?: string | null;
  instantRequestAmountCents?: number | null;
  destinationLast4?: string | null;
  initiationKind?: "caretip_scheduled" | "caretip_instant" | null;
  bankPayoutSchedule?: string | null;
};

export type PlatformConnectPayout = ConnectPayout & {
  businessId: string;
  businessName: string;
  stripeAccountSuffix: string;
  stripeDashboardAccountUrl?: string | null;
  stripeDashboardPayoutUrl?: string | null;
  recipientKind?: "business" | "employee";
  activityKind?: "business_payout" | "employee_payout" | "caretip_transfer";
  movementKind?: "bank_payout" | "instant_payout" | "caretip_transfer";
  employeeId?: string | null;
  employeeName?: string | null;
  recipientName?: string;
  source?: "stripe" | "caretip";
  stripeObjectId?: string | null;
  stripeObjectKind?: "payout" | "transfer" | null;
  routingMode?: string | null;
  chargeModel?: string | null;
  payableStatus?: string | null;
  reversedCents?: number | null;
  refundedCents?: number | null;
  grossCents?: number | null;
  transferredCents?: number | null;
  canRetryReconciliation?: boolean;
};

export async function listMyConnectPayouts(params?: {
  take?: number;
  skip?: number;
  q?: string;
  status?: string;
  method?: string;
}): Promise<{ items: ConnectPayout[]; total: number }> {
  const sp = new URLSearchParams();
  if (params?.take != null) sp.set("take", String(params.take));
  if (params?.skip != null) sp.set("skip", String(params.skip));
  if (params?.q) sp.set("q", params.q);
  if (params?.status) sp.set("status", params.status);
  if (params?.method) sp.set("method", params.method);
  const qs = sp.toString();
  return apiRequest<{ items: ConnectPayout[]; total: number }>(
    apiPath(`/api/me/connect/payouts${qs ? `?${qs}` : ""}`),
    { method: "GET", headers: getHeaders(), credentials: "include" },
  );
}

export type BusinessFinancialPeriod = "today" | "week" | "month" | "year" | "all";

export type BusinessFinancialSummaryBundle = {
  period: BusinessFinancialPeriod;
  periodBasis: string;
  lifetime: {
    /** Gross successful tips. */
    totalCustomerTipsEur: number;
    /** Stripe-confirmed refunds / lost disputes for those tips (server-calculated). */
    refundedEur?: number;
    disputesLostEur?: number;
    /** Gross minus refunds and lost disputes (server-calculated). */
    netCustomerTipsEur?: number;
    tipCount: number;
    employeeDistributionObligationEur: number;
    employeeDistributionObligationRowCount: number;
    directToEmployeeGrossTipsEur: number;
    businessDistributionGrossTipsEur: number;
    caretipFeesEur: number | null;
    feesExact: boolean;
  };
  periodMetrics: BusinessFinancialSummaryBundle["lifetime"];
  routing: {
    mode: EmployeeTipPayoutMode;
    heldPlatformCents: number;
    heldPlatformRowCount: number;
    heldBusinessCents: number;
    heldBusinessRowCount: number;
  };
  stripe: {
    readable: boolean;
    connected: boolean;
    availableCents: number | null;
    pendingCents: number | null;
    currency: string | null;
  };
  payouts: {
    /** Paid and not returned by the bank (server-calculated). */
    completedAmountCents: number;
    /** Paid payouts the bank returned; already excluded from completedAmountCents. */
    returnedAmountCents?: number;
    pendingAmountCents: number;
    currency: string;
    mixedCurrency: boolean;
  };
  reconciliation?: {
    rows: Array<{
      payableId: string;
      transactionId: string;
      status: string;
      routingMode: string;
      caretipGrossCents: number;
      caretipRemainingCents: number;
      caretipStatus: string;
      stripeChargeId: string | null;
      stripePaymentIntentId: string | null;
      stripeTransferId?: string | null;
    }>;
    needsAttention: boolean;
    stripeReadable: boolean;
    complete?: boolean;
    examinedPayableCount?: number;
    totalPayableCount?: number;
    payablesTruncated?: boolean;
    stripeExamination?: {
      chargesExamined: number;
      chargesHasMore: boolean;
      transferDestinationsExamined: number;
      transfersHasMore: boolean;
    };
  };
};

export type BusinessFinancialSummaryRequestOpts = {
  section?: "ledger" | "connect" | "reconciliation";
  includeReconciliation?: boolean;
};

const businessFinancialSummaryInflight = new Map<string, Promise<BusinessFinancialSummaryBundle>>();

function businessFinancialSummaryCacheKey(
  period: BusinessFinancialPeriod,
  opts?: BusinessFinancialSummaryRequestOpts,
): string {
  const section = opts?.section ?? "full";
  const recon = opts?.includeReconciliation ? "1" : "0";
  return `business-financial-summary:${period}:${section}:${recon}`;
}

export async function getBusinessFinancialSummary(
  period: BusinessFinancialPeriod = "all",
  opts?: BusinessFinancialSummaryRequestOpts,
): Promise<BusinessFinancialSummaryBundle> {
  const q = new URLSearchParams({ period });
  if (opts?.section) q.set("section", opts.section);
  if (opts?.includeReconciliation) q.set("includeReconciliation", "true");
  const cacheKey = businessFinancialSummaryCacheKey(period, opts);
  const inflight = businessFinancialSummaryInflight.get(cacheKey);
  if (inflight) return inflight;

  const promise = apiRequest<BusinessFinancialSummaryBundle>(
    apiPath(`/api/me/connect/financial-summary?${q.toString()}`),
    {
      method: "GET",
      headers: getHeaders(),
      credentials: "include",
    },
  ).finally(() => {
    if (businessFinancialSummaryInflight.get(cacheKey) === promise) {
      businessFinancialSummaryInflight.delete(cacheKey);
    }
  });
  businessFinancialSummaryInflight.set(cacheKey, promise);
  return promise;
}

export type BusinessConnectPayoutSummary = {
  currency: string;
  mixedCurrency: boolean;
  totalCount: number;
  pendingCount: number;
  pendingAmountCents: number;
  inTransitCount: number;
  completedCount: number;
  completedAmountCents: number;
  failedCount: number;
  failedAmountCents: number;
  canceledCount: number;
  totalAmountSentCents: number;
  returnedCount?: number;
  returnedAmountCents?: number;
};

export async function getMyConnectPayoutSummary(): Promise<BusinessConnectPayoutSummary> {
  return apiRequest<BusinessConnectPayoutSummary>(apiPath("/api/me/connect/payouts/summary"), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

export type EmployeeTipRoutingOverview = {
  mode: EmployeeTipPayoutMode;
  heldPlatformCents: number;
  heldRowCount: number;
  heldBusinessCents?: number;
  heldBusinessRowCount?: number;
  agedHeldBusinessRowCount?: number;
  agedHeldBusinessCents?: number;
  anomalyPlatformHoldRowCount?: number;
};

export type BusinessDistributionObligationRow = {
  id: string;
  employeeId: string | null;
  employeeName: string | null;
  createdAt: string;
  grossCents: number;
  platformFeeCents: number;
  payableCents: number;
  refundedCents: number;
  disputedOpenCents: number;
  disputedLostCents: number;
  remainingPayableCents: number;
  status: string;
  chargeModel: string;
  isAged: boolean;
};

export async function getBusinessDistributionObligations(params?: {
  take?: number;
  skip?: number;
}): Promise<{ items: BusinessDistributionObligationRow[]; total: number }> {
  const qs = new URLSearchParams();
  if (params?.take != null) qs.set("take", String(params.take));
  if (params?.skip != null) qs.set("skip", String(params.skip));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return apiRequest(apiPath(`/api/me/connect/business-distribution-obligations${suffix}`), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function getEmployeeTipRoutingOverview(): Promise<EmployeeTipRoutingOverview> {
  return apiRequest<EmployeeTipRoutingOverview>(apiPath("/api/me/connect/employee-tip-routing-overview"), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

export type TipDistributionEmployeeRow = {
  employeeId: string | null;
  employeeName: string | null;
  grossCents: number;
  platformFeeCents: number;
  netEntitlementCents: number;
  distributedCents: number;
  remainingCents: number;
  tipCount: number;
  overDistributedCents: number;
  /** Withheld from remainingCents until Stripe verifies a refund split (review M3). */
  heldUnverifiedCents?: number;
  unverifiedTipCount?: number;
};

export type TipDistributionSummary = {
  routingMode: EmployeeTipPayoutMode;
  totalToDistributeCents: number;
  /** Excluded from totalToDistributeCents pending Stripe reconciliation of refund splits (review M3). */
  heldUnverifiedCents?: number;
  unverifiedTipCount?: number;
  employeesAwaitingCount: number;
  lastDistributionAt: string | null;
  lastDistributionActorName: string | null;
  sinceLastDistribution: {
    tipCount: number;
    grossCents: number;
    platformFeeCents: number;
    netCents: number;
  } | null;
};

export type TipDistributionBatchListRow = {
  id: string;
  completedAt: string;
  totalAmountCents: number;
  employeeCount: number;
  paymentReference: string | null;
  actorName: string | null;
};

export type TipDistributionBatchDetail = {
  id: string;
  completedAt: string;
  totalAmountCents: number;
  employeeCount: number;
  paymentReference: string | null;
  notes: string | null;
  actorName: string | null;
  items: Array<{
    id: string;
    employeeId: string | null;
    employeeName: string | null;
    amountCents: number;
    paymentReference: string | null;
    allocations: Array<{
      payableId: string;
      amountCents: number;
      transactionId: string;
    }>;
  }>;
};

export async function getTipDistributionSummary(): Promise<TipDistributionSummary> {
  return apiRequest<TipDistributionSummary>(apiPath("/api/me/connect/tip-distribution/summary"), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function getTipDistributionEmployees(): Promise<{ items: TipDistributionEmployeeRow[] }> {
  return apiRequest<{ items: TipDistributionEmployeeRow[] }>(
    apiPath("/api/me/connect/tip-distribution/employees"),
    { method: "GET", headers: getHeaders(), credentials: "include" },
  );
}

export async function getTipDistributionHistory(params?: {
  take?: number;
  skip?: number;
}): Promise<{ items: TipDistributionBatchListRow[]; total: number }> {
  const qs = new URLSearchParams();
  if (params?.take != null) qs.set("take", String(params.take));
  if (params?.skip != null) qs.set("skip", String(params.skip));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return apiRequest(apiPath(`/api/me/connect/tip-distribution/history${suffix}`), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function getTipDistributionBatch(id: string): Promise<TipDistributionBatchDetail> {
  return apiRequest<TipDistributionBatchDetail>(
    apiPath(`/api/me/connect/tip-distribution/batches/${encodeURIComponent(id)}`),
    { method: "GET", headers: getHeaders(), credentials: "include" },
  );
}

export async function createTipDistributionBatch(body: {
  idempotencyKey: string;
  paymentReference?: string;
  notes?: string;
  items: Array<{ employeeId: string; amountCents: number; paymentReference?: string }>;
}): Promise<TipDistributionBatchDetail> {
  return apiRequest<TipDistributionBatchDetail>(apiPath("/api/me/connect/tip-distribution/batches"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify(body),
  });
}

export async function getMyConnectPayout(id: string): Promise<ConnectPayout> {
  return apiRequest<ConnectPayout>(apiPath(`/api/me/connect/payouts/${encodeURIComponent(id)}`), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function fetchPlatformConnectPayout(id: string): Promise<PlatformConnectPayout> {
  return apiRequest<PlatformConnectPayout>(
    apiPath(`/api/platform/connect-payouts/${encodeURIComponent(id)}`),
    { method: "GET", headers: getHeaders(), credentials: "include" },
  );
}

export async function fetchPlatformConnectPayouts(params: {
  q?: string;
  take?: number;
  skip?: number;
  status?: string;
  reconciliationStatus?: string;
  currency?: string;
  method?: string;
  createdFrom?: string;
  createdTo?: string;
  businessId?: string;
  recipient?: string;
  movement?: string;
}): Promise<{ items: PlatformConnectPayout[]; total: number }> {
  const sp = new URLSearchParams();
  if (params.q) sp.set("q", params.q);
  if (params.status) sp.set("status", params.status);
  if (params.reconciliationStatus) sp.set("reconciliationStatus", params.reconciliationStatus);
  if (params.currency) sp.set("currency", params.currency);
  if (params.method) sp.set("method", params.method);
  if (params.createdFrom) sp.set("createdFrom", params.createdFrom);
  if (params.createdTo) sp.set("createdTo", params.createdTo);
  if (params.businessId) sp.set("businessId", params.businessId);
  if (params.recipient) sp.set("recipient", params.recipient);
  if (params.movement) sp.set("movement", params.movement);
  if (params.take != null) sp.set("take", String(params.take));
  if (params.skip != null) sp.set("skip", String(params.skip));
  const qs = sp.toString();
  return apiRequest(apiPath(`/api/platform/connect-payouts${qs ? `?${qs}` : ""}`), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function retryPlatformConnectPayoutReconciliation(
  id: string,
): Promise<{ ok: boolean; status: ConnectPayoutReconciliationStatus; reason: string }> {
  return apiRequest(
    apiPath(`/api/platform/connect-payout-reconciliation/${encodeURIComponent(id)}/retry`),
    { method: "POST", headers: getHeaders(), credentials: "include" },
  );
}

export async function createBillingCheckoutSession(params: {
  planKey: SubscriptionPlanKey;
  billingCycle?: SubscriptionBillingCycle;
  includeTrial?: boolean;
  /** billing = dashboard upgrade (default); onboarding = pricing → signup flow */
  checkoutFlow?: "billing" | "onboarding";
  /** Required when the merchant has not yet recorded B2B legal acceptance. */
  merchantLegalAccepted?: boolean;
}): Promise<{ sessionId: string; url: string | null }> {
  return apiRequest(apiPath("/api/me/billing/checkout"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify(params),
  });
}

export async function fetchMerchantLegalAcceptanceStatus(): Promise<{
  accepted: boolean;
  documents: {
    termsPath: string;
    privacyPath: string;
    dpaPath: string;
    plvPath: string;
    termsVersion: string;
    privacyVersion: string;
    dpaContentSha256: string;
    plvContentSha256: string;
    plvValidFrom: string;
  };
}> {
  return apiRequest(apiPath("/api/legal/merchant-acceptance-status"), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

export type BillingSyncStatus = {
  synced: boolean;
  status: SubscriptionStatus | "none" | null;
  planKey: SubscriptionPlanKey | null;
  subscriptionTier: SubscriptionPlanKey | null;
  isTrial: boolean;
  hasStripeBilling: boolean;
};

export async function fetchBillingSyncStatus(
  expectedPlan?: SubscriptionPlanKey,
  checkoutSessionId?: string | null,
): Promise<BillingSyncStatus> {
  const params = new URLSearchParams();
  if (expectedPlan) params.set("expectedPlan", expectedPlan);
  const sessionId = checkoutSessionId?.trim();
  if (sessionId) params.set("session_id", sessionId);
  const qs = params.toString() ? `?${params.toString()}` : "";
  return apiRequest<BillingSyncStatus>(apiPath(`/api/me/billing/sync-status${qs}`), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function createBillingPortalSession(opts?: {
  flow?: "default" | "payment_methods";
}): Promise<{ url: string }> {
  const body =
    opts?.flow === "payment_methods" ? { flow: "payment_methods" as const } : {};
  return apiRequest(apiPath("/api/me/billing/portal"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify(body),
  });
}

/** Mobile app → web billing session handoff (one-time token redeem). */
export type MobileWebHandoffConsumeResponse = AuthResponse & {
  destinationPath: string;
  purpose: string;
};

export async function consumeMobileWebHandoff(
  token: string,
): Promise<MobileWebHandoffConsumeResponse> {
  return apiRequest<MobileWebHandoffConsumeResponse>(
    apiPath("/api/auth/mobile-web-handoff/consume"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: token.trim() }),
      credentials: "include",
    },
  );
}

export type FacebookOAuthMfaHandoffResponse = {
  mfaRequired: true;
  mfaSetupRequired?: boolean;
  pendingMfaToken: string;
};

export async function consumeFacebookOAuthMfaHandoff(
  token: string,
): Promise<FacebookOAuthMfaHandoffResponse> {
  return apiRequest<FacebookOAuthMfaHandoffResponse>(apiPath("/api/auth/facebook/complete"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({ token: token.trim() }),
  });
}

export async function scheduleBillingCancelAtPeriodEnd(): Promise<{
  status: string;
  cancelAtPeriodEnd: boolean;
  cancellationEffective: string | null;
}> {
  return apiRequest(apiPath("/api/me/billing/cancel"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({ atPeriodEnd: true }),
  });
}

export type InboxNotification = {
  id: string;
  type: string;
  title: string;
  message: string;
  metadata: Record<string, unknown>;
  priority: "normal" | "high";
  channels: string[];
  read: boolean;
  readAt: string | null;
  /** Archive folder. Optional: older cached payloads and socket events may omit it. */
  archived?: boolean;
  /** Starred folder. Optional for the same reason. */
  starred?: boolean;
  createdAt: string;
  url: string | null;
};

/** Email-style inbox folders (server default: inbox = not archived). */
export type NotificationFolder = "inbox" | "unread" | "starred" | "archived";

export type NotificationBulkAction = "read" | "unread" | "archive" | "unarchive" | "star" | "unstar" | "delete";

export type NotificationsListResponse = {
  items: InboxNotification[];
  nextCursor: string | null;
  unreadCount: number;
};

const notificationsListInflight = new Map<string, Promise<NotificationsListResponse>>();

export async function fetchMyNotifications(params?: {
  limit?: number;
  cursor?: string;
  unreadOnly?: boolean;
  kind?: "support" | "other";
  q?: string;
  supportStatus?: string;
  /** UI locale for server-side template rendering (`en` | `de`). */
  locale?: "en" | "de";
  /** Omit for the inbox (shares the bell's cache); set for Unread / Starred / Archived. */
  folder?: Exclude<NotificationFolder, "inbox">;
}): Promise<NotificationsListResponse> {
  const q = new URLSearchParams();
  if (params?.limit) q.set("limit", String(params.limit));
  if (params?.cursor) q.set("cursor", params.cursor);
  if (params?.unreadOnly) q.set("unreadOnly", "true");
  if (params?.kind) q.set("kind", params.kind);
  if (params?.q?.trim()) q.set("q", params.q.trim());
  if (params?.supportStatus?.trim()) q.set("supportStatus", params.supportStatus.trim());
  if (params?.locale) q.set("locale", params.locale);
  if (params?.folder) q.set("folder", params.folder);
  const suffix = q.toString() ? `?${q.toString()}` : "";
  const cacheKey = suffix || "default";

  const existing = notificationsListInflight.get(cacheKey);
  if (existing) return existing;

  const promise = (async (): Promise<NotificationsListResponse> => {
    const raw = await apiRequest<
      NotificationsListResponse & { notifications?: InboxNotification[] }
    >(apiPath(`/api/me/notifications${suffix}`), {
      method: "GET",
      headers: getHeaders(),
      credentials: "include",
      caretipSilentErrors: true,
    } as CaretipRequestInit);
    const items = Array.isArray(raw.items)
      ? raw.items
      : Array.isArray(raw.notifications)
        ? raw.notifications
        : [];
    return {
      items,
      nextCursor: raw.nextCursor ?? null,
      unreadCount: typeof raw.unreadCount === "number" ? raw.unreadCount : 0,
    };
  })().finally(() => {
    if (notificationsListInflight.get(cacheKey) === promise) {
      notificationsListInflight.delete(cacheKey);
    }
  });

  notificationsListInflight.set(cacheKey, promise);
  return promise;
}

const UNREAD_COUNT_CACHE_MS = 3_000;
let unreadCountInflight: Promise<{ unreadCount: number }> | null = null;
let unreadCountCache: { at: number; data: { unreadCount: number } } | null = null;

export function invalidateUnreadNotificationCountCache(): void {
  unreadCountCache = null;
}

export async function fetchMyUnreadNotificationCount(): Promise<{ unreadCount: number }> {
  const now = Date.now();
  if (unreadCountCache && now - unreadCountCache.at < UNREAD_COUNT_CACHE_MS) {
    return unreadCountCache.data;
  }
  if (unreadCountInflight) return unreadCountInflight;
  const promise = apiRequest<{ unreadCount: number }>(apiPath("/api/me/notifications/unread-count"), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
    caretipSilentErrors: true,
  } as CaretipRequestInit)
    .then((data) => {
      unreadCountCache = { at: Date.now(), data };
      return data;
    })
    .finally(() => {
      if (unreadCountInflight === promise) unreadCountInflight = null;
    });
  unreadCountInflight = promise;
  return promise;
}

export async function markNotificationReadApi(
  id: string,
  locale?: "en" | "de",
): Promise<{ notification: InboxNotification; unreadCount: number }> {
  const suffix = locale ? `?locale=${locale}` : "";
  const res = await apiRequest<{ notification: InboxNotification; unreadCount: number }>(
    apiPath(`/api/me/notifications/${encodeURIComponent(id)}/read${suffix}`),
    {
      method: "PATCH",
      headers: getHeaders(),
      credentials: "include",
    },
  );
  invalidateUnreadNotificationCountCache();
  return res;
}

export async function markAllNotificationsReadApi(): Promise<{ updated: number; unreadCount: number }> {
  const res = await apiRequest<{ updated: number; unreadCount: number }>(
    apiPath("/api/me/notifications/read-all"),
    {
      method: "POST",
      headers: getHeaders(),
      credentials: "include",
    },
  );
  invalidateUnreadNotificationCountCache();
  return res;
}

export type SetupPromptKind =
  | "stripe_connect"
  | "missing_employee_qr"
  | "onboarding_verification"
  | "profile_photo";

export type SetupPromptEvaluateItem = {
  kind: SetupPromptKind;
  conditionActive: boolean;
  conditionVersion: string;
};

export type SetupPromptVisibilityResult = {
  kind: SetupPromptKind;
  show: boolean;
  status: string;
  remindAt: string | null;
};

export async function evaluateSetupPromptsApi(
  items: SetupPromptEvaluateItem[],
): Promise<SetupPromptVisibilityResult[]> {
  const res = await apiRequest<{ results: SetupPromptVisibilityResult[] }>(
    apiPath("/api/me/notifications/setup/evaluate"),
    {
      method: "POST",
      headers: getHeaders(),
      credentials: "include",
      body: JSON.stringify({ items }),
      caretipSilentErrors: true,
    } as CaretipRequestInit,
  );
  return Array.isArray(res.results) ? res.results : [];
}

export async function dismissSetupPromptApi(
  kind: SetupPromptKind,
  conditionVersion: string,
): Promise<SetupPromptVisibilityResult> {
  const res = await apiRequest<{ result: SetupPromptVisibilityResult }>(
    apiPath("/api/me/notifications/setup/dismiss"),
    {
      method: "POST",
      headers: getHeaders(),
      credentials: "include",
      body: JSON.stringify({ kind, conditionVersion }),
    },
  );
  return res.result;
}

export async function actionSetupPromptApi(
  kind: SetupPromptKind,
  conditionVersion: string,
): Promise<SetupPromptVisibilityResult> {
  const res = await apiRequest<{ result: SetupPromptVisibilityResult }>(
    apiPath("/api/me/notifications/setup/actioned"),
    {
      method: "POST",
      headers: getHeaders(),
      credentials: "include",
      body: JSON.stringify({ kind, conditionVersion }),
    },
  );
  return res.result;
}


export async function deleteNotificationApi(id: string): Promise<{ success: boolean; unreadCount: number }> {
  const res = await apiRequest<{ success: boolean; unreadCount: number }>(
    apiPath(`/api/me/notifications/${encodeURIComponent(id)}`),
    {
      method: "DELETE",
      headers: getHeaders(),
      credentials: "include",
    },
  );
  invalidateUnreadNotificationCountCache();
  return res;
}

/** Email-style inbox actions on up to 100 of the user's notifications. */
export async function bulkNotificationsApi(
  ids: string[],
  action: NotificationBulkAction,
): Promise<{ updated: number; unreadCount: number }> {
  const res = await apiRequest<{ updated: number; unreadCount: number }>(apiPath("/api/me/notifications/bulk"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({ ids, action }),
  });
  invalidateUnreadNotificationCountCache();
  return res;
}

export type SupportTicketCategory =
  | "technical"
  | "billing"
  | "kyc"
  | "feature_request"
  | "general";

export type SupportTicketStatus = "OPEN" | "PENDING" | "RESOLVED" | "CLOSED";

export type SupportTicketSummary = {
  id: string;
  ticketNumber: string;
  businessId: string;
  businessName: string;
  subject: string;
  category: SupportTicketCategory;
  status: SupportTicketStatus;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  messageCount: number;
  lastMessagePreview: string | null;
};

export type SupportTicketMessage = {
  id: string;
  authorUserId: string;
  authorRole: "business" | "admin";
  body: string;
  createdAt: string;
};

export type SupportTicketDetail = SupportTicketSummary & {
  messages: SupportTicketMessage[];
};

export async function createBusinessSupportTicket(input: {
  subject: string;
  category: SupportTicketCategory;
  message: string;
}): Promise<{ ticket: SupportTicketDetail }> {
  return apiRequest(apiPath("/api/business/support/tickets"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify(input),
  });
}

export async function fetchBusinessSupportTickets(params?: {
  status?: SupportTicketStatus;
  search?: string;
}): Promise<{ tickets: SupportTicketSummary[] }> {
  const q = new URLSearchParams();
  if (params?.status) q.set("status", params.status);
  if (params?.search?.trim()) q.set("search", params.search.trim());
  const suffix = q.toString() ? `?${q.toString()}` : "";
  return apiRequest(apiPath(`/api/business/support/tickets${suffix}`), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function fetchBusinessSupportTicket(
  ticketId: string,
): Promise<{ ticket: SupportTicketDetail }> {
  return apiRequest(apiPath(`/api/business/support/tickets/${encodeURIComponent(ticketId)}`), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function replyBusinessSupportTicket(
  ticketId: string,
  body: string,
): Promise<{ ticket: SupportTicketDetail }> {
  return apiRequest(apiPath(`/api/business/support/tickets/${encodeURIComponent(ticketId)}/messages`), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({ body }),
  });
}

export async function fetchPlatformSupportTickets(params?: {
  status?: SupportTicketStatus;
  category?: SupportTicketCategory;
  search?: string;
}): Promise<{ tickets: SupportTicketSummary[] }> {
  const q = new URLSearchParams();
  if (params?.status) q.set("status", params.status);
  if (params?.category) q.set("category", params.category);
  if (params?.search?.trim()) q.set("search", params.search.trim());
  const suffix = q.toString() ? `?${q.toString()}` : "";
  return apiRequest(apiPath(`/api/platform/support/tickets${suffix}`), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function fetchPlatformSupportTicket(
  ticketId: string,
): Promise<{ ticket: SupportTicketDetail }> {
  return apiRequest(apiPath(`/api/platform/support/tickets/${encodeURIComponent(ticketId)}`), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function replyPlatformSupportTicket(
  ticketId: string,
  body: string,
): Promise<{ ticket: SupportTicketDetail }> {
  return apiRequest(apiPath(`/api/platform/support/tickets/${encodeURIComponent(ticketId)}/messages`), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({ body }),
  });
}

export async function updatePlatformSupportTicketStatus(
  ticketId: string,
  status: SupportTicketStatus,
): Promise<{ ticket: SupportTicketDetail }> {
  return apiRequest(apiPath(`/api/platform/support/tickets/${encodeURIComponent(ticketId)}/status`), {
    method: "PATCH",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({ status }),
  });
}

export const SUPPORT_TICKET_NOTIFICATION_TYPES = [
  "support_ticket_created",
  "support_ticket_reply",
  "support_ticket_status",
] as const;

export function isSupportTicketNotification(type: string): boolean {
  return (SUPPORT_TICKET_NOTIFICATION_TYPES as readonly string[]).includes(type);
}

export type PlatformAnnouncementRow = {
  id: string;
  title: string;
  message: string;
  audience: string;
  priority: string;
  channels: string[];
  url: string | null;
  recipientCount: number;
  createdByEmail: string;
  createdAt: string;
};

export async function fetchPlatformAnnouncements(params: {
  take?: number;
  skip?: number;
}): Promise<{ items: PlatformAnnouncementRow[]; total: number }> {
  const sp = new URLSearchParams();
  if (params.take != null) sp.set("take", String(params.take));
  if (params.skip != null) sp.set("skip", String(params.skip));
  const qs = sp.toString();
  return apiRequest(apiPath(`/api/platform/announcements${qs ? `?${qs}` : ""}`), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function sendPlatformAnnouncementApi(payload: {
  title: string;
  message: string;
  audience: "all" | "managers" | "employees" | "admins";
  url?: string;
  priority?: "normal" | "high";
  channels?: { inApp?: boolean; push?: boolean; email?: boolean };
}): Promise<{ success: boolean; recipientCount: number; announcementId: string; message: string }> {
  return apiRequest(apiPath("/api/platform/announcements"), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify({
      title: payload.title,
      message: payload.message,
      audience: payload.audience,
      url: payload.url,
      priority: payload.priority ?? "normal",
      channels: {
        inApp: payload.channels?.inApp !== false,
        push: payload.channels?.push !== false,
        email: payload.channels?.email === true,
      },
    }),
    credentials: "include",
  });
}

export async function getTwoFactorStatus(): Promise<{ enabled: boolean }> {
  return apiRequest(apiPath("/api/auth/2fa/status"), {
    method: "GET",
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function setupTwoFactor(): Promise<{ otpauthUrl: string; qrDataUrl: string }> {
  return apiRequest(apiPath("/api/auth/2fa/setup"), {
    method: "POST",
    headers: getHeaders(),
    body: EMPTY_JSON_BODY,
    credentials: "include",
  });
}

export async function enableTwoFactor(code: string): Promise<{ enabled: boolean }> {
  return apiRequest(apiPath("/api/auth/2fa/enable"), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify({ code }),
    credentials: "include",
  });
}

export async function disableTwoFactor(code: string): Promise<{ enabled: boolean }> {
  return apiRequest(apiPath("/api/auth/2fa/disable"), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify({ code }),
    credentials: "include",
  });
}

export async function downloadMyDataExport(): Promise<void> {
  const token = getToken();
  const res = await fetch(apiPath("/api/employees/me/export"), {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: "include",
  });
  if (!res.ok) {
    const ct = res.headers.get("content-type") ?? "";
    let errData: unknown = {};
    if (ct.includes("application/json")) {
      errData = await res.json().catch(() => ({}));
    } else {
      const text = await res.text().catch(() => "");
      errData = text.trim() ? { message: text.trim().slice(0, 300) } : {};
    }
    logClientError("api.downloadMyDataExport", new Error(`HTTP ${res.status}`), {
      status: res.status,
      body: errData,
    });
    throw new Error(toUserFriendlyMessage(new Error("Could not download your data.")));
  }
  const blob = await res.blob();
  const { downloadBlobAsFile } = await import("./downloadBlobAsFile");
  downloadBlobAsFile(blob, `caretip-my-data-${new Date().toISOString().slice(0, 10)}.json`);
}

export async function deleteMyEmployeeAccount(): Promise<void> {
  await apiRequest<void>(apiPath("/api/employees/me"), {
    method: "DELETE",
    headers: getHeaders(),
    credentials: "include",
  });
}

export interface TippingContextResponse {
  locationName: string;
  tableName: string;
  businessId: string;
  locationId: string;
  tableId: string;
  businessName: string;
  businessLogo?: string | null;
  branding?: import("./businessBranding").PublicGuestBranding | null;
}

/** Scan types aligned with backend QR_SCAN_TYPES. */
export type GuestQrScanType =
  | "employee"
  | "employee_legacy_slug"
  | "employee_legacy_id"
  | "business_directory"
  | "business_id"
  | "location"
  | "table_id"
  | "table_slug";

export type RecordGuestQrScanParams = {
  businessId: string;
  scanType: GuestQrScanType;
  employeeId?: string;
  locationId?: string;
  tableId?: string;
  qrSlug?: string;
  entryPath?: string;
  notify?: {
    locationName?: string;
    tableName?: string;
  };
};

export type RecordGuestQrScanResult = {
  inserted: boolean;
  scanId: string | null;
  visitId: string | null;
  visitStatus: string | null;
};

const guestScanRecordedKeys = new Set<string>();

function guestScanClientKey(businessId: string): string {
  return `${getOrCreateQrScanSessionId()}:${businessId}`;
}

/** Phase 3 — sole client entry for durable QR scan analytics (POST /api/qr/scan). */
export async function recordGuestQrScan(
  params: RecordGuestQrScanParams,
): Promise<RecordGuestQrScanResult | null> {
  const clientKey = guestScanClientKey(params.businessId);
  if (guestScanRecordedKeys.has(clientKey)) return null;
  guestScanRecordedKeys.add(clientKey);
  try {
    return await apiRequest<RecordGuestQrScanResult>(apiPath("/api/qr/scan"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...guestQrScanHeaders(),
      },
      body: JSON.stringify(params),
    });
  } catch (e) {
    guestScanRecordedKeys.delete(clientKey);
    logClientError("recordGuestQrScan", e);
    return null;
  }
}

/** Fire-and-forget — never blocks landing UI. */
export function recordGuestQrScanOnce(params: RecordGuestQrScanParams): void {
  void recordGuestQrScan(params);
}

/** Public: resolve table QR slug to venue + business (guest scan). */
export async function getTippingContextByQrSlug(qrSlug: string): Promise<TippingContextResponse> {
  return apiRequest<TippingContextResponse>(
    apiPath(`/api/tipping-context/${encodeURIComponent(qrSlug)}`),
    { method: "GET", headers: guestQrScanHeaders() }
  );
}

/** Public: venue/location QR — team list for the business at this location. */
export interface PublicLocationContextResponse {
  business: { id: string; name: string; slug: string | null; logo?: string | null };
  location: { id: string; name: string; description: string | null };
  employees: BusinessDirectoryEmployee[];
}

export async function getPublicLocationContext(
  locationId: string
): Promise<PublicLocationContextResponse> {
  return apiRequest<PublicLocationContextResponse>(
    apiPath(`/api/tipping-context/location/${encodeURIComponent(locationId)}`),
    { method: "GET", headers: guestQrScanHeaders() }
  );
}

/** Public: table QR by table id — same team list + table/location labels for tip metadata. */
export interface PublicTableContextResponse {
  business: { id: string; name: string; slug: string | null; logo?: string | null };
  location: { id: string; name: string };
  table: { id: string; name: string; qrSlug: string };
  employees: BusinessDirectoryEmployee[];
}

export async function getPublicTableContextById(
  tableId: string
): Promise<PublicTableContextResponse> {
  return apiRequest<PublicTableContextResponse>(
    apiPath(`/api/tipping-context/table/${encodeURIComponent(tableId)}`),
    { method: "GET", headers: guestQrScanHeaders() }
  );
}

export interface LocationDTO {
  id: string;
  name: string;
  description: string | null;
  businessId: string;
  googlePlaceId?: string | null;
  tripadvisorReviewUrl?: string | null;
}

export async function fetchLocations(): Promise<LocationDTO[]> {
  const raw = await apiRequest<unknown>(apiPath("/api/locations"), {
    headers: getHeaders(),
    credentials: "include",
  });
  return normalizeApiList<LocationDTO>(raw, ["locations", "items", "data"]).map((loc) => ({
    ...loc,
    ...coerceLocationReviewLinkFields(loc),
  }));
}

export async function createLocationAPI(payload: {
  name: string;
  description?: string;
  googlePlaceId?: string | null;
  tripadvisorReviewUrl?: string | null;
}): Promise<LocationDTO> {
  const loc = await apiRequest<LocationDTO>(apiPath("/api/locations"), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify(payload),
    credentials: "include",
  });
  return { ...loc, ...coerceLocationReviewLinkFields(loc) };
}

export async function updateLocationAPI(
  locationId: string,
  payload: {
    name: string;
    description?: string | null;
    googlePlaceId?: string | null;
    tripadvisorReviewUrl?: string | null;
  },
): Promise<LocationDTO> {
  const loc = await apiRequest<LocationDTO>(apiPath(`/api/locations/${encodeURIComponent(locationId)}`), {
    method: "PATCH",
    headers: getHeaders(),
    body: JSON.stringify(payload),
    credentials: "include",
  });
  return { ...loc, ...coerceLocationReviewLinkFields(loc) };
}

export async function deleteLocationAPI(locationId: string): Promise<void> {
  await apiRequest<void>(apiPath(`/api/locations/${encodeURIComponent(locationId)}`), {
    method: "DELETE",
    headers: getHeaders(),
    credentials: "include",
  });
}

export interface TableDTO {
  id: string;
  name: string;
  qrSlug: string;
  locationId: string;
  location: { id: string; name: string };
}

export async function fetchTables(opts?: { silent?: boolean }): Promise<TableDTO[]> {
  const raw = await apiRequest<unknown>(apiPath("/api/tables"), {
    headers: getHeaders(),
    credentials: "include",
    caretipSilentErrors: opts?.silent === true,
  } as CaretipRequestInit);
  return normalizeApiList<TableDTO>(raw, ["tables", "items", "data"]);
}

export type PhysicalQrCatalogProduct = {
  id: string;
  name: string;
  description: string;
  templateId: string;
  previewAsset?: string | null;
  supportsAddress: boolean;
  active: boolean;
  orderable: boolean;
  currency: string;
  priceCents: number | null;
  priceConfigured: boolean;
  checkoutReady: boolean;
  checkoutBlock: string | null;
};

export type PhysicalQrContextOption = {
  id: string;
  label: string;
  locationId?: string | null;
  isPrimary?: boolean;
};

export type PhysicalQrContextOptions = {
  storefront: PhysicalQrContextOption;
  employees: PhysicalQrContextOption[];
  locations: PhysicalQrContextOption[];
  tables: PhysicalQrContextOption[];
  /** False on Basic: location / area QR products are Pro and the lists above come back empty. */
  locationQrEnabled?: boolean;
  tableQrEnabled?: boolean;
  primaryLocationId?: string | null;
  freeOrderAvailable?: boolean;
};

export type PhysicalQrOrderItem = {
  id: string;
  productId: string;
  productName: string | null;
  templateId: string | null;
  supportsAddress: boolean;
  qrContextType: string;
  qrSubjectId: string | null;
  label: string;
  locationId?: string | null;
  locationName?: string | null;
  quantity: number;
  unitPrice: number;
  totalAmount: number;
  addressSnapshot: unknown;
  colorTokensSnapshot: unknown;
};

export type PhysicalQrCustomerOrder = {
  id: string;
  productId: string;
  productName: string | null;
  templateId: string | null;
  supportsAddress: boolean;
  qrContextType: string;
  qrSubjectId: string | null;
  quantity: number;
  itemCount: number;
  items: PhysicalQrOrderItem[];
  currency: string;
  unitPrice: number;
  totalAmount: number;
  pricing?: {
    printCount?: number;
    freeOrderApplied?: boolean;
    includedPrints?: number;
    extraPrints?: number;
    extraUnitCents?: number;
    packageCents?: number;
    extraCents?: number;
    totalCents?: number;
  } | null;
  monthlyFreeQuotaApplied?: boolean;
  placedAt: string;
  processingClass: string;
  processingDeadlineAt: string;
  processingCopySnapshot: unknown;
  addressSnapshot: unknown;
  shippingSnapshot?: unknown;
  contactSnapshot?: unknown;
  colorTokensSnapshot?: unknown;
  businessNameSnapshot: string;
  paymentStatus: string;
  fulfillmentStatus: string;
  canPay: boolean;
  carrier: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  paidAt: string | null;
  processingAt: string | null;
  printingAt: string | null;
  shippedAt: string | null;
  deliveredAt: string | null;
};

export type PhysicalQrInternalNote = {
  id: string;
  body: string;
  authorName: string;
  createdAt: string;
};

const PHYSICAL_QR_CATALOG_CLIENT_TTL_MS = 15 * 60 * 1000;
const PHYSICAL_QR_CONTEXTS_CLIENT_TTL_MS = 45_000;
const PHYSICAL_QR_ORDERS_CLIENT_TTL_MS = 45_000;

let physicalQrCatalogCache: { at: number; data: { products: PhysicalQrCatalogProduct[] } } | null = null;
let physicalQrCatalogInflight: Promise<{ products: PhysicalQrCatalogProduct[] }> | null = null;
let physicalQrContextsCache: { at: number; data: PhysicalQrContextOptions } | null = null;
let physicalQrContextsInflight: Promise<PhysicalQrContextOptions> | null = null;
const physicalQrResolveCache = new Map<string, { at: number; data: PhysicalQrResolvedContext }>();
const physicalQrResolveInflight = new Map<string, Promise<PhysicalQrResolvedContext>>();
let physicalQrOrdersListCache: { at: number; data: { orders: PhysicalQrCustomerOrder[] } } | null = null;
let physicalQrOrdersListInflight: Promise<{ orders: PhysicalQrCustomerOrder[] }> | null = null;
const physicalQrOrderByIdCache = new Map<string, { at: number; data: PhysicalQrCustomerOrder }>();
const physicalQrOrderByIdInflight = new Map<string, Promise<PhysicalQrCustomerOrder>>();

export type PhysicalQrResolvedContext = {
  qrTargetUrl: string;
  qrContextType: string;
  qrSubjectId: string | null;
  label: string;
};

export function clearPhysicalQrPrintClientCache(): void {
  physicalQrCatalogCache = null;
  physicalQrCatalogInflight = null;
  physicalQrContextsCache = null;
  physicalQrContextsInflight = null;
  physicalQrResolveCache.clear();
  physicalQrResolveInflight.clear();
  invalidatePhysicalQrOrdersClientCache();
}

export function invalidatePhysicalQrContextsClientCache(): void {
  physicalQrContextsCache = null;
  physicalQrContextsInflight = null;
}

export function invalidatePhysicalQrOrdersClientCache(): void {
  physicalQrOrdersListCache = null;
  physicalQrOrdersListInflight = null;
  physicalQrOrderByIdCache.clear();
  physicalQrOrderByIdInflight.clear();
}

export function primePhysicalQrOrderClientCache(order: PhysicalQrCustomerOrder): void {
  physicalQrOrderByIdCache.set(order.id, { at: Date.now(), data: order });
  if (!physicalQrOrdersListCache) {
    physicalQrOrdersListCache = { at: Date.now(), data: { orders: [order] } };
    return;
  }
  const orders = physicalQrOrdersListCache.data.orders;
  const rest = orders.filter((row) => row.id !== order.id);
  physicalQrOrdersListCache = { at: Date.now(), data: { orders: [order, ...rest] } };
}

export async function fetchPhysicalQrCatalog(opts?: {
  revalidate?: boolean;
}): Promise<{ products: PhysicalQrCatalogProduct[] }> {
  const now = Date.now();
  if (
    !opts?.revalidate &&
    physicalQrCatalogCache &&
    now - physicalQrCatalogCache.at < PHYSICAL_QR_CATALOG_CLIENT_TTL_MS
  ) {
    return physicalQrCatalogCache.data;
  }
  if (physicalQrCatalogInflight) return physicalQrCatalogInflight;
  const promise = apiRequest<{ products: PhysicalQrCatalogProduct[] }>(
    apiPath("/api/business/physical-qr/catalog"),
    {
      headers: getHeaders(),
      credentials: "include",
    },
  ).then((data) => {
    physicalQrCatalogCache = { at: Date.now(), data };
    return data;
  });
  physicalQrCatalogInflight = promise.finally(() => {
    physicalQrCatalogInflight = null;
  });
  return physicalQrCatalogInflight;
}

export async function quotePhysicalQrCart(payload: {
  lineItems: Array<{
    productId: string;
    qrContextType: string;
    qrSubjectId?: string;
    quantity: number;
  }>;
}): Promise<{
  quote: {
    printCount: number;
    freeOrderApplied: boolean;
    includedPrints: number;
    extraPrints: number;
    extraUnitCents: number;
    packageCents: number;
    extraCents: number;
    totalCents: number;
  };
  freeOrderAvailable: boolean;
  primaryLocationId: string | null;
}> {
  return apiRequest(apiPath("/api/business/physical-qr/quote"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify(payload),
  });
}

export async function fetchPhysicalQrContexts(opts?: {
  revalidate?: boolean;
}): Promise<PhysicalQrContextOptions> {
  const now = Date.now();
  if (
    !opts?.revalidate &&
    physicalQrContextsCache &&
    now - physicalQrContextsCache.at < PHYSICAL_QR_CONTEXTS_CLIENT_TTL_MS
  ) {
    return physicalQrContextsCache.data;
  }
  if (physicalQrContextsInflight) return physicalQrContextsInflight;
  const promise = apiRequest<PhysicalQrContextOptions>(apiPath("/api/business/physical-qr/contexts"), {
    headers: getHeaders(),
    credentials: "include",
  }).then((data) => {
    physicalQrContextsCache = { at: Date.now(), data };
    return data;
  });
  physicalQrContextsInflight = promise.finally(() => {
    physicalQrContextsInflight = null;
  });
  return physicalQrContextsInflight;
}

function physicalQrResolveKey(payload: { qrContextType: string; qrSubjectId?: string }): string {
  return `${payload.qrContextType}:${payload.qrSubjectId ?? ""}`;
}

export async function resolvePhysicalQrContext(
  payload: {
    qrContextType: string;
    qrSubjectId?: string;
  },
  opts?: { revalidate?: boolean },
): Promise<PhysicalQrResolvedContext> {
  const key = physicalQrResolveKey(payload);
  const now = Date.now();
  const cached = physicalQrResolveCache.get(key);
  if (!opts?.revalidate && cached && now - cached.at < PHYSICAL_QR_CONTEXTS_CLIENT_TTL_MS) {
    return cached.data;
  }
  const inflight = physicalQrResolveInflight.get(key);
  if (inflight) return inflight;
  const promise = apiRequest<PhysicalQrResolvedContext>(
    apiPath("/api/business/physical-qr/contexts/resolve"),
    {
      method: "POST",
      headers: getHeaders(),
      credentials: "include",
      body: JSON.stringify(payload),
    },
  ).then((data) => {
    physicalQrResolveCache.set(key, { at: Date.now(), data });
    return data;
  });
  physicalQrResolveInflight.set(
    key,
    promise.finally(() => {
      physicalQrResolveInflight.delete(key);
    }),
  );
  return promise;
}

export async function fetchPhysicalQrOrders(opts?: {
  revalidate?: boolean;
}): Promise<{ orders: PhysicalQrCustomerOrder[] }> {
  const now = Date.now();
  if (
    !opts?.revalidate &&
    physicalQrOrdersListCache &&
    now - physicalQrOrdersListCache.at < PHYSICAL_QR_ORDERS_CLIENT_TTL_MS
  ) {
    return physicalQrOrdersListCache.data;
  }
  if (physicalQrOrdersListInflight) return physicalQrOrdersListInflight;
  const promise = apiRequest<{ orders: PhysicalQrCustomerOrder[] }>(
    apiPath("/api/business/physical-qr/orders"),
    {
      headers: getHeaders(),
      credentials: "include",
    },
  ).then((data) => {
    const orders = Array.isArray(data.orders) ? data.orders : [];
    const wrapped = { orders };
    physicalQrOrdersListCache = { at: Date.now(), data: wrapped };
    for (const order of orders) {
      physicalQrOrderByIdCache.set(order.id, { at: Date.now(), data: order });
    }
    return wrapped;
  });
  physicalQrOrdersListInflight = promise.finally(() => {
    physicalQrOrdersListInflight = null;
  });
  return physicalQrOrdersListInflight;
}

export async function fetchPhysicalQrOrder(
  orderId: string,
  opts?: { revalidate?: boolean },
): Promise<PhysicalQrCustomerOrder> {
  const id = orderId.trim();
  const now = Date.now();
  const cached = physicalQrOrderByIdCache.get(id);
  if (!opts?.revalidate && cached && now - cached.at < PHYSICAL_QR_ORDERS_CLIENT_TTL_MS) {
    return cached.data;
  }
  const inflight = physicalQrOrderByIdInflight.get(id);
  if (inflight) return inflight;
  const promise = apiRequest<PhysicalQrCustomerOrder>(
    apiPath(`/api/business/physical-qr/orders/${encodeURIComponent(id)}`),
    {
      headers: getHeaders(),
      credentials: "include",
    },
  ).then((data) => {
    physicalQrOrderByIdCache.set(id, { at: Date.now(), data });
    if (physicalQrOrdersListCache) {
      const orders = physicalQrOrdersListCache.data.orders;
      const idx = orders.findIndex((row) => row.id === data.id);
      const next = idx >= 0 ? orders.map((row) => (row.id === data.id ? data : row)) : [data, ...orders];
      physicalQrOrdersListCache = { at: Date.now(), data: { orders: next } };
    }
    return data;
  });
  physicalQrOrderByIdInflight.set(
    id,
    promise.finally(() => {
      physicalQrOrderByIdInflight.delete(id);
    }),
  );
  return promise;
}

export async function createPhysicalQrOrder(payload: {
  productId: string;
  qrContextType: string;
  qrSubjectId?: string;
  quantity: number;
  address?: string;
  shipping: {
    recipientName: string;
    streetLine: string;
    addressLine2?: string;
    postalCode: string;
    city: string;
    country: string;
  };
  contact: {
    name: string;
    email: string;
    phone: string;
  };
  colorTokens: {
    backgroundGradientStart: string;
    backgroundGradientEnd: string;
    primaryTextColor: string;
    secondaryTextColor: string;
  };
}): Promise<PhysicalQrCustomerOrder> {
  return apiRequest(apiPath("/api/business/physical-qr/orders"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify(payload),
  });
}

export async function checkoutPhysicalQrOrder(
  orderId: string,
): Promise<{ url: string; sessionId: string }> {
  return apiRequest(apiPath(`/api/business/physical-qr/orders/${encodeURIComponent(orderId)}/checkout`), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: EMPTY_JSON_BODY,
  });
}

export async function createPhysicalQrBatch(payload: {
  lineItems: Array<{
    productId: string;
    qrContextType: string;
    qrSubjectId?: string;
    quantity?: number;
  }>;
  address?: string;
  shipping: {
    recipientName: string;
    streetLine: string;
    addressLine2?: string;
    postalCode: string;
    city: string;
    country: string;
  };
  contact: {
    name: string;
    email: string;
    phone: string;
  };
  colorTokens: {
    backgroundGradientStart: string;
    backgroundGradientEnd: string;
    primaryTextColor: string;
    secondaryTextColor: string;
  };
}): Promise<{ order: PhysicalQrCustomerOrder }> {
  return apiRequest(apiPath("/api/business/physical-qr/orders/batch"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify(payload),
  });
}

export async function checkoutPhysicalQrBatch(
  orderId: string,
): Promise<{ url: string; sessionId: string | null; zeroCost?: boolean }> {
  return apiRequest(apiPath("/api/business/physical-qr/orders/batch/checkout"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({ orderId }),
  });
}

export async function payPhysicalQrBatch(payload: {
  lineItems: Array<{
    productId: string;
    qrContextType: string;
    qrSubjectId?: string;
    quantity?: number;
  }>;
  address?: string;
  shipping: {
    recipientName: string;
    streetLine: string;
    addressLine2?: string;
    postalCode: string;
    city: string;
    country: string;
  };
  contact: {
    name: string;
    email: string;
    phone: string;
  };
  colorTokens: {
    backgroundGradientStart: string;
    backgroundGradientEnd: string;
    primaryTextColor: string;
    secondaryTextColor: string;
  };
}): Promise<{
  url: string;
  sessionId: string | null;
  zeroCost?: boolean;
  order: PhysicalQrCustomerOrder;
}> {
  return apiRequest(apiPath("/api/business/physical-qr/orders/batch/pay"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify(payload),
  });
}

export type PhysicalQrAdminOrder = {
  id: string;
  businessId: string;
  businessName: string | null;
  businessSlug: string | null;
  productName: string | null;
  supportsAddress: boolean;
  qrContextType: string;
  quantity: number;
  itemCount: number;
  items: PhysicalQrOrderItem[];
  paymentStatus: string;
  fulfillmentStatus: string;
  carrier: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  paidAt: string | null;
  processingAt: string | null;
  printingAt: string | null;
  shippedAt: string | null;
  deliveredAt: string | null;
  placedAt: string;
  updatedAt: string | null;
  currency: string;
  unitPrice: number;
  totalAmount: number;
  processingClass: string | null;
  processingCopySnapshot: unknown;
  addressSnapshot: unknown;
  shippingSnapshot?: unknown;
  contactSnapshot?: unknown;
  qrTargetUrlSnapshot?: string | null;
  stripePaymentIntentId?: string | null;
  /** Platform-admin release of a partially refunded order (cleared by any later refund/dispute). */
  holdReleasedAt?: string | null;
  holdReleasedByUserId?: string | null;
  businessNameSnapshot: string | null;
};

export type PhysicalQrHoldResolution = {
  id: string;
  action: string;
  adminUserId: string;
  previousPaymentStatus: string;
  newPaymentStatus: string;
  previousFulfillmentStatus: string;
  newFulfillmentStatus: string;
  reason: string;
  verifiedAmountReceivedCents: number;
  verifiedRefundedCents: number;
  createdAt: string;
};

export async function fetchPlatformPhysicalQrOrders(params?: {
  filter?: string;
  q?: string;
}): Promise<{ orders: PhysicalQrAdminOrder[] }> {
  const search = new URLSearchParams();
  if (params?.filter) search.set("filter", params.filter);
  if (params?.q) search.set("q", params.q);
  const qs = search.toString();
  return apiRequest(apiPath(`/api/platform/physical-qr/orders${qs ? `?${qs}` : ""}`), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function fetchPlatformPhysicalQrOrder(orderId: string): Promise<{
  order: PhysicalQrAdminOrder;
  internalNotes: PhysicalQrInternalNote[];
  holdResolutions?: PhysicalQrHoldResolution[];
}> {
  return apiRequest(apiPath(`/api/platform/physical-qr/orders/${encodeURIComponent(orderId)}`), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function markPlatformPhysicalQrPrinting(orderId: string): Promise<PhysicalQrAdminOrder> {
  return apiRequest(apiPath(`/api/platform/physical-qr/orders/${encodeURIComponent(orderId)}/printing`), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: EMPTY_JSON_BODY,
  });
}

export async function downloadPlatformPhysicalQrOrderPrint(
  orderId: string,
  format: "pdf" | "png" = "pdf",
  itemId?: string,
): Promise<void> {
  const token = getToken();
  const params = new URLSearchParams();
  params.set("format", format);
  if (itemId) params.set("itemId", itemId);
  const qs = `?${params.toString()}`;
  const res = await fetch(
    apiPath(`/api/platform/physical-qr/orders/${encodeURIComponent(orderId)}/print${qs}`),
    {
      method: "GET",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      credentials: "include",
    },
  );
  if (!res.ok) {
    const ct = res.headers.get("content-type") ?? "";
    let message = "Could not download the print file.";
    if (ct.includes("application/json")) {
      const errData = (await res.json().catch(() => ({}))) as { message?: string; code?: string };
      if (errData.code === "PAYMENT_REQUIRED" || res.status === 409) {
        message = "Print files are available after payment is confirmed.";
      } else if (errData.code === "PRINT_TOO_LARGE" || res.status === 413) {
        message = errData.message || "Combined PDF is too large. Download line items individually.";
      } else if (errData.message) {
        message = errData.message;
      }
    }
    throw new Error(message);
  }
  const blob = await res.blob();
  const { downloadBlobAsFile } = await import("./downloadBlobAsFile");
  downloadBlobAsFile(
    blob,
    format === "png" ? `caretip-a5-${orderId}.png` : `caretip-a5-${orderId}.pdf`,
  );
}

export async function downloadPlatformPhysicalQrOrdersZip(orderIds: string[]): Promise<{
  prepared: number;
  failed: number;
  requested: number;
}> {
  const token = getToken();
  const res = await fetch(apiPath("/api/platform/physical-qr/orders/print-bulk"), {
    method: "POST",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
    },
    credentials: "include",
    body: JSON.stringify({ orderIds }),
  });
  if (!res.ok) {
    const ct = res.headers.get("content-type") ?? "";
    let message = "Unable to download PDFs. Try again.";
    if (ct.includes("application/json")) {
      const errData = (await res.json().catch(() => ({}))) as { message?: string };
      if (errData.message) message = errData.message;
    }
    throw new Error(message);
  }
  const prepared = Number(res.headers.get("X-CareTip-Print-Prepared") ?? "0");
  const failed = Number(res.headers.get("X-CareTip-Print-Failed") ?? "0");
  const requested = Number(res.headers.get("X-CareTip-Print-Requested") ?? orderIds.length);
  const blob = await res.blob();
  const { downloadBlobAsFile } = await import("./downloadBlobAsFile");
  downloadBlobAsFile(blob, "caretip-physical-qr-prints.zip");
  return {
    prepared: Number.isFinite(prepared) ? prepared : 0,
    failed: Number.isFinite(failed) ? failed : 0,
    requested: Number.isFinite(requested) ? requested : orderIds.length,
  };
}

/** Platform admin: release a held (IN_REVIEW / PARTIALLY_REFUNDED) order for fulfillment. Server re-verifies with Stripe. */
export async function releasePlatformPhysicalQrHold(
  orderId: string,
  input: { reason: string; expectedPaymentStatus: string },
): Promise<{ success: true; order: PhysicalQrAdminOrder }> {
  return apiRequest(apiPath(`/api/platform/physical-qr/orders/${encodeURIComponent(orderId)}/release-hold`), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify(input),
  });
}

export async function markPlatformPhysicalQrProcessing(orderId: string): Promise<PhysicalQrAdminOrder> {
  return apiRequest(apiPath(`/api/platform/physical-qr/orders/${encodeURIComponent(orderId)}/processing`), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: EMPTY_JSON_BODY,
  });
}

export async function shipPlatformPhysicalQrOrder(
  orderId: string,
  payload: { carrier: string; trackingNumber: string; trackingUrl?: string },
): Promise<PhysicalQrAdminOrder> {
  return apiRequest(apiPath(`/api/platform/physical-qr/orders/${encodeURIComponent(orderId)}/ship`), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify(payload),
  });
}

export async function deliverPlatformPhysicalQrOrder(orderId: string): Promise<PhysicalQrAdminOrder> {
  return apiRequest(apiPath(`/api/platform/physical-qr/orders/${encodeURIComponent(orderId)}/deliver`), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: EMPTY_JSON_BODY,
  });
}

export async function postPlatformPhysicalQrInternalNote(
  orderId: string,
  body: string,
): Promise<PhysicalQrInternalNote> {
  return apiRequest(apiPath(`/api/platform/physical-qr/orders/${encodeURIComponent(orderId)}/notes`), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({ body }),
  });
}

export async function createTableAPI(payload: {
  name: string;
  locationId: string;
  qrSlug?: string;
}): Promise<TableDTO> {
  return apiRequest(apiPath("/api/tables"), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify(payload),
    credentials: "include",
  });
}

/** Guest checkout — Stripe-hosted page (Apple Pay / Google Pay / card where available). */
export async function createTipCheckoutSession(params: {
  amount: number;
  employeeId: string;
  businessId: string;
  tipAmount?: number;
  locationId?: string | null;
  tableId?: string | null;
  customerName?: string | null;
  guestEmail?: string | null;
  feedback?: string | null;
  locale?: "en" | "de";
  /** One tip attempt: a retry with the same key returns the same Checkout Session. */
  idempotencyKey?: string;
}, options?: { signal?: AbortSignal }): Promise<{ sessionId: string; url: string | null }> {
  return apiRequest(apiPath("/api/payments/create-tip-session"), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...guestQrScanHeaders() },
    body: JSON.stringify({ ...params, qrScanSessionId: getOrCreateQrScanSessionId() }),
    signal: options?.signal,
  });
}

export type GuestTipAvailability =
  | { acceptingTips: true }
  | { acceptingTips: false; reason: "staff" | "venue" };

/**
 * Whether a tip for this staff member could start right now (same gates as checkout). Null when it
 * cannot be told (offline, server error): the page then behaves as before and checkout decides.
 */
export async function getGuestTipAvailability(
  employeeId: string,
  businessId: string,
  options?: { signal?: AbortSignal },
): Promise<GuestTipAvailability | null> {
  const qs = new URLSearchParams({ employeeId, businessId });
  try {
    const init: CaretipRequestInit = { method: "GET", signal: options?.signal, caretipSilentErrors: true };
    const res = await apiRequest<GuestTipAvailability>(
      apiPath(`/api/payments/tip-availability?${qs.toString()}`),
      init,
    );
    return res && typeof res.acceptingTips === "boolean" ? res : null;
  } catch {
    return null;
  }
}

export type TipSessionContextResponse =
  | {
      status: "pending";
      sessionId: string;
      paymentIntentId?: string | null;
      paymentStatus?: string | null;
      checkoutStatus?: string | null;
    }
  | {
      status: "expired";
      sessionId: string;
    }
  | {
      status: "unpaid";
      sessionId: string;
    }
  | {
      /** Tip ledger exists but is not success (eligibility failure / refund). */
      status: "failed";
      sessionId: string;
      tipId?: string;
      tipStatus?: string;
      paymentIntentId?: string | null;
    }
  | {
      status: "ready";
      sessionId: string;
      paymentIntentId: string | null;
      transactionId: string;
      receiptNumber: string | null;
      employee: { id: string; name: string; avatar: string | null } | null;
      businessId: string;
      locationId: string | null;
      tableId: string | null;
      customerName: string | null;
      externalReviews?: {
        googleWriteReviewUrl: string | null;
        tripadvisorReviewUrl: string | null;
      } | null;
    };

export type TipSessionReadyContext = Extract<TipSessionContextResponse, { status: "ready" }>;
export type TipSessionPendingContext = Extract<TipSessionContextResponse, { status: "pending" }>;

export async function getTipSessionContext(sessionId: string): Promise<TipSessionContextResponse> {
  const url = apiPath(`/api/payments/tip-session/${encodeURIComponent(sessionId)}`);
  let res: Response;
  try {
    res = await fetchWithNetworkRetry(url, {
      method: "GET",
      cache: "no-store",
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (err) {
    logClientError("api.getTipSessionContext", err, { sessionId });
    throw err;
  }

  const ct = res.headers.get("content-type") ?? "";
  const data = (
    ct.includes("application/json") ? await res.json().catch(() => ({})) : {}
  ) as Partial<TipSessionContextResponse> & { message?: string };

  if (res.status === 202 && data.status === "pending" && typeof data.sessionId === "string") {
    return {
      status: "pending",
      sessionId: data.sessionId,
      paymentIntentId: typeof data.paymentIntentId === "string" ? data.paymentIntentId : null,
      paymentStatus: typeof data.paymentStatus === "string" ? data.paymentStatus : null,
      checkoutStatus: typeof data.checkoutStatus === "string" ? data.checkoutStatus : null,
    };
  }
  if (res.status === 410 && data.status === "expired" && typeof data.sessionId === "string") {
    return { status: "expired", sessionId: data.sessionId };
  }
  if (res.status === 422 && data.status === "unpaid" && typeof data.sessionId === "string") {
    return { status: "unpaid", sessionId: data.sessionId };
  }
  if (res.status === 422 && data.status === "failed" && typeof data.sessionId === "string") {
    return {
      status: "failed",
      sessionId: data.sessionId,
      tipId: typeof data.tipId === "string" ? data.tipId : undefined,
      tipStatus: typeof data.tipStatus === "string" ? data.tipStatus : undefined,
      paymentIntentId: typeof data.paymentIntentId === "string" ? data.paymentIntentId : null,
    };
  }
  if (res.ok && data.status === "ready" && typeof data.sessionId === "string") {
    return {
      ...(data as TipSessionReadyContext),
      externalReviews: sanitizeGuestExternalReviews(
        (data as TipSessionReadyContext).externalReviews,
      ),
    };
  }

  const message =
    typeof data.message === "string" && data.message.trim()
      ? data.message.trim()
      : fallbackMessageForHttpStatus(res.status) || `Request failed (${res.status})`;
  throw new ApiRequestError(message, res.status);
}

export async function submitTipFeedback(payload: {
  sessionId: string;
  rating?: number | null;
  comment?: string | null;
  tags?: string[];
  customerName?: string | null;
}): Promise<{ ok: true; feedbackId: string; transactionId: string }> {
  return apiRequest(apiPath("/api/feedback/tip"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export type CustomerFeedbackRow = {
  id: string;
  transactionId: string;
  employeeId: string;
  employeeName: string;
  rating: number | null;
  comment: string | null;
  tags: string[];
  customerName: string | null;
  createdAt: string;
};

export type CustomerFeedbackSummary = {
  averageRating: number | null;
  ratingCount: number;
  feedbackCount: number;
};

const businessCustomerFeedbackInflight = new Map<
  string,
  Promise<{
    total: number;
    items: CustomerFeedbackRow[];
    summary: CustomerFeedbackSummary;
  }>
>();

function businessCustomerFeedbackInflightKey(params: {
  take?: number;
  skip?: number;
  employeeId?: string;
}): string {
  const sp = new URLSearchParams();
  if (params.take != null) sp.set("take", String(params.take));
  if (params.skip != null) sp.set("skip", String(params.skip));
  if (params.employeeId) sp.set("employeeId", params.employeeId);
  return `me:feedback:${sp.toString()}`;
}

export async function listBusinessCustomerFeedback(params: {
  take?: number;
  skip?: number;
  employeeId?: string;
}): Promise<{
  total: number;
  items: CustomerFeedbackRow[];
  summary: CustomerFeedbackSummary;
}> {
  const cacheKey = businessCustomerFeedbackInflightKey(params);
  const inflight = businessCustomerFeedbackInflight.get(cacheKey);
  if (inflight) return inflight;

  const sp = new URLSearchParams();
  if (params.take != null) sp.set("take", String(params.take));
  if (params.skip != null) sp.set("skip", String(params.skip));
  if (params.employeeId) sp.set("employeeId", params.employeeId);
  const qs = sp.toString();
  const promise = apiRequest<{
    total: number;
    items: CustomerFeedbackRow[];
    summary: CustomerFeedbackSummary;
  }>(apiPath(`/api/feedback/business${qs ? `?${qs}` : ""}`), {
    headers: getHeaders(),
    credentials: "include",
  })
    // A malformed reply must not take down the page that embeds this list.
    .then((res) => ({ ...res, items: Array.isArray(res?.items) ? res.items : [] }))
    .finally(() => {
      if (businessCustomerFeedbackInflight.get(cacheKey) === promise) {
        businessCustomerFeedbackInflight.delete(cacheKey);
      }
    });
  businessCustomerFeedbackInflight.set(cacheKey, promise);
  return promise;
}

// --- CareTip product review (manager/employee → platform; not guest tip feedback) ---

export const PLATFORM_PRODUCT_FEEDBACK_COMMENT_MAX = 2000;

export type PlatformProductFeedbackAdminStatus = "new" | "read" | "archived";

export type PlatformProductFeedback = {
  id: string;
  rating: number;
  comment: string | null;
  submitterRole: "MANAGER" | "EMPLOYEE";
  businessId: string | null;
  employeeId: string | null;
  adminStatus: PlatformProductFeedbackAdminStatus;
  createdAt: string;
  updatedAt: string;
};

export type PlatformProductFeedbackAdminItem = PlatformProductFeedback & {
  businessName: string | null;
  employeeName: string | null;
  userEmail: string | null;
  commentExcerpt: string | null;
};

export type PlatformProductFeedbackSummary = {
  totalCount: number;
  averageRating: number | null;
  ratingDistribution: Record<"1" | "2" | "3" | "4" | "5", number>;
  countBySubmitterRole: { MANAGER: number; EMPLOYEE: number };
  recentCount30d: number;
};

export type MyPlatformProductFeedbackResponse = {
  latest: PlatformProductFeedback | null;
};

export async function fetchMyProductReview(): Promise<MyPlatformProductFeedbackResponse> {
  return apiRequest(apiPath("/api/product-reviews/me"), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function submitMyProductReview(payload: {
  rating: number;
  comment?: string | null;
}): Promise<{ feedback: PlatformProductFeedback }> {
  return apiRequest(apiPath("/api/product-reviews/me"), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify(payload),
  });
}

export async function fetchPlatformProductReviews(params?: {
  take?: number;
  skip?: number;
  rating?: number;
  submitterRole?: "MANAGER" | "EMPLOYEE";
  adminStatus?: PlatformProductFeedbackAdminStatus;
  createdFrom?: string;
  createdTo?: string;
}): Promise<{ total: number; items: PlatformProductFeedbackAdminItem[] }> {
  const sp = new URLSearchParams();
  if (params?.take != null) sp.set("take", String(params.take));
  if (params?.skip != null) sp.set("skip", String(params.skip));
  if (params?.rating != null) sp.set("rating", String(params.rating));
  if (params?.submitterRole) sp.set("submitterRole", params.submitterRole);
  if (params?.adminStatus) sp.set("adminStatus", params.adminStatus);
  if (params?.createdFrom) sp.set("createdFrom", params.createdFrom);
  if (params?.createdTo) sp.set("createdTo", params.createdTo);
  const qs = sp.toString();
  return apiRequest(apiPath(`/api/platform/product-reviews${qs ? `?${qs}` : ""}`), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function fetchPlatformProductReviewSummary(): Promise<{
  summary: PlatformProductFeedbackSummary;
}> {
  return apiRequest(apiPath("/api/platform/product-reviews/summary"), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function fetchPlatformProductReviewById(
  id: string,
): Promise<{ feedback: PlatformProductFeedbackAdminItem }> {
  return apiRequest(apiPath(`/api/platform/product-reviews/${encodeURIComponent(id)}`), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function patchPlatformProductReviewStatus(
  id: string,
  adminStatus: PlatformProductFeedbackAdminStatus,
): Promise<{ feedback: PlatformProductFeedbackAdminItem }> {
  return apiRequest(apiPath(`/api/platform/product-reviews/${encodeURIComponent(id)}`), {
    method: "PATCH",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify({ adminStatus }),
  });
}

// --- Platform admin (SuperAdmin) ---

export interface PlatformHealthResponse {
  database: "online" | "offline";
  stripe: "online" | "offline";
}

export async function fetchPlatformHealth(): Promise<PlatformHealthResponse> {
  return apiRequest<PlatformHealthResponse>(apiPath("/api/platform/health"), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export interface PlatformGlobalStats {
  totalVolumeEur: number;
  totalVolumeEurFormatted: string;
  transactionCount: number;
  successTransactionCount: number;
  businessesCount: number;
  employeesCount: number;
  locationsCount: number;
  activeUsersCount: number;
  /** Distinct businesses with at least one successful tip */
  businessesWithSuccessfulTips?: number;
  /** Sum of successful tips when grouped by businessId (sanity-check vs totalVolumeEur) */
  platformTotalTipsFromBusinessRollupEur?: number;
  platformTotalsConsistent?: boolean | null;
  platformTotalsConsistencyNote?: string;
  generatedAt?: string;
  cacheTtlSeconds?: number;
}

export type PlatformPayoutAnalytics = {
  summary: {
    businessPayoutCount: number;
    employeePayoutCount: number;
    businessVolumeEur: number;
    employeeVolumeEur: number;
    paidCount: number;
    pendingCount: number;
    failedCount: number;
  };
  volumeByDay: Array<{
    date: string;
    businessPayoutsEur: number;
    employeePayoutsEur: number;
    businessCount: number;
    employeeCount: number;
  }>;
  statusBreakdown: Array<{ status: string; count: number }>;
};

export type PlatformAnalytics = {
  timezone?: string;
  rangeDays: number;
  generatedAt?: string;
  cacheTtlSeconds?: number;
  userDistributionScope?: "all_time";
  tipStatusScope?: "range";
  userDistribution: Array<{ role: "business" | "employee" | "platform_admin"; count: number }>;
  tipStatus: Array<{ status: "success" | "pending" | "failed"; count: number }>;
  growth: Array<{ date: string; newUsers: number; newBusinesses: number; newTips: number }>;
  tipVolume: Array<{ date: string; tipsEur: number; tipCount: number }>;
  topBusinessesByTips: Array<{ businessId: string; businessName: string; tipsEur: number }>;
  payoutAnalytics?: PlatformPayoutAnalytics;
  /** Present when the API returned a safe empty fallback after an error. */
  warning?: string;
};

const platformStatsInflight = new Map<string, Promise<PlatformGlobalStats>>();
const platformBusinessesInflight = new Map<string, Promise<{ businesses: PlatformBusinessRow[] }>>();
const platformAnalyticsInflight = new Map<string, Promise<PlatformAnalytics>>();
const platformCommercialInflight = new Map<string, Promise<PlatformCommercialIntelligence>>();

export function clearPlatformAnalyticsClientCache(days = 30, timezone?: string): void {
  const cacheKey = `platform:analytics:${days}:${timezone ?? ""}`;
  platformAnalyticsInflight.delete(cacheKey);
}

export function clearPlatformDashboardClientCache(): void {
  platformStatsInflight.clear();
  platformBusinessesInflight.clear();
  platformAnalyticsInflight.clear();
  platformCommercialInflight.clear();
}

export async function fetchPlatformStats(): Promise<PlatformGlobalStats> {
  const cacheKey = "platform:stats";
  const inflight = platformStatsInflight.get(cacheKey);
  if (inflight) return inflight;
  const promise = apiRequest<PlatformGlobalStats>(apiPath("/api/platform/stats"), {
    headers: getHeaders(),
    credentials: "include",
  })
    .then((stats) => {
      if (import.meta.env.DEV) {
        void fetchPlatformRefunds({ take: 1, skip: 0 })
          .then((refunds) => {
            void import("./assertKpiChartIntegrity").then(({ assertRefundsExcludedFromGmv }) => {
              assertRefundsExcludedFromGmv({
                label: "platform.stats",
                tipGmvEur: stats.totalVolumeEur,
                refundLedgerEur: refunds.ledgerTotalEur ?? 0,
              });
            });
          })
          .catch(() => {
            /* ledger optional in DEV */
          });
      }
      return stats;
    })
    .finally(() => {
      if (platformStatsInflight.get(cacheKey) === promise) platformStatsInflight.delete(cacheKey);
    });
  platformStatsInflight.set(cacheKey, promise);
  return promise;
}

export async function fetchPlatformAnalytics(days = 30, timezone?: string): Promise<PlatformAnalytics> {
  const sp = new URLSearchParams();
  sp.set("days", String(days));
  if (timezone) sp.set("timezone", timezone);
  const cacheKey = `platform:analytics:${days}:${timezone ?? ""}`;
  const inflight = platformAnalyticsInflight.get(cacheKey);
  if (inflight) return inflight;
  const promise = apiRequest<PlatformAnalytics>(apiPath(`/api/platform/analytics?${sp.toString()}`), {
    headers: getHeaders(),
    credentials: "include",
  })
    .then((data) => {
      if (import.meta.env.DEV) {
        if (data.warning) {
          console.warn("[SSOT] platform analytics returned warning scaffold:", data.warning);
        }
        const sum = (data.tipVolume ?? []).reduce((s, r) => s + (Number(r.tipsEur) || 0), 0);
        console.info("[SSOT] platform tipVolume sum", {
          days: data.rangeDays,
          timezone: data.timezone,
          tipVolumeSumEur: sum,
          today: data.tipVolume?.[data.tipVolume.length - 1],
        });
      }
      return data;
    })
    .finally(() => {
    if (platformAnalyticsInflight.get(cacheKey) === promise) platformAnalyticsInflight.delete(cacheKey);
  });
  platformAnalyticsInflight.set(cacheKey, promise);
  return promise;
}

export interface GlobalTransactionRow {
  id: string;
  amountEur: number;
  caretipFeePercent: number;
  caretipFeeFixedCents: number;
  caretipFeeEur: number | null;
  netToStaffEur: number | null;
  payableStatus: string;
  /** @deprecated Use payableStatus */
  payoutStatus: string;
  tipStatus: string;
  stripePaymentIntentId: string | null;
  createdAt: string;
  businessId: string;
  businessName: string;
  employeeName: string;
}

export async function fetchPlatformTransactions(params: {
  q?: string;
  take?: number;
  skip?: number;
  status?: string;
}): Promise<{ items: GlobalTransactionRow[]; total: number }> {
  const sp = new URLSearchParams();
  if (params.q) sp.set("q", params.q);
  if (params.status && params.status !== "all") sp.set("status", params.status);
  if (params.take != null) sp.set("take", String(params.take));
  if (params.skip != null) sp.set("skip", String(params.skip));
  const qs = sp.toString();
  return apiRequest(
    apiPath(`/api/platform/transactions${qs ? `?${qs}` : ""}`),
    { headers: getHeaders(), credentials: "include" }
  );
}

/** Stripe refund / dispute ledger — never inferred from failed tips. */
export type PlatformRefundLedgerRow = {
  id: string;
  businessId: string;
  businessName: string;
  tipId: string | null;
  stripeRefundId: string | null;
  stripePaymentIntentId: string | null;
  stripeChargeId: string | null;
  stripeDisputeId: string | null;
  kind: "refund" | "chargeback" | "dispute";
  status: string;
  amountEur: number;
  originalAmountEur: number | null;
  currency: string;
  reason: string | null;
  occurredAt: string;
};

export async function fetchPlatformRefunds(params: {
  q?: string;
  take?: number;
  skip?: number;
  kind?: string;
  status?: string;
}): Promise<{ items: PlatformRefundLedgerRow[]; total: number; ledgerAvailable: boolean; ledgerTotalEur?: number; message?: string }> {
  const sp = new URLSearchParams();
  if (params.q) sp.set("q", params.q);
  if (params.kind) sp.set("kind", params.kind);
  if (params.status) sp.set("status", params.status);
  if (params.take != null) sp.set("take", String(params.take));
  if (params.skip != null) sp.set("skip", String(params.skip));
  const qs = sp.toString();
  return apiRequest(
    apiPath(`/api/platform/refunds${qs ? `?${qs}` : ""}`),
    { headers: getHeaders(), credentials: "include" },
  );
}

export type PlatformPaymentDiscrepancy = {
  id: string;
  workflow: string;
  kind: string;
  subjectKey: string;
  status: "open" | "resolved" | "auto_repaired";
  businessId: string | null;
  businessName: string | null;
  transactionId: string | null;
  physicalQrOrderId: string | null;
  stripePaymentIntentId: string | null;
  occurrences: number;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  ageHours: number;
  details: unknown;
};

export type PlatformPaymentDiscrepancySummary = {
  open: number;
  openOlderThan24h: number;
  openOlderThan7d: number;
  oldestOpenAt: string | null;
  byKind: Array<{ workflow: string; kind: string; open: number }>;
};

/** Platform admin: payment discrepancies (server-side filters and paging; read-only). */
export async function fetchPlatformPaymentDiscrepancies(params: {
  status?: string;
  workflow?: string;
  kind?: string;
  q?: string;
  take?: number;
  skip?: number;
}): Promise<{ items: PlatformPaymentDiscrepancy[]; total: number }> {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v != null && v !== "") sp.set(k, String(v));
  }
  const qs = sp.toString();
  return apiRequest(apiPath(`/api/platform/payment-discrepancies${qs ? `?${qs}` : ""}`), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export type PlatformDiscrepancyRecoveryAction =
  | "recheck"
  | "repair"
  | "record_resolution"
  | "approve_reversal"
  | "reject_reversal";

export type PlatformPaymentDiscrepancyDetail = PlatformPaymentDiscrepancy & {
  adminResolution: string | null;
  adminResolutionNote: string | null;
  adminResolvedAt: string | null;
  availableActions: PlatformDiscrepancyRecoveryAction[];
  /** What an approved repair would do (shown before confirming). */
  repairEffect: string | null;
  resolutions: string[];
  actions: Array<{
    id: string;
    action: string;
    outcome: string;
    actorUserId: string | null;
    resolution: string | null;
    note: string | null;
    createdAt: string;
    completedAt: string | null;
  }>;
};

export async function fetchPlatformPaymentDiscrepancy(id: string): Promise<PlatformPaymentDiscrepancyDetail> {
  return apiRequest(apiPath(`/api/platform/payment-discrepancies/${encodeURIComponent(id)}`), {
    headers: getHeaders(),
    credentials: "include",
  });
}

/** Admin recovery action. The server records who did it, validates it and decides what is allowed. */
export async function postPlatformPaymentDiscrepancyAction(
  id: string,
  body: {
    action: PlatformDiscrepancyRecoveryAction;
    note?: string;
    resolution?: string;
    confirm?: boolean;
    /** approve_reversal: the amount the administrator reviewed; the server refuses it if it changed. */
    approvedAmountCents?: number;
  },
): Promise<{ actionId: string; outcome: "succeeded" | "no_change" | "failed"; discrepancyStatus: string }> {
  return apiRequest(apiPath(`/api/platform/payment-discrepancies/${encodeURIComponent(id)}/actions`), {
    method: "POST",
    headers: getHeaders(),
    credentials: "include",
    body: JSON.stringify(body),
  });
}

export type PlatformInternalJobHealth = {
  generatedAt: string;
  lookbackDays: number;
  jobs: Array<{
    path: string;
    managedBy: "blueprint" | "dashboard" | "in_process" | "manual";
    financial: boolean;
    expectedIntervalMinutes: number | null;
    lastOkAt: string | null;
    lastErrorAt: string | null;
    lastErrorStatus: number | null;
    runs: number;
    status: "ok" | "stale" | "failing" | "never_seen" | "unmonitored";
    /** In-process jobs only: the signals behind their status. */
    detail?:
      | {
          kind: "notification_worker";
          workerEnabled: boolean;
          queueReadable: boolean;
          dueBacklog: number | null;
          oldestDueAgeSeconds: number | null;
          failedLast24h: number | null;
          deliveredLast24h: number | null;
        }
      | { kind: "follows_job"; job: string };
  }>;
};

export type BusinessDistributionIntegrityIssueCode =
  | "orphan_captured_payment_intent"
  | "success_transaction_missing_payable"
  | "payable_charge_model_mismatch"
  | "payable_destination_mismatch"
  | "employee_business_mismatch"
  | "anomalous_platform_hold_business_distribution"
  | "aged_held_business"
  | "distribution_allocation_exceeds_payable"
  | "distribution_allocation_tenant_mismatch";

export type BusinessDistributionIntegrityIssue = {
  code: BusinessDistributionIntegrityIssueCode;
  businessId: string | null;
  employeeId: string | null;
  paymentIntentId: string | null;
  transactionId: string | null;
  payableId: string | null;
  message: string;
};

/** GET /api/platform/business-distribution-integrity — live read-only scan, grouped per business. */
export type PlatformBusinessDistributionIntegrity = {
  generatedAt: string;
  issueCount: number;
  codes: Partial<Record<BusinessDistributionIntegrityIssueCode, number>>;
  coverage: { complete: boolean };
  businesses: Array<{
    businessId: string | null;
    businessName: string | null;
    issueCount: number;
    codes: Partial<Record<BusinessDistributionIntegrityIssueCode, number>>;
    issues: BusinessDistributionIntegrityIssue[];
  }>;
};

export async function fetchPlatformBusinessDistributionIntegrity(): Promise<PlatformBusinessDistributionIntegrity> {
  return apiRequest(apiPath("/api/platform/business-distribution-integrity"), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function fetchPlatformInternalJobHealth(): Promise<PlatformInternalJobHealth> {
  return apiRequest(apiPath("/api/platform/internal-jobs/health"), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function fetchPlatformPaymentDiscrepancySummary(): Promise<PlatformPaymentDiscrepancySummary> {
  return apiRequest(apiPath("/api/platform/payment-discrepancies/summary"), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export function buildPlatformRefundsExportUrl(params: {
  q?: string;
  kind?: string;
  status?: string;
}): string {
  const sp = new URLSearchParams();
  if (params.q) sp.set("q", params.q);
  if (params.kind) sp.set("kind", params.kind);
  if (params.status) sp.set("status", params.status);
  const qs = sp.toString();
  return apiPath(`/api/platform/refunds/export${qs ? `?${qs}` : ""}`);
}

export async function downloadPlatformRefundsCsv(params: {
  q?: string;
  kind?: string;
  status?: string;
}): Promise<void> {
  const token = getToken();
  const res = await fetch(buildPlatformRefundsExportUrl(params), {
    method: "GET",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: "include",
  });
  if (!res.ok) {
    throw new Error("No refund data available");
  }
  const expectedRows = exportRowCountHeader(res);
  const blob = await res.blob();
  // The server streams every row; never save a file shorter than the count it announced.
  if (Number.isFinite(expectedRows) && expectedRows >= 0 && countCsvRecords(await blob.text()) - 1 !== expectedRows) {
    throw new Error("The refund export was incomplete. Please try again.");
  }
  const { downloadBlobAsFile } = await import("./downloadBlobAsFile");
  downloadBlobAsFile(blob, "caretip-refunds-ledger.csv");
}

export type PlatformBusinessOperationalStatus = "active" | "suspended" | "inactive";

export interface PlatformBusinessRow {
  id: string;
  name: string;
  slug: string;
  /** @deprecated Legacy mirror of KYC outcome — use `kycVerificationStatus`. */
  verificationStatus: "pending" | "verified" | "rejected";
  onboardingVerificationStatus?: OnboardingVerificationStatus;
  kycVerificationStatus?: KycVerificationStatus;
  onboardingSubmittedAt?: string | null;
  onboardingReviewNotes?: string | null;
  onboardingReviewHistory?: Array<{ status: string; at: string; note?: string | null }>;
  legalContactName: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  website?: string | null;
  registeredAddress: string | null;
  ownerUserId: string;
  ownerEmail: string;
  staffCount?: number;
  locationCount?: number;
  /** Sum of successful tip amounts (EUR) for this business */
  totalTipsEur?: number;
  /** Count of successful tips for this business */
  successTipCount?: number;
  logoPath?: string | null;
  verificationDocumentPath?: string | null;
  subscriptionTier?: "basic" | "premium" | "enterprise";
  subscriptionStatus?: string | null;
  cancelAtPeriodEnd?: boolean;
  hasCompletedOnboarding?: boolean;
  kycDocuments?: {
    registration?: string | null;
    address?: string | null;
    governmentId?: string | null;
    additional?: string[];
  };
  kycSubmittedAt?: string | null;
  kycReviewNotes?: string | null;
  kycReviewHistory?: Array<{ status: string; at: string; note?: string | null }>;
  kycHoursPending?: number | null;
  kycSlaBreached?: boolean;
  /** Owner account creation — proxy for business registration date */
  registeredAt?: string | null;
  /** When false, the owner account is suspended */
  ownerIsActive?: boolean;
  operationalStatus?: PlatformBusinessOperationalStatus;
  employeePayoutAccounts?: Array<{
    employeeId: string;
    name: string;
    connectionState: EmployeePayoutConnectionState;
    accountSuffix: string | null;
  }>;
  /** Venue's own Stripe Connect account (guests can tip only once it is ready). */
  businessStripeConnect?: {
    connectionState: EmployeePayoutConnectionState;
    ready: boolean;
    reminderSentAt: string | null;
  };
}

/** Platform admin: inbox + push to the venue manager to finish Stripe (max one per venue per 24 h). */
export async function remindPlatformBusinessToConnectStripe(
  businessId: string,
): Promise<{ sent: true; started: boolean }> {
  return apiRequest(
    apiPath(`/api/platform/businesses/${encodeURIComponent(businessId)}/stripe-connect-reminder`),
    {
      method: "POST",
      headers: getHeaders(),
      body: JSON.stringify({}),
      credentials: "include",
    },
  );
}

export type PlatformBusinessStatusFilter =
  | "all"
  | "verified"
  | "pending_review"
  | "awaiting_upload"
  | "sla_breach"
  | "rejected"
  | "suspended"
  | "inactive"
  | "draft"
  | "submitted"
  | "approved"
  | "not_started";

export type PlatformBusinessDatePreset =
  | "all"
  | "today"
  | "last_7"
  | "last_30"
  | "this_month"
  | "last_month"
  | "custom";

export type PlatformBusinessTipsFilter =
  | "all"
  | "zero"
  | "1_500"
  | "501_5000"
  | "5001_plus"
  | "highest"
  | "lowest";

export type PlatformBusinessSort =
  | "newest"
  | "oldest"
  | "tips_high"
  | "tips_low"
  | "name_asc"
  | "name_desc";

export type PlatformBusinessListParams = {
  q?: string;
  status?: PlatformBusinessStatusFilter;
  workflow?: "onboarding" | "kyc";
  date?: PlatformBusinessDatePreset;
  dateFrom?: string;
  dateTo?: string;
  tips?: PlatformBusinessTipsFilter;
  sort?: PlatformBusinessSort;
  take?: number;
  skip?: number;
  page?: number;
};

export type PlatformBusinessListResult = {
  businesses: PlatformBusinessRow[];
  total?: number;
  warning?: string;
};

export type KycQueueMetrics = {
  pendingReview: number;
  slaBreached: number;
  awaitingUpload: number;
  verified: number;
  slaHours: number;
};

export type OnboardingQueueMetrics = {
  draft: number;
  submitted: number;
  approved: number;
  rejected: number;
  /** Onboarding approved + KYC verified — hidden in MVP until KYC ships. */
  fullyVerified?: number;
};

export async function fetchKycQueueMetrics(): Promise<KycQueueMetrics> {
  return apiRequest<KycQueueMetrics>(apiPath("/api/platform/kyc/metrics"), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function fetchOnboardingQueueMetrics(): Promise<OnboardingQueueMetrics> {
  return apiRequest<OnboardingQueueMetrics>(apiPath("/api/platform/onboarding/metrics"), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export type PlatformAdminPayoutScheduleContext = {
  businessId: string;
  businessName: string;
  timezone: string;
  business: {
    subjectKind: "business" | "employee";
    subjectId: string;
    subjectName: string;
    stripeAccountId: string | null;
    careTipSchedule: string;
    stripeScheduleInterval: string | null;
    careTipControlled: boolean;
    executionLabel: "stripe_automatic" | "caretip_scheduled" | "manual_no_caretip_run";
    nextScheduledPayoutAt: string | null;
    timezone: string;
    lastPayoutCreatedAt: string | null;
    lastPayoutStatus: string | null;
    lastPayoutAmountCents: number | null;
  };
  employees: PlatformAdminPayoutScheduleContext["business"][];
};

export async function fetchPlatformBusinessPayoutScheduleContext(
  businessId: string,
): Promise<PlatformAdminPayoutScheduleContext> {
  return apiRequest<PlatformAdminPayoutScheduleContext>(
    apiPath(`/api/platform/businesses/${encodeURIComponent(businessId)}/payout-schedule-context`),
    { headers: getHeaders(), credentials: "include" },
  );
}

export type ScheduledPayoutOpsType = "employee" | "business";

export type ScheduledPayoutOpsListItem = {
  id: string;
  payoutType: ScheduledPayoutOpsType;
  businessId: string;
  businessName: string;
  employeeId: string | null;
  employeeName: string | null;
  scheduleWindowKey: string;
  amountCents: number;
  currency: string;
  status: string;
  failureClassification: string | null;
  blockedReason: string | null;
  reconciliationStatus: string;
  attemptCount: number;
  maxAttempts: number;
  nextRetryAt: string | null;
  stripePayoutIdMasked: string | null;
  stripeAccountSuffix: string | null;
  claimActive: boolean;
  claimStale: boolean;
  manualInterventionRequired: boolean;
  payoutMethod: "instant" | "standard" | "unknown";
  createdAt: string;
  updatedAt: string;
};

export type ScheduledPayoutOpsDetail = ScheduledPayoutOpsListItem & {
  correlationId: string | null;
  failureCode: string | null;
  failureMessageSanitized: string | null;
  stripeErrorCode: string | null;
  stripeErrorType: string | null;
  stripeHttpStatus: number | null;
  stripeRequestId: string | null;
  claimClaimedAt: string | null;
  relatedConnectPayoutAdminPath: string | null;
  allowedActions: Array<"reconcile" | "run_recovery" | "manual_attachment" | "view_runbook" | "view_connect_payout">;
  auditTrail: Array<{ at: string; action: string; actorUserId: string | null }>;
};

export type ScheduledPayoutOpsSummary = {
  asOf: string;
  counts: {
    awaitingProcessing: number;
    failedOrBlocked: number;
    reconciliationOpen: number;
    retryScheduled: number;
    retryExhausted: number;
    submittedToStripe: number;
    skippedZeroBalance: number;
    claimActive: number;
    manualInterventionRequired: number;
  };
};

export type ScheduledPayoutOpsMutationResult = {
  status: "completed" | "blocked" | "inconclusive" | "failed";
  outcome?: string;
  stripePayoutId?: string;
  blockedReason?: string;
  reason?: string;
  message?: string;
  code?: string;
  ledgerMutationMayHaveOccurred?: boolean;
  auditRecorded?: boolean;
};

export async function fetchScheduledPayoutOpsSummary(): Promise<ScheduledPayoutOpsSummary> {
  return apiRequest<ScheduledPayoutOpsSummary>(
    apiPath("/api/platform/scheduled-payout-operations/summary"),
    { headers: getHeaders(), credentials: "include" },
  );
}

export async function fetchScheduledPayoutOpsList(params: {
  take?: number;
  skip?: number;
  q?: string;
  payoutType?: ScheduledPayoutOpsType;
  businessId?: string;
  status?: string;
  reconciliationStatus?: string;
  manualOnly?: boolean;
  method?: "instant" | "standard" | "unknown";
}): Promise<{ total: number; items: ScheduledPayoutOpsListItem[] }> {
  const sp = new URLSearchParams();
  if (params.take != null) sp.set("take", String(params.take));
  if (params.skip != null) sp.set("skip", String(params.skip));
  if (params.q) sp.set("q", params.q);
  if (params.payoutType) sp.set("payoutType", params.payoutType);
  if (params.businessId) sp.set("businessId", params.businessId);
  if (params.status) sp.set("status", params.status);
  if (params.reconciliationStatus) sp.set("reconciliationStatus", params.reconciliationStatus);
  if (params.manualOnly) sp.set("manualOnly", "true");
  if (params.method) sp.set("method", params.method);
  const qs = sp.toString();
  return apiRequest(apiPath(`/api/platform/scheduled-payout-operations${qs ? `?${qs}` : ""}`), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function fetchScheduledPayoutOpsDetail(
  payoutType: ScheduledPayoutOpsType,
  ledgerId: string,
): Promise<ScheduledPayoutOpsDetail> {
  return apiRequest<ScheduledPayoutOpsDetail>(
    apiPath(
      `/api/platform/scheduled-payout-operations/${encodeURIComponent(payoutType)}/${encodeURIComponent(ledgerId)}`,
    ),
    { headers: getHeaders(), credentials: "include" },
  );
}

export async function postScheduledPayoutOpsReconcile(
  payoutType: ScheduledPayoutOpsType,
  ledgerId: string,
): Promise<ScheduledPayoutOpsMutationResult> {
  return apiRequest(
    apiPath(
      `/api/platform/scheduled-payout-operations/${encodeURIComponent(payoutType)}/${encodeURIComponent(ledgerId)}/reconcile`,
    ),
    { method: "POST", headers: getHeaders(), credentials: "include", body: JSON.stringify({}) },
  );
}

export async function postScheduledPayoutOpsRunRecovery(
  payoutType: ScheduledPayoutOpsType,
  ledgerId: string,
): Promise<ScheduledPayoutOpsMutationResult> {
  return apiRequest(
    apiPath(
      `/api/platform/scheduled-payout-operations/${encodeURIComponent(payoutType)}/${encodeURIComponent(ledgerId)}/run-recovery`,
    ),
    { method: "POST", headers: getHeaders(), credentials: "include", body: JSON.stringify({}) },
  );
}

export async function updatePlatformBusinessKycReviewNotes(
  businessId: string,
  notes: string | null,
): Promise<{ success: boolean; business: PlatformBusinessRow }> {
  return apiRequest(apiPath(`/api/platform/businesses/${encodeURIComponent(businessId)}/kyc-review-notes`), {
    method: "PATCH",
    headers: getHeaders(),
    body: JSON.stringify({ notes }),
    credentials: "include",
  });
}

export async function fetchPlatformBusinesses(): Promise<{ businesses: PlatformBusinessRow[] }>;
export async function fetchPlatformBusinesses(
  params: PlatformBusinessListParams,
): Promise<PlatformBusinessListResult>;
export async function fetchPlatformBusinesses(
  params?: PlatformBusinessListParams,
): Promise<PlatformBusinessListResult> {
  if (!params || Object.keys(params).length === 0) {
    const cacheKey = "platform:businesses";
    const inflight = platformBusinessesInflight.get(cacheKey);
    if (inflight) return inflight;
    const promise = apiRequest<{ businesses: PlatformBusinessRow[] }>(apiPath("/api/platform/businesses"), {
      headers: getHeaders(),
      credentials: "include",
    }).finally(() => {
      if (platformBusinessesInflight.get(cacheKey) === promise) platformBusinessesInflight.delete(cacheKey);
    });
    platformBusinessesInflight.set(cacheKey, promise);
    return promise;
  }

  const search = new URLSearchParams();
  if (params.q?.trim()) search.set("q", params.q.trim());
  if (params.status && params.status !== "all") search.set("status", params.status);
  if (params.workflow) search.set("workflow", params.workflow);
  if (params.date && params.date !== "all") search.set("date", params.date);
  if (params.dateFrom) search.set("dateFrom", params.dateFrom);
  if (params.dateTo) search.set("dateTo", params.dateTo);
  if (params.tips && params.tips !== "all") search.set("tips", params.tips);
  if (params.sort && params.sort !== "newest") search.set("sort", params.sort);
  search.set("take", String(params.take ?? 25));
  if (params.skip != null) search.set("skip", String(params.skip));
  if (params.page != null && params.page > 0) search.set("page", String(params.page));
  const qs = search.toString();
  return apiRequest<PlatformBusinessListResult>(apiPath(`/api/platform/businesses?${qs}`), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export type PlatformVerificationAction = "verified" | "rejected" | "pending";
export type PlatformOnboardingVerificationAction = "approved" | "rejected";

export async function updatePlatformBusinessOnboardingStatus(
  businessId: string,
  status: PlatformOnboardingVerificationAction,
  reviewNote?: string,
): Promise<void> {
  await apiRequest(apiPath(`/api/platform/businesses/${encodeURIComponent(businessId)}/verify-onboarding`), {
    method: "PATCH",
    headers: getHeaders(),
    body: JSON.stringify({ status, ...(reviewNote?.trim() ? { reviewNote: reviewNote.trim() } : {}) }),
    credentials: "include",
  });
  clearPlatformDashboardClientCache();
}

export type PlatformBusinessOperationalAction = "active" | "suspended" | "inactive";

export async function updatePlatformBusinessOperationalStatus(
  businessId: string,
  status: PlatformBusinessOperationalAction,
  reviewNote?: string,
): Promise<void> {
  await apiRequest(
    apiPath(`/api/platform/businesses/${encodeURIComponent(businessId)}/operational-status`),
    {
      method: "PATCH",
      headers: getHeaders(),
      body: JSON.stringify({
        status,
        ...(reviewNote?.trim() ? { reviewNote: reviewNote.trim() } : {}),
      }),
      credentials: "include",
    },
  );
  clearPlatformDashboardClientCache();
}

export async function softDeletePlatformBusiness(
  businessId: string,
  reason?: string,
): Promise<void> {
  await apiRequest(apiPath(`/api/platform/businesses/${encodeURIComponent(businessId)}/soft-delete`), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify({ ...(reason?.trim() ? { reason: reason.trim() } : {}) }),
    credentials: "include",
  });
  clearPlatformDashboardClientCache();
}

export async function updatePlatformBusinessKycStatus(
  businessId: string,
  status: PlatformVerificationAction,
  reviewNote?: string,
): Promise<void> {
  await apiRequest(apiPath(`/api/platform/businesses/${encodeURIComponent(businessId)}/verify-kyc`), {
    method: "PATCH",
    headers: getHeaders(),
    body: JSON.stringify({ status, ...(reviewNote?.trim() ? { reviewNote: reviewNote.trim() } : {}) }),
    credentials: "include",
  });
}

export async function updatePlatformBusinessVerificationStatus(
  businessId: string,
  status: PlatformVerificationAction,
  reviewNote?: string,
): Promise<void> {
  await updatePlatformBusinessKycStatus(businessId, status, reviewNote);
}

/** Approve business KYC (verified). */
export async function verifyPlatformBusiness(businessId: string): Promise<void> {
  await updatePlatformBusinessVerificationStatus(businessId, "verified");
}

export async function fetchPlatformBusiness(
  businessId: string
): Promise<{ business: PlatformBusinessRow }> {
  return apiRequest(apiPath(`/api/platform/businesses/${encodeURIComponent(businessId)}`), {
    headers: getHeaders(),
    credentials: "include",
  });
}

/** Slice G — category-specific legal hold (platform-admin APIs). Matches backend LEGAL_HOLD_API_CATEGORIES. */
export const PLATFORM_LEGAL_HOLD_CATEGORIES = [
  "financial",
  "payment",
  "kyc",
  "audit",
  "support",
  "analytics",
  "guest",
  "staff_pii",
  "billing",
  "notify",
  "profile",
  "staff-profile",
] as const;

export type PlatformLegalHoldCategory = (typeof PLATFORM_LEGAL_HOLD_CATEGORIES)[number];

export type PlatformLegalHoldState = {
  subjectType: "user" | "business";
  subjectId: string;
  legalHold: boolean;
  legalHoldReason: string | null;
  legalHoldCategories: string[];
  legalHoldSetAt: string | null;
  legalHoldSetByUserId: string | null;
};

export async function fetchPlatformUserLegalHold(
  userId: string,
): Promise<PlatformLegalHoldState> {
  return apiRequest(apiPath(`/api/platform/users/${encodeURIComponent(userId)}/legal-hold`), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function setPlatformUserLegalHold(
  userId: string,
  input: { reason: string; categories: string[] },
): Promise<PlatformLegalHoldState> {
  return apiRequest(apiPath(`/api/platform/users/${encodeURIComponent(userId)}/legal-hold`), {
    method: "PUT",
    headers: getHeaders(),
    body: JSON.stringify({
      reason: input.reason,
      categories: input.categories,
    }),
    credentials: "include",
  });
}

export async function clearPlatformUserLegalHold(
  userId: string,
): Promise<PlatformLegalHoldState> {
  return apiRequest(apiPath(`/api/platform/users/${encodeURIComponent(userId)}/legal-hold`), {
    method: "DELETE",
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function fetchPlatformBusinessLegalHold(
  businessId: string,
): Promise<PlatformLegalHoldState> {
  return apiRequest(
    apiPath(`/api/platform/businesses/${encodeURIComponent(businessId)}/legal-hold`),
    {
      headers: getHeaders(),
      credentials: "include",
    },
  );
}

export async function setPlatformBusinessLegalHold(
  businessId: string,
  input: { reason: string; categories: string[] },
): Promise<PlatformLegalHoldState> {
  return apiRequest(
    apiPath(`/api/platform/businesses/${encodeURIComponent(businessId)}/legal-hold`),
    {
      method: "PUT",
      headers: getHeaders(),
      body: JSON.stringify({
        reason: input.reason,
        categories: input.categories,
      }),
      credentials: "include",
    },
  );
}

export async function clearPlatformBusinessLegalHold(
  businessId: string,
): Promise<PlatformLegalHoldState> {
  return apiRequest(
    apiPath(`/api/platform/businesses/${encodeURIComponent(businessId)}/legal-hold`),
    {
      method: "DELETE",
      headers: getHeaders(),
      credentials: "include",
    },
  );
}

/** Platform-admin–only subject lookup for Legal Hold UI (minimal fields). */
export type PlatformLegalHoldSubjectHit = {
  id: string;
  label: string;
  secondary: string | null;
  subjectType: "user" | "business";
};

export async function searchPlatformLegalHoldSubjects(input: {
  type: "user" | "business";
  q: string;
}): Promise<{ items: PlatformLegalHoldSubjectHit[] }> {
  const q = input.q.trim();
  if (!q) return { items: [] };
  const params = new URLSearchParams({
    type: input.type,
    q,
  });
  return apiRequest(apiPath(`/api/platform/legal-hold/subjects?${params.toString()}`), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export interface PlatformAuditLogRow {
  id: string;
  action: string;
  userId: string;
  userEmail: string;
  metadata: string | null;
  createdAt: string;
}

export async function fetchPlatformAuditLogs(params: {
  take?: number;
  skip?: number;
}): Promise<{ items: PlatformAuditLogRow[]; total: number }> {
  const sp = new URLSearchParams();
  if (params.take != null) sp.set("take", String(params.take));
  if (params.skip != null) sp.set("skip", String(params.skip));
  const qs = sp.toString();
  return apiRequest(apiPath(`/api/platform/audit-logs${qs ? `?${qs}` : ""}`), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function updatePlatformBusinessKyc(
  businessId: string,
  body: {
    legalContactName?: string | null;
    contactEmail?: string | null;
    contactPhone?: string | null;
    website?: string | null;
    registeredAddress?: string | null;
  }
): Promise<{ success: boolean; business: PlatformBusinessRow }> {
  return apiRequest(apiPath(`/api/platform/businesses/${encodeURIComponent(businessId)}`), {
    method: "PATCH",
    headers: getHeaders(),
    body: JSON.stringify(body),
    credentials: "include",
  });
}

export async function updatePlatformBusinessSubscriptionTier(
  businessId: string,
  subscriptionTier: "basic" | "premium" | "enterprise",
): Promise<{ success: boolean; business: PlatformBusinessRow }> {
  return apiRequest(
    apiPath(`/api/platform/businesses/${encodeURIComponent(businessId)}/subscription-tier`),
    {
      method: "PATCH",
      headers: getHeaders(),
      body: JSON.stringify({ subscriptionTier }),
      credentials: "include",
    },
  );
}

export type SponsoredAccessGrantStatus = "pending" | "active" | "revoked" | "expired";

export type SponsoredCapabilityProfileKey = "starter" | "business" | "enterprise";

export interface SponsoredAccessGrant {
  id: string;
  businessId: string;
  programmeKey: string;
  programmeLabelKey: string;
  capabilityProfileKey: string | null;
  effectiveProfileKey: SponsoredCapabilityProfileKey | null;
  status: SponsoredAccessGrantStatus;
  approvedAt: string | null;
  approvedByUserId: string | null;
  approvedByEmail: string | null;
  expiresAt: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SponsoredProgrammeOption {
  programmeKey: string;
  profileKey: SponsoredCapabilityProfileKey;
  labelKey: string;
}

export interface SponsoredCapabilityProfileOption {
  profileKey: SponsoredCapabilityProfileKey;
  labelKey: string;
}

export async function fetchSponsoredProgrammes(): Promise<{
  programmes: SponsoredProgrammeOption[];
  capabilityProfiles: SponsoredCapabilityProfileOption[];
}> {
  return apiRequest(apiPath("/api/platform/sponsored-access/programmes"), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function fetchBusinessSponsoredAccess(
  businessId: string,
): Promise<{ grants: SponsoredAccessGrant[] }> {
  return apiRequest(
    apiPath(`/api/platform/businesses/${encodeURIComponent(businessId)}/sponsored-access`),
    { headers: getHeaders(), credentials: "include" },
  );
}

export async function createBusinessSponsoredAccess(
  businessId: string,
  body: {
    programmeKey: string;
    capabilityProfileKey?: SponsoredCapabilityProfileKey | null;
    notes?: string | null;
    expiresAt?: string | null;
    activate?: boolean;
  },
): Promise<{ grant: SponsoredAccessGrant }> {
  return apiRequest(
    apiPath(`/api/platform/businesses/${encodeURIComponent(businessId)}/sponsored-access`),
    {
      method: "POST",
      headers: getHeaders(),
      body: JSON.stringify(body),
      credentials: "include",
    },
  );
}

export async function updateBusinessSponsoredAccess(
  businessId: string,
  grantId: string,
  body: {
    programmeKey?: string;
    capabilityProfileKey?: SponsoredCapabilityProfileKey | null;
    notes?: string | null;
    expiresAt?: string | null;
    clearExpiresAt?: boolean;
  },
): Promise<{ grant: SponsoredAccessGrant }> {
  return apiRequest(
    apiPath(
      `/api/platform/businesses/${encodeURIComponent(businessId)}/sponsored-access/${encodeURIComponent(grantId)}`,
    ),
    {
      method: "PATCH",
      headers: getHeaders(),
      body: JSON.stringify(body),
      credentials: "include",
    },
  );
}

export async function activateBusinessSponsoredAccess(
  businessId: string,
  grantId: string,
): Promise<{ grant: SponsoredAccessGrant }> {
  return apiRequest(
    apiPath(
      `/api/platform/businesses/${encodeURIComponent(businessId)}/sponsored-access/${encodeURIComponent(grantId)}/activate`,
    ),
    { method: "POST", headers: getHeaders(), credentials: "include" },
  );
}

export async function revokeBusinessSponsoredAccess(
  businessId: string,
  grantId: string,
): Promise<{ grant: SponsoredAccessGrant }> {
  return apiRequest(
    apiPath(
      `/api/platform/businesses/${encodeURIComponent(businessId)}/sponsored-access/${encodeURIComponent(grantId)}/revoke`,
    ),
    { method: "POST", headers: getHeaders(), credentials: "include" },
  );
}

export async function uploadPlatformBusinessLogo(
  businessId: string,
  file: File
): Promise<{ success: boolean; path: string }> {
  const check = validateImageFileForUpload(file);
  if (!check.ok) {
    throw new Error(toUserFriendlyMessage(new Error(check.message)));
  }
  const form = new FormData();
  form.append("file", file);
  return apiRequest(apiPath(`/api/platform/businesses/${encodeURIComponent(businessId)}/logo`), {
    method: "POST",
    headers: getAuthHeadersOnly(),
    body: form,
    credentials: "include",
  });
}

export async function uploadPlatformBusinessVerification(
  businessId: string,
  file: File
): Promise<{ success: boolean; path: string }> {
  const form = new FormData();
  form.append("file", file);
  return apiRequest(
    apiPath(`/api/platform/businesses/${encodeURIComponent(businessId)}/verification-document`),
    {
      method: "POST",
      headers: getAuthHeadersOnly(),
      body: form,
      credentials: "include",
    }
  );
}

export async function impersonateManagerAPI(businessId: string): Promise<AuthResponse> {
  return apiRequest<AuthResponse>(apiPath("/api/platform/impersonate"), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify({ businessId }),
    credentials: "include",
  });
}

export type LandingAiDiagnosticsResponse = {
  config: {
    openAiConfigured: boolean;
    model: string;
    keySource: "landing" | "shared" | "none";
  };
  metrics: {
    totalChats: number;
    openAiSuccess: number;
    openAiFailures: number;
    fallbackCount: number;
    quotaFailures: number;
    timeoutFailures: number;
    networkFailures: number;
    openAiSuccessRate: number;
    fallbackRate: number;
    quotaFailureRate: number;
    lastOpenAiSuccessAt: string | null;
    lastFallbackAt: string | null;
    lastFallbackReason: string | null;
    lastOpenAiHttpStatus: number | null;
  };
  probe: {
    reachable: boolean;
    httpStatus?: number;
    errorHint?: string;
  };
};

export async function fetchLandingAiDiagnostics(): Promise<LandingAiDiagnosticsResponse> {
  return apiRequest<LandingAiDiagnosticsResponse>(apiPath("/api/landing-ai/diagnostics"), {
    headers: getHeaders(),
    credentials: "include",
  });
}

// —— Sprint 7: Commercial maturity ——

export type FeatureUtilizationRow = {
  featureKey: string;
  hits30d: number;
  lastUsedAt: string | null;
  source: "tracked" | "inferred";
};

export type UpgradeOpportunity = {
  id: string;
  suggestedTier: "premium" | "enterprise";
  reasonCode: string;
  evidence: Record<string, string | number>;
  sourceKpi: string;
  calculationPath: string;
};

export type RetentionRiskLevel = "low" | "medium" | "high";

export type RetentionSignal = {
  id: string;
  reasonCode: string;
  evidence: Record<string, string | number>;
  sourceKpi: string;
  calculationPath: string;
  severity: RetentionRiskLevel;
};

export type ManagerCommercialInsights = {
  utilization: FeatureUtilizationRow[];
  upgradeOpportunities: UpgradeOpportunity[];
  retention: { level: RetentionRiskLevel; signals: RetentionSignal[] };
  tier: "basic" | "premium" | "enterprise";
};

export async function fetchManagerCommercialInsights(): Promise<ManagerCommercialInsights> {
  return apiRequest<ManagerCommercialInsights>(apiPath("/api/business/commercial/insights"), {
    headers: getHeaders(),
    credentials: "include",
  });
}

export async function postCommercialFeatureUtilization(featureKeys: string[]): Promise<void> {
  await apiRequest(apiPath("/api/business/commercial/feature-utilization"), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify({ featureKeys }),
    credentials: "include",
  });
}

export type SubscriptionIntelligence = {
  periodDays: number;
  upgrades: number;
  downgrades: number;
  cancellationsScheduled: number;
  paymentFailures: number;
  renewalsSucceeded: number;
  activeSubscriptions: number;
  cancelAtPeriodEnd: number;
  trialing: number;
  pastDue: number;
  byTier: { basic: number; premium: number; enterprise: number };
};

export type PlatformCommercialBusinessInsight = {
  businessId: string;
  name: string;
  tier: string;
  segment: "growth" | "at_risk" | "premium_opportunity" | "enterprise_candidate";
  reasonCode: string;
  evidence: Record<string, string | number>;
};

export type PlatformCommercialIntelligence = {
  subscription: SubscriptionIntelligence;
  enterpriseReadiness: {
    score: number;
    maxScore: number;
    checks: Array<{ id: string; passed: boolean; label: string }>;
  };
  segments: {
    growthCandidates: PlatformCommercialBusinessInsight[];
    atRisk: PlatformCommercialBusinessInsight[];
    premiumOpportunities: PlatformCommercialBusinessInsight[];
    enterpriseCandidates: PlatformCommercialBusinessInsight[];
  };
};

export async function fetchPlatformCommercialIntelligence(): Promise<PlatformCommercialIntelligence> {
  const cacheKey = "platform:commercial-intelligence";
  const inflight = platformCommercialInflight.get(cacheKey);
  if (inflight) return inflight;
  const promise = apiRequest<PlatformCommercialIntelligence>(
    apiPath("/api/platform/commercial-intelligence"),
    {
      headers: getHeaders(),
      credentials: "include",
    },
  ).finally(() => {
    if (platformCommercialInflight.get(cacheKey) === promise) platformCommercialInflight.delete(cacheKey);
  });
  platformCommercialInflight.set(cacheKey, promise);
  return promise;
}

export type PlatformSubscriptionActivityFilter =
  | "all"
  | "successful"
  | "failed"
  | "trialing"
  | "active"
  | "cancelled"
  | "past_due";

export type PlatformSubscriptionPaymentStatus = "succeeded" | "failed" | "pending" | "none";

export type PlatformSubscriptionOverview = {
  active: number;
  trialing: number;
  successful: number;
  failed: number;
  cancelled: number;
  expired: number;
};

export type PlatformSubscriptionWidgets = {
  successRatePercent: number;
  failedPaymentsToday: number;
  failedPaymentsThisWeek: number;
  trialsEndingSoon: number;
  renewalsDueToday: number;
};

export type PlatformSubscriptionMonitoring = {
  overview: PlatformSubscriptionOverview;
  widgets: PlatformSubscriptionWidgets;
  periodDays: number;
};

export type PlatformSubscriptionActivityRow = {
  businessId: string;
  businessName: string;
  contactEmail: string | null;
  planKey: string;
  billingCycle: string;
  status: SubscriptionStatus;
  paymentStatus: PlatformSubscriptionPaymentStatus;
  amountCents: number | null;
  billingPeriodEnd: string | null;
  activityAt: string;
  lastPaymentAttemptAt: string | null;
};

export type PlatformSubscriptionActivityResult = {
  items: PlatformSubscriptionActivityRow[];
  total: number;
};

const platformSubscriptionInflight = new Map<string, Promise<unknown>>();

export async function fetchPlatformSubscriptionMonitoring(
  days = 30,
): Promise<PlatformSubscriptionMonitoring> {
  const cacheKey = `platform:subscriptions:monitoring:${days}`;
  const inflight = platformSubscriptionInflight.get(cacheKey);
  if (inflight) return inflight as Promise<PlatformSubscriptionMonitoring>;
  const promise = apiRequest<PlatformSubscriptionMonitoring>(
    apiPath(`/api/platform/subscriptions/monitoring?days=${days}`),
    {
      headers: getHeaders(),
      credentials: "include",
    },
  ).finally(() => {
    if (platformSubscriptionInflight.get(cacheKey) === promise) {
      platformSubscriptionInflight.delete(cacheKey);
    }
  });
  platformSubscriptionInflight.set(cacheKey, promise);
  return promise;
}

export async function fetchPlatformSubscriptionActivity(params: {
  filter?: PlatformSubscriptionActivityFilter;
  q?: string;
  take?: number;
  skip?: number;
  sort?: "date" | "business" | "status" | "amount";
  sortDir?: "asc" | "desc";
}): Promise<PlatformSubscriptionActivityResult> {
  const search = new URLSearchParams();
  if (params.filter && params.filter !== "all") search.set("filter", params.filter);
  if (params.q?.trim()) search.set("q", params.q.trim());
  search.set("take", String(params.take ?? 25));
  search.set("skip", String(params.skip ?? 0));
  if (params.sort) search.set("sort", params.sort);
  if (params.sortDir) search.set("sortDir", params.sortDir);
  const qs = search.toString();
  return apiRequest<PlatformSubscriptionActivityResult>(
    apiPath(`/api/platform/subscriptions/activity?${qs}`),
    {
      headers: getHeaders(),
      credentials: "include",
    },
  );
}

// ─── Platform admin: Stripe disputes ───
/** Raw Stripe statuses as stored by the backend sync. Never edited in CareTip. */
export type StripeDisputeStatus =
  | "warning_needs_response"
  | "warning_under_review"
  | "warning_closed"
  | "needs_response"
  | "under_review"
  | "won"
  | "lost"
  | string;

export type PlatformDisputeView =
  | "all"
  | "open"
  | "needs_evidence"
  | "deadline_soon"
  | "awaiting_decision"
  | "won"
  | "lost"
  | "funds_withdrawn"
  | "funds_reinstated"
  | "recovery_attention"
  | "sync_errors";

export type PlatformDisputeListItem = {
  id: string;
  stripeDisputeId: string;
  stripeStatus: StripeDisputeStatus;
  stripeReason: string | null;
  amountCents: number;
  currency: string;
  livemode: boolean;
  subjectKind: string;
  businessId: string | null;
  businessName: string | null;
  evidenceDueBy: string | null;
  evidenceSubmissionCount: number;
  evidencePastDue: boolean;
  fundsWithdrawnCents: number;
  fundsReinstatedCents: number;
  investigationStatus: string;
  recoveryStatus: string;
  recoveredCents: number;
  stripeCreatedAt: string;
  lastStripeSyncAt: string;
  lastSyncError: string | null;
};

export type PlatformDisputeRecoveryAttempt = {
  id: string;
  stripeTransferId: string;
  amountCents: number;
  status: string;
  stripeReversalId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  completedAt: string | null;
  trigger: string;
  connectedAvailableCents: number | null;
  transferReversedBeforeCents: number | null;
};

export type DisputeRecoveryContext =
  | { recoverable: false }
  | {
      recoverable: true;
      transferId: string;
      transferAmountCents: number;
      transferReversedCents: number;
      transferRemainingCents: number;
      connectedAccountId: string | null;
      connectedAvailableCents: number | null;
      currency: string;
      targetCents: number;
      approvedCents: number | null;
      recoveredForThisDisputeCents: number;
      outstandingCents: number;
      reversalsForThisDispute: Array<{ id: string; amountCents: number; created: number | null }>;
      otherReversals: Array<{ id: string; amountCents: number; created: number | null; reason: string }>;
    };

export type DisputeRecoveryResult = {
  attemptId: string | null;
  status: string;
  amountCents: number;
  recoveredCents: number;
  targetCents: number;
  outstandingCents: number;
  nextRetryAt: string | null;
  reason?: string;
};

export type ParticipantDisputeRecovery = {
  status: string;
  approvedCents: number;
  recoveredCents: number;
  outstandingCents: number;
  nextAttemptAt: string | null;
};

export type ParticipantDispute = {
  id: string;
  createdAt: string;
  amountCents: number;
  currency: string;
  outcome: "open" | "won" | "lost";
  fundsReinstated: boolean;
  paidTo?: "business" | "employee";
  employeeName?: string | null;
  recovery: ParticipantDisputeRecovery | null;
};

export type DisputeExplanationSource = "stripe" | "caretip_record" | "not_determinable";
export type DisputeExplanation = {
  happened: {
    amountCents: number;
    currency: string;
    paymentDate: string | null;
    paymentDateSource: DisputeExplanationSource;
    businessName: string | null;
    employeeName: string | null;
    subject: string;
  };
  confirmed: Array<{ code: string; params?: Record<string, string | number> }>;
  money: Array<{
    location: "platform" | "business_account" | "employee_account" | "bank" | "unknown";
    code: string;
    amountCents?: number;
    currency?: string;
    source: DisputeExplanationSource;
  }>;
  nextStep: string;
  adminAction: string;
  needsAttention: boolean;
  verification: { lastStripeSyncAt: string; stale: boolean; syncError: boolean; mixedCurrency: boolean };
};

export type PlatformDisputeDetail = PlatformDisputeListItem & {
  stripeChargeId: string | null;
  stripePaymentIntentId: string | null;
  chargeAmountCents: number | null;
  chargeAmountRefundedCents: number | null;
  destinationAccountId: string | null;
  destinationTransferId: string | null;
  applicationFeeCents: number | null;
  evidenceHasEvidence: boolean;
  disputeFeeCents: number;
  transactionId: string | null;
  physicalQrOrderId: string | null;
  internalNotes: string | null;
  evidenceDraft: Record<string, string> | null;
  evidenceDraftHash: string | null;
  evidenceDraftUpdatedAt: string | null;
  evidenceSubmittedAt: string | null;
  evidenceLastError: string | null;
  recoveryNote: string | null;
  recoveryExposureCents: number;
  /** Plain-language summary computed by the server; the page only translates it. */
  explanation: DisputeExplanation;
  recoveryApprovedCents: number | null;
  recoveryApprovedAt: string | null;
  recoveryApprovedByEmail: string | null;
  recoveryPolicyVersion: string | null;
  recoveryNextRetryAt: string | null;
  recoveryRetryCount: number;
  recoveryLastFailureCode: string | null;
  recoveryCancelledAt: string | null;
  recoveryCancelReason: string | null;
  recoveryTargetCents: number;
  evidenceVerifiedAt: string | null;
  evidenceVerificationMismatch: string[];
  business: { id: string; name: string } | null;
  employee: { id: string; name: string } | null;
  payable: {
    chargeModel: string;
    payableCents: number;
    transferredCents: number;
    reversedCents: number;
    refundedCents: number;
    disputedOpenCents: number;
    disputedLostCents: number;
    stripeTransferId: string | null;
  } | null;
  recoveryAttempts: PlatformDisputeRecoveryAttempt[];
};

export type EvidenceSuggestion = {
  draft: Record<string, string>;
  sources: Record<string, string>;
  facts: Array<{ label: string; value: string; source: string }>;
};

const platformDisputeOpts = (init?: RequestInit): RequestInit => ({
  ...init,
  headers: { ...getHeaders(), "Content-Type": "application/json" },
  credentials: "include",
});

export function fetchPlatformDisputes(params: { view?: PlatformDisputeView; q?: string; take?: number; skip?: number }) {
  const sp = new URLSearchParams();
  if (params.view && params.view !== "all") sp.set("view", params.view);
  if (params.q) sp.set("q", params.q);
  if (params.take != null) sp.set("take", String(params.take));
  if (params.skip != null) sp.set("skip", String(params.skip));
  const qs = sp.toString();
  return apiRequest<{ view: PlatformDisputeView; total: number; items: PlatformDisputeListItem[] }>(
    apiPath(`/api/platform/disputes${qs ? `?${qs}` : ""}`),
    platformDisputeOpts(),
  );
}

export function fetchPlatformDisputeSummary() {
  return apiRequest<Record<string, number>>(apiPath("/api/platform/disputes/summary"), platformDisputeOpts());
}

export function fetchPlatformDispute(id: string) {
  return apiRequest<PlatformDisputeDetail>(apiPath(`/api/platform/disputes/${encodeURIComponent(id)}`), platformDisputeOpts());
}

export function syncPlatformDispute(id: string) {
  return apiRequest<{ outcome: string }>(apiPath(`/api/platform/disputes/${encodeURIComponent(id)}/sync`), platformDisputeOpts({ method: "POST", body: "{}" }));
}

export function updatePlatformDisputeInternal(id: string, body: { investigationStatus?: string; internalNotes?: string | null }) {
  return apiRequest<{ ok: true }>(apiPath(`/api/platform/disputes/${encodeURIComponent(id)}/internal`), platformDisputeOpts({ method: "PATCH", body: JSON.stringify(body) }));
}

export function fetchDisputeEvidenceSuggestion(id: string) {
  return apiRequest<EvidenceSuggestion>(apiPath(`/api/platform/disputes/${encodeURIComponent(id)}/evidence/suggestion`), platformDisputeOpts());
}

export function saveDisputeEvidenceDraft(id: string, evidence: Record<string, string>) {
  return apiRequest<{ draft: Record<string, string>; hash: string; updatedAt: string }>(
    apiPath(`/api/platform/disputes/${encodeURIComponent(id)}/evidence/draft`),
    platformDisputeOpts({ method: "PUT", body: JSON.stringify({ evidence }) }),
  );
}

export function submitDisputeEvidence(id: string, reviewedHash: string) {
  return apiRequest<{ confirmed: boolean; verified: boolean; mismatched: string[]; stripeStatus: string; submissionCount: number }>(
    apiPath(`/api/platform/disputes/${encodeURIComponent(id)}/evidence/submit`),
    platformDisputeOpts({ method: "POST", body: JSON.stringify({ confirm: true, reviewedHash }) }),
  );
}

/** Admin approval of a recovery (explicit confirmation) followed by the first attempt. */
/** `code`: a fresh authenticator code. The server verifies it and accepts each code once. */
export function recoverPlatformDispute(id: string, code: string, amountCents?: number) {
  return apiRequest<DisputeRecoveryResult>(
    apiPath(`/api/platform/disputes/${encodeURIComponent(id)}/recovery`),
    platformDisputeOpts({ method: "POST", body: JSON.stringify({ confirm: true, code, ...(amountCents ? { amountCents } : {}) }) }),
  );
}

export function retryPlatformDisputeRecovery(id: string, code: string) {
  return apiRequest<DisputeRecoveryResult>(
    apiPath(`/api/platform/disputes/${encodeURIComponent(id)}/recovery/retry`),
    platformDisputeOpts({ method: "POST", body: JSON.stringify({ confirm: true, code }) }),
  );
}

export function cancelPlatformDisputeRecovery(id: string, reason: string) {
  return apiRequest<{ cancelled: boolean }>(
    apiPath(`/api/platform/disputes/${encodeURIComponent(id)}/recovery/cancel`),
    platformDisputeOpts({ method: "POST", body: JSON.stringify({ confirm: true, reason }) }),
  );
}

export function fetchPlatformDisputeRecoveryContext(id: string) {
  return apiRequest<DisputeRecoveryContext>(apiPath(`/api/platform/disputes/${encodeURIComponent(id)}/recovery/context`), platformDisputeOpts());
}

/** Business manager: disputes on tips paid at the signed-in business only. */
export function fetchMyBusinessDisputes() {
  return apiRequest<{ items: ParticipantDispute[] }>(apiPath("/api/me/connect/disputes"), platformDisputeOpts());
}

/** Employee: disputes on the signed-in employee's own tips only. */
export function fetchMyEmployeeDisputes() {
  return apiRequest<{ items: ParticipantDispute[] }>(apiPath("/api/me/employee-connect/disputes"), platformDisputeOpts());
}

// ───────── Platform admin lifecycle + sessions (admin security phase 2) ─────────

export type PlatformAdminRow = {
  id: string;
  email: string;
  isActive: boolean;
  accountStatus: string;
  emailVerified: boolean;
  twoFactorEnabled: boolean;
  passwordChangeRequired: boolean;
  usable: boolean;
  activeSessions: number;
  lastActiveAt: string | null;
  createdAt: string;
};

export type PlatformAdminLifecycleRequest = {
  id: string;
  kind: "invite" | "reactivate";
  status: "pending_approval" | "invited";
  email: string | null;
  targetUserId: string | null;
  reason: string;
  initiatedById: string;
  approvedById: string | null;
  expiresAt: string;
  inviteExpiresAt: string | null;
  createdAt: string;
};

export type PlatformAdminSession = {
  id: string;
  current: boolean;
  startedAt: string;
  lastUsedAt: string;
  expiresAt: string;
  userAgent: string | null;
  ipPrefix: string | null;
  sessionKind: string | null;
};

const postJson = (path: string, body: unknown) =>
  apiRequest<Record<string, unknown>>(apiPath(path), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify(body ?? {}),
    credentials: "include",
  });

export async function fetchPlatformAdmins(): Promise<{ admins: PlatformAdminRow[]; requests: PlatformAdminLifecycleRequest[] }> {
  return apiRequest(apiPath("/api/platform/admins"), { headers: getHeaders(), credentials: "include" });
}
export const requestPlatformAdminInvitation = (email: string, reason: string, code: string) =>
  postJson("/api/platform/admins/invitations", { email, reason, code });
export const requestPlatformAdminReactivation = (adminId: string, reason: string, code: string) =>
  postJson(`/api/platform/admins/${encodeURIComponent(adminId)}/reactivation-requests`, { reason, code });
export const deactivatePlatformAdminAPI = (adminId: string, reason: string, code: string) =>
  postJson(`/api/platform/admins/${encodeURIComponent(adminId)}/deactivate`, { reason, code });
export const revokePlatformAdminSessionsAPI = (adminId: string, reason: string, code: string) =>
  postJson(`/api/platform/admins/${encodeURIComponent(adminId)}/sessions/revoke`, { reason, code });
export const approvePlatformAdminLifecycleRequest = (requestId: string, code: string) =>
  postJson(`/api/platform/admin-lifecycle-requests/${encodeURIComponent(requestId)}/approve`, { code });
export const rejectPlatformAdminLifecycleRequest = (requestId: string, reason: string) =>
  postJson(`/api/platform/admin-lifecycle-requests/${encodeURIComponent(requestId)}/reject`, { reason });

export async function fetchMyPlatformSessions(): Promise<{ sessions: PlatformAdminSession[] }> {
  return apiRequest(apiPath("/api/platform/sessions/me"), { headers: getHeaders(), credentials: "include" });
}
export const revokeMyPlatformSession = (sessionId: string) =>
  postJson(`/api/platform/sessions/me/${encodeURIComponent(sessionId)}/revoke`, {});
export const revokeMyOtherPlatformSessions = () => postJson("/api/platform/sessions/me/revoke-others", {});

export async function inspectPlatformAdminInvitation(token: string): Promise<{ email: string; expiresAt: string }> {
  return apiRequest(apiPath("/api/auth/admin-invitations/inspect"), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify({ token }),
    credentials: "include",
  });
}
export async function acceptPlatformAdminInvitation(token: string, password: string): Promise<{ ok: true; email: string }> {
  return apiRequest(apiPath("/api/auth/admin-invitations/accept"), {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify({ token, password }),
    credentials: "include",
  });
}

// ───────── Two-person platform-admin MFA reset (Phase 1 endpoints) ─────────

export type AdminMfaResetRequestRow = {
  id: string;
  status: "pending" | "completed" | "rejected" | "expired";
  reason: string;
  initiatedById: string;
  approvedById: string | null;
  approvedAt: string | null;
  rejectedById: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  expiresAt: string;
  createdAt: string;
  target: { id: string; email: string };
};

export async function fetchAdminMfaResetRequests(): Promise<{ requests: AdminMfaResetRequestRow[] }> {
  return apiRequest(apiPath("/api/platform/admin-mfa-resets"), { headers: getHeaders(), credentials: "include" });
}
/** Opens a request for a platform-admin target (202 pending_approval); the server decides, never the UI. */
export const requestAdminMfaReset = (targetUserId: string, reason: string, code: string) =>
  postJson(`/api/platform/users/${encodeURIComponent(targetUserId)}/mfa-reset`, { reason, code });
export const approveAdminMfaReset = (requestId: string, code: string) =>
  postJson(`/api/platform/admin-mfa-resets/${encodeURIComponent(requestId)}/approve`, { code });
export const rejectAdminMfaReset = (requestId: string, reason: string) =>
  postJson(`/api/platform/admin-mfa-resets/${encodeURIComponent(requestId)}/reject`, { reason });
