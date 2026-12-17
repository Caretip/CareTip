/** Presentation-only timing — never delays API calls or navigation. */

/** A wait shorter than this never shows the overlay (300 ms: below it a loader reads as a flicker). */
export const OVERLAY_SHOW_THRESHOLD_MS = 300;
export const OVERLAY_EXIT_DEBOUNCE_MS = 120;
export const OVERLAY_FADE_MS = 180;

/**
 * Do not keep the branded overlay on screen after work is done.
 * A non-zero floor caused HTML boot → React overlay remounts to feel like a second loader.
 */
export const DEFAULT_MIN_OVERLAY_VISIBLE_MS = 0;
export const PREMIUM_MIN_OVERLAY_VISIBLE_MS = 0;

/**
 * An in-app overlay that did appear (its wait passed the show threshold) stays at least this long, so it
 * reads as one deliberate moment instead of a flash. Hand-offs (cold boot, checkout, journeys) keep 0:
 * they continue a screen that is already up, and padding them would feel like a second loader.
 */
export const SOFT_MIN_OVERLAY_VISIBLE_MS = 500;

/**
 * Minimum time AppBrandedLoadingScreen stays mounted after becoming visible: 0 for hand-offs (see
 * {@link shouldBypassOverlayShowThreshold}), {@link SOFT_MIN_OVERLAY_VISIBLE_MS} for in-app waits.
 */
export function resolveMinOverlayVisibleMs(winnerKey: string | null | undefined): number {
  return shouldBypassOverlayShowThreshold(winnerKey, false) ? 0 : SOFT_MIN_OVERLAY_VISIBLE_MS;
}

/**
 * Handoffs that must cover the next paint immediately — no 200ms uncovered window.
 * Cold boot + intentional auth journeys keep one continuous CareTip surface.
 * Soft SPA remounts (landing-shell-ready, etc.) never bypass — they must not show.
 */
export function shouldBypassOverlayShowThreshold(
  winnerKey: string | null | undefined,
  initialColdBootPending: boolean,
): boolean {
  if (initialColdBootPending) return true;
  return (
    winnerKey === "app-boot" ||
    winnerKey === "app-auth-bootstrap" ||
    winnerKey === "onboarding-init" ||
    winnerKey === "onboarding-submit" ||
    winnerKey === "payment-stripe-redirect" ||
    winnerKey === "payment-page-checkout" ||
    winnerKey === "stripe-connect-onboarding" ||
    winnerKey === "customer-tip-journey" ||
    (typeof winnerKey === "string" &&
      (winnerKey.includes("checkout") ||
        winnerKey.endsWith("-chunk") ||
        winnerKey.includes("route-chunk") ||
        winnerKey.includes("route-gate")))
  );
}
