import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Info } from "lucide-react";
import type { GoogleOAuthUxMode } from "@/app/lib/googleOAuthRedirectWeb";
import type { GoogleCredentialResponse } from "@/app/lib/googleGsiClient";
import { hasGoogleGsiScriptFailed, subscribeGoogleGsiScriptStatus } from "@/app/lib/googleGsiScriptStatus";
import { GoogleGsiButton, useGoogleGsiReady } from "./GoogleGsiButton";

type AuthGoogleLoginButtonProps = {
  onSuccess: (cred: GoogleCredentialResponse) => void;
  onError: () => void;
  /** popup (desktop default) or redirect (mobile web, no second tab). */
  uxMode?: GoogleOAuthUxMode;
  loginUri?: string;
  /** Popup mode: user came back to this tab and no credential arrived (closed / blank Google tab). */
  onPopupStalled?: () => void;
  /** Fired when the user activates the button (popup or redirect). */
  onActivate?: () => void;
};

/** GIS only accepts a pixel width between 200 and 400. */
const GSI_MIN_WIDTH = 200;
const GSI_MAX_WIDTH = 400;
/**
 * Neutral button, never personalized. Google's large button turns into "Continue as <name>" with the
 * returning visitor's name, email and photo whenever a Google session has approved this site, and Google
 * offers no option to turn that off ("There is no API to allow websites to control whether the
 * personalized information should be used"). The documented exception is the button size: a `medium`
 * (or `small`) button is never personalized. So we render the medium button and scale it to our control.
 * See docs/audits/CARETIP_GOOGLE_SIGNIN_NEUTRAL_BUTTON_AUDIT.md before changing the size.
 */
const GSI_SIZE = "medium" as const;
/** The medium button's fixed height. */
const GSI_BUTTON_HEIGHT = 32;
/**
 * Google's button is scaled evenly (aspect ratio kept, as Google's branding asks) so that its own outline
 * is exactly our control's height and width (the CSS sets the frame size per layout). Nothing is cropped
 * or drawn around it: the only border is Google's.
 */
/** Used until the frame is measured: the 44px control. */
const GSI_DEFAULT_SCALE = 44 / GSI_BUTTON_HEIGHT;
/** After returning to this tab, wait this long for the popup credential before offering recovery. */
const POPUP_STALL_GRACE_MS = 4000;
/**
 * Google draws its button twice (a quick draft, then its real button), each looking different. A
 * cover shaped like Google's outline sits over it until the real button has painted, then fades
 * once. The cover fades; Google's button itself is never transparent (Firefox Android treats a
 * near-invisible button iframe as inactive).
 */
const COVER_FADE_MS = 120;

function clampGsiWidth(px: number): number {
  return Math.round(Math.min(GSI_MAX_WIDTH, Math.max(GSI_MIN_WIDTH, px)));
}

/**
 * Official GIS "Continue with Google" button (neutral: never shows the visitor's Google account), sized
 * to the auth form width.
 * Google's script is loaded once per page session (googleGsiClient), so return visits render at once.
 */
export function AuthGoogleLoginButton({
  onSuccess,
  onError,
  uxMode = "popup",
  loginUri,
  onPopupStalled,
  onActivate,
}: AuthGoogleLoginButtonProps) {
  const { t } = useTranslation();
  const { ready: gsiReady } = useGoogleGsiReady();
  /** Google's real button has painted: start fading the cover. */
  const [painted, setPainted] = useState(false);
  /** Cover fully faded: remove it. */
  const [coverGone, setCoverGone] = useState(false);
  const scriptFailed = useSyncExternalStore(subscribeGoogleGsiScriptStatus, hasGoogleGsiScriptFailed, () => false);
  const hostRef = useRef<HTMLDivElement>(null);
  /**
   * Measured before paint; the Google button renders only once the width is known. It used to render
   * at 200px and redraw at the real width, visibly rebuilding Google's iframe on every mount.
   */
  const [width, setWidth] = useState<number | null>(null);
  const [scale, setScale] = useState(GSI_DEFAULT_SCALE);
  /** Redirect mode: tapped, the browser is about to leave for Google. */
  const [leavingForGoogle, setLeavingForGoogle] = useState(false);
  const attemptRef = useRef(false);
  /** Safari does not move focus into the button iframe; pointer position is the fallback signal. */
  const pointerOverRef = useRef(false);
  const stallTimerRef = useRef<number | null>(null);
  const callbacksRef = useRef({ onPopupStalled, onActivate });
  callbacksRef.current = { onPopupStalled, onActivate };

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const measure = () => {
      // Outer box of the frame (rendered from the first paint; Google's button is scaled into it).
      const frame = el.querySelector<HTMLElement>(".caretip-oauth-google-button__frame");
      const frameHeight = frame?.offsetHeight ?? 0;
      const frameWidth = frame?.offsetWidth || el.getBoundingClientRect().width;
      const nextScale = frameHeight > 0 ? frameHeight / GSI_BUTTON_HEIGHT : GSI_DEFAULT_SCALE;
      const next = clampGsiWidth(frameWidth / nextScale);
      setScale((prev) => (Math.abs(prev - nextScale) < 0.001 ? prev : nextScale));
      setWidth((prev) => (prev === next ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // The GIS button is a cross-origin iframe, so clicks are observed indirectly: focus moves into the
  // iframe (window blur). If the user later comes back to this tab without a credential arriving,
  // the popup was closed or got stuck — offer a retry instead of leaving them guessing.
  useEffect(() => {
    const clearStall = () => {
      if (stallTimerRef.current != null) window.clearTimeout(stallTimerRef.current);
      stallTimerRef.current = null;
    };
    const onBlur = () => {
      window.setTimeout(() => {
        const active = document.activeElement;
        const focusedButton = active instanceof HTMLIFrameElement && hostRef.current?.contains(active);
        if (focusedButton || pointerOverRef.current) {
          attemptRef.current = true;
          clearStall();
          if (uxMode === "redirect") setLeavingForGoogle(true);
          callbacksRef.current.onActivate?.();
        }
      }, 0);
    };
    const onReturn = () => {
      // Back on this page (Back from Google, bfcache restore, focus): no longer leaving.
      if (document.visibilityState !== "hidden") setLeavingForGoogle(false);
      if (!attemptRef.current || uxMode !== "popup") return;
      if (document.visibilityState === "hidden") return;
      clearStall();
      stallTimerRef.current = window.setTimeout(() => {
        if (attemptRef.current) {
          attemptRef.current = false;
          callbacksRef.current.onPopupStalled?.();
        }
      }, POPUP_STALL_GRACE_MS);
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onReturn);
    window.addEventListener("pageshow", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      clearStall();
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onReturn);
      window.removeEventListener("pageshow", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [uxMode]);

  useEffect(() => {
    if (!painted || coverGone) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const id = window.setTimeout(() => setCoverGone(true), reduce ? 0 : COVER_FADE_MS + 40);
    return () => window.clearTimeout(id);
  }, [painted, coverGone]);

  const handleSuccess = (cred: GoogleCredentialResponse) => {
    attemptRef.current = false;
    if (stallTimerRef.current != null) window.clearTimeout(stallTimerRef.current);
    onSuccess(cred);
  };

  const handleError = () => {
    attemptRef.current = false;
    if (stallTimerRef.current != null) window.clearTimeout(stallTimerRef.current);
    onError();
  };

  const redirect = uxMode === "redirect" && Boolean(loginUri);

  return (
    <div
      ref={hostRef}
      className="caretip-oauth-google-button relative"
      onPointerEnter={() => {
        pointerOverRef.current = true;
      }}
      onPointerLeave={() => {
        pointerOverRef.current = false;
      }}
    >
      {gsiReady || !scriptFailed ? (
        <div className="caretip-oauth-google-button__frame">
          {gsiReady && width != null ? (
            <GoogleGsiButton
              onCredential={handleSuccess}
              onError={handleError}
              size={GSI_SIZE}
              text="continue_with"
              logoAlignment="center"
              width={width}
              uxMode={redirect ? "redirect" : "popup"}
              loginUri={redirect ? loginUri : undefined}
              className="caretip-oauth-gsi-host"
              style={{ width, height: GSI_BUTTON_HEIGHT, transform: `scale(${scale})` }}
              onPainted={() => setPainted(true)}
            />
          ) : null}
          {coverGone ? null : (
            <div
              className="caretip-oauth-google-button__placeholder caretip-oauth-google-button__cover"
              aria-hidden
              style={{
                opacity: painted ? 0 : 1,
                transition: `opacity ${COVER_FADE_MS}ms ease-out`,
              }}
            />
          )}
        </div>
      ) : (
        // The Google script was blocked or failed: say so instead of showing an empty, dead box.
        <div
          className="caretip-oauth-google-button__unavailable"
          role="note"
          style={{ minHeight: 40 }}
        >
          <Info className="caretip-oauth-google-button__unavailable-icon" aria-hidden="true" />
          <span>{t("auth.oauth.googleUnavailable")}</span>
        </div>
      )}
      {leavingForGoogle ? (
        <div
          className="absolute inset-0 z-[1] flex items-center justify-center gap-2 rounded-md bg-background/90 text-sm font-medium text-foreground"
          role="status"
          aria-live="polite"
          data-google-leaving=""
        >
          <span
            className="h-4 w-4 animate-spin rounded-full border-2 border-primary/25 border-t-primary motion-reduce:animate-none"
            aria-hidden
          />
          {t("auth.oauth.openingGoogle")}
        </div>
      ) : null}
    </div>
  );
}
