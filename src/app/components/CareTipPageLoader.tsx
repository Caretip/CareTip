import { useId } from "react";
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

/** Branded CareTip mark for loading states — app icon (constrained space). */
export function CareTipLoadingTitle({
  compact,
  className,
}: {
  compact?: boolean;
  className?: string;
}) {
  return (
    <img
      src="/brand/caretip-app-icon.svg"
      alt=""
      width={compact ? 48 : 64}
      height={compact ? 48 : 64}
      decoding="async"
      className={cn("select-none object-contain", compact ? "h-12 w-12" : "h-16 w-16", className)}
      draggable={false}
    />
  );
}

/**
 * Shared CareTip branded loader: the app icon, still, above one hairline on which a short brand-orange
 * segment glides, then one loading sentence. A single calm motion; no gloss, pulse or bouncing marks.
 * The HTML cold-boot screen in index.html draws the same thing, so the hand-off is invisible.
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
  /** Hide the progress line (logout cover): logo and sentence only. */
  calm?: boolean;
}) {
  const { t } = useTranslation();
  const lng = readDocumentOrStoredLanguage();
  const withTagline = showTagline ?? !compact;
  const tagline = taglineOverride?.trim() || t("common.gettingReady", { lng });

  return (
    <div
      className={cn(
        "app-branded-loader__mark",
        compact && "app-branded-loader__mark--compact",
        calm && "app-branded-loader__mark--calm",
        className,
      )}
    >
      <CareTipLoadingTitle compact={compact} className="app-branded-loader__title" />
      {calm ? null : (
        <span className="app-branded-loader__progress" aria-hidden>
          <span className="app-branded-loader__indeterminate" />
        </span>
      )}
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
      className={cn("app-branded-loader", variantClass, className)}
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
