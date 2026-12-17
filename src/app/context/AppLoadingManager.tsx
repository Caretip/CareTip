import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { IsolateProviderChildren } from "../lib/isolateProviderChildren";
import { AppBrandedLoadingScreen } from "../components/AppBrandedLoadingScreen";
import {
  APP_LOADING_PRIORITY,
  GLOBAL_OVERLAY_PRIORITIES,
  type AppLoadingPriority,
} from "../lib/appLoadingPriority";
import {
  traceGlobalLoaderBlocking,
  traceGlobalLoaderReady,
  traceGlobalOverlayDismissed,
} from "../lib/globalAppLoadingTrace";
import {
  HTML_BOOT_RETAIN_CAP_MS,
  beginHtmlBootBridgeExit,
  dismissHtmlBootAfterExitFade,
  dismissHtmlMarketingBootBridge,
  isHtmlBootElementPresent,
  setHtmlBootBridgeTagline,
  isProtectedAppShellCommitted,
  isProtectedAppShellHandoffPath,
  shouldMountReactBootOverlay,
  shouldRetainHtmlBootUntilLandingCommit,
} from "../lib/htmlMarketingBootBridge";
import { resolveInitialBootLoadingMessage } from "../lib/appLoadingContexts";
import type { TFunction } from "i18next";
import i18n, { readDocumentOrStoredLanguage } from "@/i18n/i18n";
import { traceLoaderRegistration, warnLoaderDiagDeadlock } from "../lib/loaderDiagFlags";
import {
  OVERLAY_EXIT_DEBOUNCE_MS,
  OVERLAY_FADE_MS,
  OVERLAY_SHOW_THRESHOLD_MS,
  resolveMinOverlayVisibleMs,
  shouldBypassOverlayShowThreshold,
} from "../lib/appLoadingTiming";
import {
  isAppLanguageChangeActive,
  subscribeAppLanguageChange,
} from "../lib/appLanguageLoading";
import {
  pickOverlayMessage,
  pickOverlayWinner,
  isTechnicalOverlayRegistration,
} from "../lib/appLoadingJourney";
import {
  markAppShellInteractive,
  shouldSuppressSoftNavGlobalOverlay,
} from "../lib/appShellLifecycle";
import {
  subscribeAuthLogoutTransition,
} from "../lib/authLogoutTransition";
import {
  subscribeAuthPostLoginTransition,
} from "../lib/authPostLoginTransition";
import { registerAuthSoftNavColdBootDismiss, shouldBlockOverlayDuringSignInHandoff } from "../lib/authSoftNavHandoff";
import { isPublicShellPath } from "../lib/publicRoutes";
import { isCustomerJourneyPath } from "../lib/appLoadingJourney";
import {
  getExternalStripeNavigationHoldMessage,
  isExternalStripeNavigationHoldOverlayActive,
  subscribeExternalStripeNavigationHold,
} from "../lib/externalStripeNavigationHold";
/** Block APP_INIT from re-opening the overlay shortly after a full dismiss (paint-ready race). */
const OVERLAY_REENTRY_LOCK_MS = 600;

type Registration = {
  key: string;
  priority: AppLoadingPriority;
  message?: string;
};

type AppLoadingActionsContextValue = {
  register: (
    key: string,
    priority: AppLoadingPriority,
    active: boolean,
    message?: string,
  ) => void;
  releaseAppBootOverlay: () => void;
  /** Public lazy routes: fade HTML boot only after the page has committed to the DOM. */
  completeHtmlBootAfterPublicPaint: () => () => void;
};

const AppLoadingActionsContext = createContext<AppLoadingActionsContextValue | null>(null);
const AppLoadingOverlayVisibleContext = createContext(false);

export function useAppLoadingRegistration(
  key: string,
  priority: AppLoadingPriority,
  active: boolean,
  message?: string,
): void {
  const ctx = useContext(AppLoadingActionsContext);
  const register = ctx?.register;

  useLayoutEffect(() => {
    if (!register) return;
    register(key, priority, active, message);
    return () => {
      register(key, priority, false);
    };
  }, [register, key, priority, active, message]);
}

/** Drop the initial app-boot registration (public routes render without the bootstrap overlay). */
export function useReleaseAppBootOverlay(): () => void {
  const ctx = useContext(AppLoadingActionsContext);
  return ctx?.releaseAppBootOverlay ?? (() => undefined);
}

/** Fade `#caretip-html-boot` after the public route has committed — never while `#root` is empty. */
export function useCompleteHtmlBootAfterPublicPaint(): () => void {
  const ctx = useContext(AppLoadingActionsContext);
  return ctx?.completeHtmlBootAfterPublicPaint ?? (() => () => undefined);
}

type OverlayPhase = "hidden" | "visible" | "exiting";

const BOOTSTRAP_KEY = "app-boot";
/** Safety net — never leave the initial bootstrap key as the only active overlay. */
const BOOTSTRAP_OVERLAY_MAX_MS = 15_000;

function readInitialPathname(): string {
  if (typeof window === "undefined") return "/";
  return window.location.pathname.split("?")[0]?.split("#")[0] ?? "/";
}

/**
 * Cold-boot overlay is for protected / guest-checkout journeys that have no
 * first-paint content yet. Public marketing, auth forms, and guest shells must
 * not wait on app-boot — HTML `#caretip-html-boot` already covers JS download.
 */
function shouldRegisterInitialAppBoot(pathname: string): boolean {
  return !isPublicShellPath(pathname);
}

function createInitialRegistrations(): Map<string, Registration> {
  const initial = new Map<string, Registration>();
  if (!shouldRegisterInitialAppBoot(readInitialPathname())) {
    return initial;
  }
  const lng = readDocumentOrStoredLanguage();
  initial.set(BOOTSTRAP_KEY, {
    key: BOOTSTRAP_KEY,
    priority: APP_LOADING_PRIORITY.AUTH,
    message: resolveInitialBootLoadingMessage(
      readInitialPathname(),
      ((key: string) => i18n.t(key, { lng })) as TFunction,
    ),
  });
  return initial;
}

function createInitialOverlayPhase(): OverlayPhase {
  if (!shouldRegisterInitialAppBoot(readInitialPathname())) return "hidden";
  return "visible";
}

function subscribeAuthIntentOverlay(onStoreChange: () => void): () => void {
  const unsubLogout = subscribeAuthLogoutTransition(onStoreChange);
  const unsubPostLogin = subscribeAuthPostLoginTransition(onStoreChange);
  return () => {
    unsubLogout();
    unsubPostLogin();
  };
}

/** Intentional auth handoffs — no branded overlay; destination renders naturally. */
function getAuthIntentOverlayKey(): null {
  return null;
}

function resolveAuthIntentOverlayMessage(
  _key: "auth-logout-transition" | "auth-post-login-transition",
): string {
  return "";
}

export function AppLoadingManagerProvider({ children }: { children: React.ReactNode }) {
  const languageChangeActive = useSyncExternalStore(
    subscribeAppLanguageChange,
    isAppLanguageChangeActive,
    () => false,
  );
  const initialColdBootPending = createInitialOverlayPhase() === "visible";
  const [registrations, setRegistrations] = useState<Map<string, Registration>>(createInitialRegistrations);
  const [overlayPhase, setOverlayPhase] = useState<OverlayPhase>(createInitialOverlayPhase);
  /**
   * Cold URL entry: HTML `#caretip-html-boot` is the only visual loader until fade-out.
   * React tracks readiness but must not mount a second CareTip screen on top.
   */
  const [htmlBootOwnsVisual, setHtmlBootOwnsVisual] = useState(() => isHtmlBootElementPresent());
  const htmlBootOwnsVisualRef = useRef(htmlBootOwnsVisual);
  htmlBootOwnsVisualRef.current = htmlBootOwnsVisual;
  const htmlBootHandoffStartedRef = useRef(false);
  const lastWinnerKeyRef = useRef<string | null>(initialColdBootPending ? BOOTSTRAP_KEY : null);
  const lastShownWinnerKeyRef = useRef<string | null>(initialColdBootPending ? BOOTSTRAP_KEY : null);
  const winnerRequestedRef = useRef(false);
  const exitDebounceRef = useRef<number | null>(null);
  const overlayDismissedAtRef = useRef(0);
  const overlayShownAtRef = useRef(initialColdBootPending ? Date.now() : 0);
  const minVisibleTimerRef = useRef<number | null>(null);
  const showThresholdTimerRef = useRef<number | null>(null);
  const initialColdBootPendingRef = useRef(initialColdBootPending);
  const initialBootMessage = createInitialRegistrations().get(BOOTSTRAP_KEY)?.message;
  const lastJourneyMessageRef = useRef<string | undefined>(initialBootMessage);

  /**
   * Soft-nav SPA work made MinimalRouteFallback transparent once the shell is interactive.
   * Logout/post-login must cover the previous route during RR transitions before layout-effect
   * registrars run — subscribe to the intent stores directly.
   */
  const authIntentOverlayKey = useSyncExternalStore(
    subscribeAuthIntentOverlay,
    getAuthIntentOverlayKey,
    () => null,
  );

  /** Only holds that asked for the overlay; an inline hand-off keeps the page on screen. */
  const externalStripeHoldActive = useSyncExternalStore(
    subscribeExternalStripeNavigationHold,
    isExternalStripeNavigationHoldOverlayActive,
    () => false,
  );

  const register = useCallback(
    (key: string, priority: AppLoadingPriority, active: boolean, message?: string) => {
      if (!GLOBAL_OVERLAY_PRIORITIES.has(priority) && active) {
        if (import.meta.env.DEV) {
          console.warn(
            `[GlobalAppLoading] "${key}" uses priority ${priority} — not a global overlay priority`,
          );
        }
      }

      if (active) {
        if (shouldBlockOverlayDuringSignInHandoff(key)) {
          if (import.meta.env.DEV) {
            console.info(
              `[GlobalAppLoading] Blocked overlay during Sign In handoff "${key}"`,
            );
          }
          return;
        }
        if (shouldSuppressSoftNavGlobalOverlay(key)) {
          if (import.meta.env.DEV) {
            console.info(
              `[GlobalAppLoading] Suppressed soft-nav overlay registration "${key}"`,
            );
          }
          return;
        }
        setRegistrations((prev) => {
          if (
            priority === APP_LOADING_PRIORITY.APP_INIT &&
            !prev.has(BOOTSTRAP_KEY) &&
            ![...prev.values()].some(
              (r) =>
                r.priority === APP_LOADING_PRIORITY.AUTH ||
                r.priority === APP_LOADING_PRIORITY.ROUTE_GUARD,
            ) &&
            overlayDismissedAtRef.current > 0 &&
            Date.now() - overlayDismissedAtRef.current < OVERLAY_REENTRY_LOCK_MS
          ) {
            if (import.meta.env.DEV) {
              console.info(
                `[GlobalAppLoading] Suppressed APP_INIT re-entry for "${key}" (post-dismiss lock)`,
              );
            }
            return prev;
          }
          if (prev.has(key)) {
            const existing = prev.get(key)!;
            if (existing.priority === priority && existing.message === message) {
              return prev;
            }
          }
          if (import.meta.env.DEV && GLOBAL_OVERLAY_PRIORITIES.has(priority)) {
            traceGlobalLoaderBlocking(key, priority);
            traceLoaderRegistration(key, true, priority);
          }
          const next = new Map(prev);
          next.set(key, { key, priority, message });
          if (key !== BOOTSTRAP_KEY && next.has(BOOTSTRAP_KEY)) {
            next.delete(BOOTSTRAP_KEY);
          }
          return next;
        });
        return;
      }

      setRegistrations((prev) => {
        if (!prev.has(key)) return prev;
        if (import.meta.env.DEV && GLOBAL_OVERLAY_PRIORITIES.has(priority)) {
          traceGlobalLoaderReady(key);
          traceLoaderRegistration(key, false, priority);
        }
        const next = new Map(prev);
        next.delete(key);
        return next;
      });
    },
    [],
  );

  const releaseAppBootOverlay = useCallback(() => {
    /* Clears app-boot registration only. HTML dismiss is owned by the overlay exit effect. */
    setRegistrations((prev) => {
      if (!prev.has(BOOTSTRAP_KEY)) return prev;
      const next = new Map(prev);
      next.delete(BOOTSTRAP_KEY);
      return next;
    });
  }, []);

  /**
   * Public `/` is a lazy chunk. Dismissing HTML boot when AppLoadingManager mounts
   * leaves MinimalRouteFallback (empty bg-background) for ~1s. Hand off only after
   * the public page commits under the boot node, then fade.
   */
  const completeHtmlBootAfterPublicPaint = useCallback((): (() => void) => {
    const pathname = readInitialPathname();
    const protectedHandoff = isProtectedAppShellHandoffPath(pathname);
    if (protectedHandoff && !isProtectedAppShellCommitted()) {
      return () => undefined;
    }
    if (!isHtmlBootElementPresent()) {
      htmlBootOwnsVisualRef.current = false;
      setHtmlBootOwnsVisual(false);
      if (!protectedHandoff || isProtectedAppShellCommitted()) {
        markAppShellInteractive();
      }
      return () => undefined;
    }
    // Crossfade: the destination is already painted under the boot cover, so the cover fades out
    // (pointer-events: none while it does) and is removed once the fade has really played. Removing it in
    // the same task as the fade started cut straight to the page. boot-locale.js allows the removal once
    // the exit has started, and dismissing twice is harmless.
    beginHtmlBootBridgeExit();
    htmlBootHandoffStartedRef.current = true;
    htmlBootOwnsVisualRef.current = false;
    setHtmlBootOwnsVisual(false);
    setOverlayPhase("hidden");
    markAppShellInteractive();
    dismissHtmlBootAfterExitFade();
    return () => undefined;
  }, []);

  useEffect(() => {
    let nested = false;
    const tryHandoff = () => {
      if (nested) return;
      nested = true;
      try {
        if (!isHtmlBootElementPresent()) {
          if (htmlBootOwnsVisualRef.current) {
            htmlBootOwnsVisualRef.current = false;
            setHtmlBootOwnsVisual(false);
            markAppShellInteractive();
          }
          return;
        }
        if (shouldRetainHtmlBootUntilLandingCommit()) return;
        completeHtmlBootAfterPublicPaint();
      } finally {
        nested = false;
      }
    };
    const mo = new MutationObserver(tryHandoff);
    mo.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [
        "data-caretip-route-ready",
        "data-caretip-dashboard-ready",
        "data-caretip-hero-ready",
      ],
    });
    tryHandoff();
    // The observer only runs on DOM changes. If nothing changes while a retained boot waits, this
    // last check at the cap releases it (shouldRetainHtmlBootUntilLandingCommit honours the cap).
    const capTimer = window.setTimeout(
      tryHandoff,
      Math.max(0, HTML_BOOT_RETAIN_CAP_MS - performance.now()) + 50,
    );
    return () => {
      mo.disconnect();
      window.clearTimeout(capTimer);
    };
  }, [completeHtmlBootAfterPublicPaint]);

  /** Login/logout soft-nav: instantly clear cold-boot overlay so it cannot flash after auth. */
  useEffect(() => {
    return registerAuthSoftNavColdBootDismiss(() => {
      if (showThresholdTimerRef.current !== null) {
        window.clearTimeout(showThresholdTimerRef.current);
        showThresholdTimerRef.current = null;
      }
      if (exitDebounceRef.current !== null) {
        window.clearTimeout(exitDebounceRef.current);
        exitDebounceRef.current = null;
      }
      if (minVisibleTimerRef.current !== null) {
        window.clearTimeout(minVisibleTimerRef.current);
        minVisibleTimerRef.current = null;
      }
      initialColdBootPendingRef.current = false;
      overlayDismissedAtRef.current = Date.now();
      lastWinnerKeyRef.current = null;
      lastShownWinnerKeyRef.current = null;
      lastJourneyMessageRef.current = undefined;
      setRegistrations((prev) => {
        if (prev.size === 0) return prev;
        const next = new Map(prev);
        next.delete(BOOTSTRAP_KEY);
        next.delete("app-auth-bootstrap");
        next.delete("route-navigation");
        for (const key of [...next.keys()]) {
          if (
            key.startsWith("protected-route-guard") ||
            key.startsWith("platform-admin-route-guard") ||
            key.startsWith("role-protected-route-guard") ||
            key.endsWith("-boot") ||
            key.endsWith("-paint") ||
            key.endsWith("-chunk")
          ) {
            next.delete(key);
          }
        }
        return next;
      });
      setOverlayPhase("hidden");
      dismissHtmlMarketingBootBridge();
      htmlBootHandoffStartedRef.current = true;
      setHtmlBootOwnsVisual(false);
      markAppShellInteractive();
    });
  }, []);

  useLayoutEffect(() => {
    if (shouldRegisterInitialAppBoot(readInitialPathname())) return;
    if (!isHtmlBootElementPresent()) {
      const p = readInitialPathname();
      if (
        isCustomerJourneyPath(p) &&
        typeof document !== "undefined" &&
        !document.querySelector("[data-caretip-route-ready]")
      ) {
        return;
      }
      markAppShellInteractive();
    }
    /* Public cold start: keep #caretip-html-boot until completeHtmlBootAfterPublicPaint(). */
  }, []);

  useEffect(() => {
    const id = window.setTimeout(() => {
      setRegistrations((prev) => {
        if (prev.size === 1 && prev.has(BOOTSTRAP_KEY)) {
          if (import.meta.env.DEV) {
            console.warn(
              "[GlobalAppLoading] app-boot timed out — no loader registered; forcing dismiss",
            );
          }
          return new Map();
        }
        return prev;
      });
    }, BOOTSTRAP_OVERLAY_MAX_MS);
    return () => window.clearTimeout(id);
  }, []);

  const mergedRegistrations = useMemo(() => {
    if (!authIntentOverlayKey) return registrations;
    if (registrations.has(authIntentOverlayKey)) return registrations;
    const next = new Map(registrations);
    next.set(authIntentOverlayKey, {
      key: authIntentOverlayKey,
      priority: APP_LOADING_PRIORITY.AUTH,
      message: resolveAuthIntentOverlayMessage(authIntentOverlayKey),
    });
    if (next.has(BOOTSTRAP_KEY)) {
      next.delete(BOOTSTRAP_KEY);
    }
    return next;
  }, [registrations, authIntentOverlayKey]);

  const winner = useMemo(
    () => pickOverlayWinner(mergedRegistrations),
    [mergedRegistrations],
  );

  const overlayMessage = useMemo(
    () => pickOverlayMessage(mergedRegistrations),
    [mergedRegistrations],
  );

  const displayOverlayMessage = useMemo(() => {
    if (externalStripeHoldActive) {
      const holdMessage = getExternalStripeNavigationHoldMessage();
      if (holdMessage) return holdMessage;
    }
    if (overlayMessage && winner?.key && !isTechnicalOverlayRegistration(winner.key)) {
      return overlayMessage;
    }
    if (externalStripeHoldActive && lastJourneyMessageRef.current) {
      return lastJourneyMessageRef.current;
    }
    return lastJourneyMessageRef.current;
  }, [overlayMessage, winner?.key, externalStripeHoldActive]);

  useEffect(() => {
    if (overlayMessage && winner?.key && !isTechnicalOverlayRegistration(winner.key)) {
      lastJourneyMessageRef.current = overlayMessage;
    }
  }, [overlayMessage, winner?.key]);

  const winnerRequested =
    (Boolean(winner) || externalStripeHoldActive) && !languageChangeActive;
  winnerRequestedRef.current = winnerRequested;

  useLayoutEffect(() => {
    if (!externalStripeHoldActive) return;
    if (overlayPhase === "visible") return;
    if (showThresholdTimerRef.current !== null) {
      window.clearTimeout(showThresholdTimerRef.current);
      showThresholdTimerRef.current = null;
    }
    if (exitDebounceRef.current !== null) {
      window.clearTimeout(exitDebounceRef.current);
      exitDebounceRef.current = null;
    }
    overlayShownAtRef.current = Date.now();
    setOverlayPhase("visible");
  }, [externalStripeHoldActive, overlayPhase]);

  useEffect(() => {
    if (winner?.key) {
      lastWinnerKeyRef.current = winner.key;
    }
  }, [winner?.key]);

  /**
   * Auth intent overlays must paint in the same frame as begin*Transition().
   * useEffect show-threshold was one paint late after soft-nav made Suspense keep dashboard UI.
   */
  useLayoutEffect(() => {
    if (!authIntentOverlayKey) return;
    if (overlayPhase === "visible") return;
    if (showThresholdTimerRef.current !== null) {
      window.clearTimeout(showThresholdTimerRef.current);
      showThresholdTimerRef.current = null;
    }
    if (exitDebounceRef.current !== null) {
      window.clearTimeout(exitDebounceRef.current);
      exitDebounceRef.current = null;
    }
    initialColdBootPendingRef.current = false;
    overlayShownAtRef.current = Date.now();
    lastShownWinnerKeyRef.current = authIntentOverlayKey;
    lastWinnerKeyRef.current = authIntentOverlayKey;
    setOverlayPhase("visible");
    if (import.meta.env.DEV) {
      console.info(
        `[GlobalAppLoading] Overlay active — ${authIntentOverlayKey} (auth-intent layout)`,
      );
    }
  }, [authIntentOverlayKey, overlayPhase]);

  useEffect(() => {
    if (winnerRequested) {
      if (exitDebounceRef.current !== null) {
        window.clearTimeout(exitDebounceRef.current);
        exitDebounceRef.current = null;
      }
      if (minVisibleTimerRef.current !== null) {
        window.clearTimeout(minVisibleTimerRef.current);
        minVisibleTimerRef.current = null;
      }

      if (overlayPhase === "visible") {
        return;
      }

      if (overlayPhase === "exiting") {
        overlayShownAtRef.current = Date.now();
        lastShownWinnerKeyRef.current = winner?.key ?? lastWinnerKeyRef.current;
        setOverlayPhase("visible");
        return;
      }

      if (showThresholdTimerRef.current !== null) {
        return;
      }

      const winnerKey = winner?.key ?? lastWinnerKeyRef.current;
      if (
        shouldBypassOverlayShowThreshold(winnerKey, initialColdBootPendingRef.current)
      ) {
        initialColdBootPendingRef.current = false;
        const resolvedKey = winnerKey ?? BOOTSTRAP_KEY;
        overlayShownAtRef.current = Date.now();
        lastShownWinnerKeyRef.current = resolvedKey;
        lastWinnerKeyRef.current = resolvedKey;
        setOverlayPhase("visible");
        if (import.meta.env.DEV) {
          console.info(`[GlobalAppLoading] Overlay active — ${resolvedKey} (immediate handoff)`);
        }
        return;
      }

      showThresholdTimerRef.current = window.setTimeout(() => {
        showThresholdTimerRef.current = null;
        if (!winnerRequestedRef.current) return;
        overlayShownAtRef.current = Date.now();
        lastShownWinnerKeyRef.current = lastWinnerKeyRef.current;
        setOverlayPhase("visible");
        if (import.meta.env.DEV && lastWinnerKeyRef.current) {
          console.info(`[GlobalAppLoading] Overlay active — ${lastWinnerKeyRef.current}`);
        }
      }, OVERLAY_SHOW_THRESHOLD_MS);

      return () => {
        if (showThresholdTimerRef.current !== null) {
          window.clearTimeout(showThresholdTimerRef.current);
          showThresholdTimerRef.current = null;
        }
      };
    }

    if (showThresholdTimerRef.current !== null) {
      window.clearTimeout(showThresholdTimerRef.current);
      showThresholdTimerRef.current = null;
      /* Never tear down an active HTML cold boot when a soft show timer cancels. */
    }

    if (overlayPhase === "hidden") return;

    const scheduleExit = (): void => {
      const elapsed = Date.now() - overlayShownAtRef.current;
      const minVisibleMs = resolveMinOverlayVisibleMs(lastShownWinnerKeyRef.current);
      const delayExit = Math.max(0, minVisibleMs - elapsed);

      const startExit = (): void => {
        if (winnerRequestedRef.current) return;
        overlayDismissedAtRef.current = Date.now();
        setOverlayPhase("exiting");
        traceGlobalOverlayDismissed();
      };

      if (delayExit === 0) {
        startExit();
        return;
      }
      minVisibleTimerRef.current = window.setTimeout(() => {
        minVisibleTimerRef.current = null;
        startExit();
      }, delayExit);
    };

    if (exitDebounceRef.current !== null) {
      window.clearTimeout(exitDebounceRef.current);
    }
    exitDebounceRef.current = window.setTimeout(() => {
      exitDebounceRef.current = null;
      if (winnerRequestedRef.current) return;
      scheduleExit();
    }, OVERLAY_EXIT_DEBOUNCE_MS);

    return () => {
      if (exitDebounceRef.current !== null) {
        window.clearTimeout(exitDebounceRef.current);
        exitDebounceRef.current = null;
      }
      if (minVisibleTimerRef.current !== null) {
        window.clearTimeout(minVisibleTimerRef.current);
        minVisibleTimerRef.current = null;
      }
    };
  }, [winnerRequested, winner?.key, overlayPhase]);

  useEffect(() => {
    if (overlayPhase !== "exiting") return;

    /* Public `/` lazy Outlet: React overlay may exit while LandingPage is still loading.
       HTML boot must stay until completeHtmlBootAfterPublicPaint — do not steal that handoff. */

    if (htmlBootOwnsVisualRef.current) {
      htmlBootHandoffStartedRef.current = true;
      beginHtmlBootBridgeExit();
    }

    const id = window.setTimeout(() => {
      if (htmlBootOwnsVisualRef.current) {
        dismissHtmlMarketingBootBridge();
        setHtmlBootOwnsVisual(false);
      }
      setOverlayPhase("hidden");
      lastWinnerKeyRef.current = null;
      lastJourneyMessageRef.current = undefined;
      /* Cold boot complete — SPA navigations must not reopen the branded loader. */
      markAppShellInteractive();
    }, OVERLAY_FADE_MS);
    return () => window.clearTimeout(id);
  }, [overlayPhase]);

  useEffect(() => {
    if (!htmlBootOwnsVisual) return;
    setHtmlBootBridgeTagline(displayOverlayMessage);
  }, [htmlBootOwnsVisual, displayOverlayMessage]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    console.debug("[GlobalAppLoading] state", {
      winnerRequested,
      overlayPhase,
      htmlBootOwnsVisual,
      authIntentOverlayKey,
      winner: winner?.key ?? null,
      winnerPriority: winner?.priority ?? null,
      activeKeys: [...mergedRegistrations.keys()],
      showThresholdArmed: showThresholdTimerRef.current !== null,
    });
    if (winnerRequested && winner?.key?.includes("paint")) {
      console.info("[LoaderDiag] overlay winner is paint-ready", {
        key: winner.key,
        activeKeys: [...mergedRegistrations.keys()],
      });
    }
  }, [
    winnerRequested,
    overlayPhase,
    winner,
    mergedRegistrations,
    htmlBootOwnsVisual,
    authIntentOverlayKey,
  ]);

  useEffect(() => {
    if (!import.meta.env.DEV || !winnerRequested) return;
    const id = window.setTimeout(() => {
      const keys = [...mergedRegistrations.keys()];
      if (keys.length === 0) return;
      warnLoaderDiagDeadlock(winner?.key ?? null, keys, {
        overlayPhase,
        stuckAfterMs: 10_000,
      });
    }, 10_000);
    return () => window.clearTimeout(id);
  }, [winnerRequested, winner?.key, mergedRegistrations, overlayPhase]);

  const overlayPresented = overlayPhase === "visible" || overlayPhase === "exiting";
  const overlayVisible =
    overlayPresented || winnerRequested || Boolean(authIntentOverlayKey);

  const actions = useMemo(
    () => ({
      register,
      releaseAppBootOverlay,
      completeHtmlBootAfterPublicPaint,
    }),
    [register, releaseAppBootOverlay, completeHtmlBootAfterPublicPaint],
  );

  /* React CareTip screen only after the HTML boot node is removed — never stacked on it
     or on a public destination that already committed. */
  const publicDestinationReady =
    typeof document !== "undefined" &&
    document.querySelector(".caretip-landing, [data-caretip-route-ready]") != null;
  const renderReactOverlay =
    shouldMountReactBootOverlay(overlayPresented) && !publicDestinationReady;

  return (
    <AppLoadingActionsContext.Provider value={actions}>
      <AppLoadingOverlayVisibleContext.Provider value={overlayVisible}>
        <IsolateProviderChildren>{children}</IsolateProviderChildren>
        {renderReactOverlay ? (
          <AppBrandedLoadingScreen
            fixed
            message={displayOverlayMessage}
            suppressStatusMessage={false}
            allowStartupFallback={false}
            exiting={overlayPhase === "exiting"}
          />
        ) : null}
      </AppLoadingOverlayVisibleContext.Provider>
    </AppLoadingActionsContext.Provider>
  );
}

export function useAppLoadingOverlayActive(): boolean {
  return useContext(AppLoadingOverlayVisibleContext);
}

export { APP_LOADING_PRIORITY };
