/**
 * One signal for "the app is running again after a pause": the tab became visible after being hidden,
 * the page came back from the back/forward cache or a freeze, the network came back, or the event loop
 * was stalled (laptop sleep with the tab still visible fires no visibility event).
 *
 * Listeners get the time the pause began. Work started before that time ran on connections the OS may
 * have dropped while the device slept, so it can be restarted instead of waiting out its timeout.
 *
 * No network traffic and no polling of the server: a 10s local timer only measures event-loop gaps.
 */

export type AppResumeReason = "visible" | "pageshow" | "online" | "resume" | "clock-gap";
export type AppResumeEvent = { reason: AppResumeReason; pausedSince: number };

/** A gap this long between heartbeat ticks while visible means the device slept or the tab was frozen. */
const HEARTBEAT_MS = 10_000;
const CLOCK_GAP_MS = 30_000;

const listeners = new Set<(event: AppResumeEvent) => void>();
let installed = false;
let hiddenSince: number | null = null;
let offlineSince: number | null = null;
let lastBeat = 0;

function emit(reason: AppResumeReason, pausedSince: number): void {
  const event = { reason, pausedSince };
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch {
      // One listener must not stop the others.
    }
  }
}

function install(): void {
  if (installed || typeof window === "undefined" || typeof document === "undefined") return;
  installed = true;
  if (document.visibilityState === "hidden") hiddenSince = Date.now();
  try {
    if (navigator.onLine === false) offlineSince = Date.now();
  } catch {
    // ignore
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      hiddenSince ??= Date.now();
      return;
    }
    if (hiddenSince != null) {
      const since = hiddenSince;
      hiddenSince = null;
      lastBeat = Date.now();
      emit("visible", since);
    }
  });
  // Page Lifecycle (Chromium): the page was frozen and is running again.
  document.addEventListener("freeze", () => {
    hiddenSince ??= Date.now();
  });
  document.addEventListener("resume", () => {
    const since = hiddenSince ?? lastBeat;
    if (document.visibilityState === "visible") hiddenSince = null;
    lastBeat = Date.now();
    emit("resume", since);
  });
  window.addEventListener("pagehide", () => {
    hiddenSince ??= Date.now();
  });
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    const since = hiddenSince ?? lastBeat;
    hiddenSince = null;
    lastBeat = Date.now();
    emit("pageshow", since);
  });
  window.addEventListener("offline", () => {
    offlineSince ??= Date.now();
  });
  window.addEventListener("online", () => {
    const since = offlineSince ?? Date.now();
    offlineSince = null;
    emit("online", since);
  });

  lastBeat = Date.now();
  window.setInterval(() => {
    const now = Date.now();
    const gap = now - lastBeat;
    const previous = lastBeat;
    lastBeat = now;
    // Hidden tabs are throttled to about one tick a minute; that is not a pause worth reporting.
    if (document.visibilityState !== "visible" || hiddenSince != null) return;
    if (gap >= CLOCK_GAP_MS) emit("clock-gap", previous);
  }, HEARTBEAT_MS);
}

/** Called after the app was paused (background, freeze, sleep, offline) and is running again. */
export function subscribeAppResume(listener: (event: AppResumeEvent) => void): () => void {
  install();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Starts lifecycle tracking without a listener (so a pause that begins before any subscriber is seen). */
export function ensureAppResumeTracking(): void {
  install();
}

/** Test-only: simulate a resume without real lifecycle events. */
export const appResumeTestHooks = {
  emit(reason: AppResumeReason, pausedSince: number): void {
    emit(reason, pausedSince);
  },
  listenerCount(): number {
    return listeners.size;
  },
};
