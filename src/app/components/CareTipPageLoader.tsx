import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { GlobalAppLoadingHold } from "./GlobalAppLoadingHold";
import {
  APP_LOADING_PRIORITY,
  useAppLoadingOverlayActive,
  useAppLoadingRegistration,
} from "../context/AppLoadingManager";
import {
  resolveAppLoadingContextMessage,
  type AppLoadingContext,
} from "../lib/appLoadingContexts";
import { isAppShellInteractive } from "../lib/appShellLifecycle";
import { useHtmlBootElementPresent } from "../lib/useHtmlBootElementPresent";
import { readDocumentOrStoredLanguage } from "@/i18n/i18n";

/** White wallet line art of /brand/caretip-app-icon.svg, in the icon's own coordinates. */
const WALLET_PATH =
  "M322.878 158.649C341.265 158.649 356.171 173.555 356.171 191.942V301.334H346.658V191.942C346.658 178.809 336.012 168.162 322.878 168.162H308.111C314.283 174.205 318.114 182.629 318.114 191.949V268.048C318.114 286.435 303.208 301.341 284.821 301.341H108.844V172.925C108.844 165.045 115.232 158.656 123.112 158.656H132.632V158.649H322.878ZM265.779 168.174C245.408 168.174 228.362 182.404 224.036 201.467H289.577C292.204 201.467 294.333 203.597 294.333 206.224C294.333 208.85 292.204 210.979 289.577 210.979H222.974L222.987 212.084C223.573 235.214 242.508 253.785 265.779 253.785H308.585V263.297H265.779C237.111 263.297 213.828 240.238 213.466 211.655L213.462 210.979H118.355V291.829H284.821C297.955 291.829 308.602 281.181 308.602 268.048V191.949C308.601 178.816 297.955 168.169 284.821 168.169H265.779V168.174ZM123.112 168.169C120.486 168.169 118.356 170.298 118.355 172.925V201.467H214.325C216.846 187.746 224.719 175.899 235.7 168.169H123.112Z";

const COIN_EDGE_LAYERS = [0, 1, 2, 3, 4, 5, 6];

function CoinFaceArt() {
  return (
    <svg viewBox="66.43 66.42 332.14 332.14" focusable="false" aria-hidden>
      <path d={WALLET_PATH} />
    </svg>
  );
}

/**
 * Start of the coin's cycle on the page clock during the cold boot. public/boot-locale.js uses the same
 * value for the HTML boot coin (COIN_PAGE_CLOCK_START_MS), so the hand-off continues the turn.
 */
const COIN_PAGE_CLOCK_START_MS = 400;

/** A wait longer than this says so (same threshold as BOOT_SLOW_MS in public/boot-locale.js). */
const SLOW_WAIT_MS = 6000;

/**
 * Pins the coin's animations to the page clock, exactly like public/boot-locale.js does for the HTML boot
 * coin, so a loader that takes over from the boot screen continues the turn instead of restarting it.
 */
function pinCoinToPageClock(coin: HTMLElement | null): void {
  if (!coin || typeof coin.getAnimations !== "function") return;
  for (const animation of coin.getAnimations({ subtree: true })) {
    animation.startTime = COIN_PAGE_CLOCK_START_MS;
  }
}

/**
 * True once a wait has lasted {@link SLOW_WAIT_MS}. During the cold boot the clock is the page's (the boot
 * screen already counted), afterwards the wait starts when this loader appears.
 */
function useSlowWait(active: boolean): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!active) return;
    const elapsed = isAppShellInteractive() ? 0 : performance.now();
    const id = window.setTimeout(() => setSlow(true), Math.max(0, SLOW_WAIT_MS - elapsed));
    return () => window.clearTimeout(id);
  }, [active]);
  return slow;
}

/**
 * The CareTip app tile, turning once like a coin and resting facing the viewer (concept A2).
 * Drawn from the icon's gradient and wallet path (no image request). Decorative: the surrounding
 * loader carries role="status" and the sentence.
 */
export function CareTipCoinMark({ className }: { className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    // Only while taking over from the boot screen. Later loaders start fresh, at rest, never mid-turn.
    if (!isAppShellInteractive()) pinCoinToPageClock(ref.current);
  }, []);
  return (
    <span ref={ref} className={cn("app-branded-loader__coin", className)} aria-hidden>
      <span className="app-branded-loader__coin-slab">
        {/* Rim before the faces: if an ancestor fades (opacity flattens the 3D scene), layers paint in
            source order, and the face then stays on top of the rim instead of vanishing behind it. */}
        <span className="app-branded-loader__coin-edges">
          {COIN_EDGE_LAYERS.map((layer) => (
            <span key={layer} />
          ))}
        </span>
        <span className="app-branded-loader__coin-face app-branded-loader__coin-face--back">
          <CoinFaceArt />
        </span>
        <span className="app-branded-loader__coin-face app-branded-loader__coin-face--front">
          <CoinFaceArt />
        </span>
      </span>
      <span className="app-branded-loader__coin-floor" />
    </span>
  );
}

/**
 * Shared CareTip branded loader: the app tile turning like a coin, then one loading sentence.
 * A single motion; no progress line, gloss or bouncing marks. The HTML cold-boot screen in index.html
 * draws the same coin on the same clock, so the hand-off is invisible.
 * Never pair this sentence with a second line of copy on the same screen.
 */
export function CareTipBrandedLoaderMark({
  compact = true,
  className,
  showTagline,
  tagline: taglineOverride,
  calm = false,
}: {
  compact?: boolean;
  className?: string;
  /** Defaults to true when not compact (startup / auth shells). */
  showTagline?: boolean;
  /**
   * Overrides the default “getting ready” sentence when a more specific
   * user-facing stage is active. One tagline only.
   */
  tagline?: string;
  /** Logout cover: slightly tighter spacing above the sentence. */
  calm?: boolean;
}) {
  const { t } = useTranslation();
  const lng = readDocumentOrStoredLanguage();
  const withTagline = showTagline ?? !compact;
  const override = taglineOverride?.trim();
  // Only the default sentence turns into the slow one: a stage-specific sentence (payment, onboarding)
  // still describes what is happening, however long it takes.
  const slow = useSlowWait(withTagline && !override);
  const tagline = override || t(slow ? "common.loadingSlow" : "common.gettingReady", { lng });

  return (
    <div
      className={cn(
        "app-branded-loader__mark",
        compact && "app-branded-loader__mark--compact",
        calm && "app-branded-loader__mark--calm",
        className,
      )}
    >
      <CareTipCoinMark />
      {withTagline ? (
        <p className="app-branded-loader__tagline">{tagline}</p>
      ) : null}
    </div>
  );
}

const TIP_PROGRESS_CONTEXTS = new Set<AppLoadingContext>([
  "tipPage",
  "findingRecipient",
  "checkout",
  "stripeRedirect",
  "stripeReturn",
  "finishing",
  "receipt",
]);

export type CareTipPageLoaderProps = {
  message?: string;
  /** Action-aware copy when `message` is omitted. */
  context?: AppLoadingContext;
  className?: string;
  /** Stable key for global overlay registration (fullscreen / wait). */
  registrationKey?: string;
  /**
   * fullscreen — full-viewport (cold entry under global overlay; soft nav = icon only).
   * section — in-page blocks (lists, settings body).
   * compact — tables, overlays, modals (smaller title + bar).
   * wait — full-viewport wait (QR resolve, guards).
   */
  variant?: "fullscreen" | "section" | "compact" | "wait";
};

export function CareTipPageLoader({
  message,
  context,
  className,
  registrationKey,
  variant = "fullscreen",
}: CareTipPageLoaderProps) {
  const { t } = useTranslation();
  const autoKey = useId();
  const softNav = isAppShellInteractive();
  const isFullScreen = variant === "wait" || variant === "fullscreen";
  const keepProgressCopy =
    Boolean(message) || (context != null && TIP_PROGRESS_CONTEXTS.has(context));
  const lng = readDocumentOrStoredLanguage();
  const resolvedMessage =
    message ?? (context ? resolveAppLoadingContextMessage(context, t, lng) : undefined);

  // Re-renders when the boot node leaves: it can leave on its safety cap before the wait ends
  // (payment confirmation polling, slow / cold API), and this loader must then paint itself.
  const holdUnderHtmlBoot = useHtmlBootElementPresent();
  const globalOverlayShowing = useAppLoadingOverlayActive();

  useAppLoadingRegistration(
    registrationKey ?? `caretip-page-loader:${autoKey}`,
    APP_LOADING_PRIORITY.ROUTE_GUARD,
    isFullScreen && !softNav && !holdUnderHtmlBoot,
    keepProgressCopy ? resolvedMessage : undefined,
  );

  const variantClass =
    variant === "fullscreen" || variant === "wait"
      ? "flex min-h-[100dvh] flex-col items-center justify-center bg-background px-6"
      : variant === "section"
        ? "flex flex-col items-center justify-center py-16 px-4"
        : "flex flex-col items-center justify-center";

  /* HTML boot owns the viewport — do not paint an empty bg-background layer beneath it. */
  if (holdUnderHtmlBoot) {
    return null;
  }
  // Blank hold only while the global overlay is actually covering it — never an empty page.
  if (isFullScreen && !softNav && globalOverlayShowing) {
    return <GlobalAppLoadingHold className={className} />;
  }

  const tagline = keepProgressCopy ? resolvedMessage : undefined;

  return (
    <div
      className={cn(
        "app-branded-loader",
        // In-app waits fade in after 300 ms, so a quick navigation never flashes a loader.
        (softNav || !isFullScreen) && "app-branded-loader--deferred",
        variantClass,
        className,
      )}
      role="status"
      aria-busy="true"
      aria-live="polite"
    >
      <CareTipBrandedLoaderMark
        compact={!isFullScreen}
        tagline={tagline}
        showTagline={keepProgressCopy || isFullScreen}
      />
    </div>
  );
}
