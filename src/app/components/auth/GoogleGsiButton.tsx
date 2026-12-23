import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { googleOAuthWebClientId } from "@/app/lib/googleOAuthWebClientId";
import {
  initializeGoogleGsi,
  isGoogleGsiReady,
  loadGoogleGsi,
  renderGoogleGsiButton,
  setGoogleCredentialHandler,
  type GoogleCredentialResponse,
} from "@/app/lib/googleGsiClient";

/** Google's own heights per button size (the container must match while Google draws). */
const GSI_HEIGHT = { large: 40, medium: 32, small: 20 } as const;
/**
 * Google first draws a quick HTML draft of the button, then swaps in its real button (an iframe
 * fetched from accounts.google.com, ≈0.4–0.5 s). If the iframe has not painted by then, report
 * "painted" anyway so the caller never keeps a cover over a working control.
 */
const PAINT_FALLBACK_MS = 2500;

export type GoogleGsiButtonProps = {
  onCredential: (response: GoogleCredentialResponse) => void;
  onError: () => void;
  size: keyof typeof GSI_HEIGHT;
  width: number;
  text?: "continue_with" | "signin_with" | "signup_with";
  logoAlignment?: "left" | "center";
  uxMode?: "popup" | "redirect";
  loginUri?: string;
  className?: string;
  style?: CSSProperties;
  /** Google's final button (the iframe) has painted, or the fallback time passed. */
  onPainted?: () => void;
};

/** Google script is ready in this page (true immediately on return visits). */
export function useGoogleGsiReady(): { ready: boolean } {
  const [ready, setReady] = useState(isGoogleGsiReady);
  useEffect(() => {
    if (ready) return;
    let cancelled = false;
    void loadGoogleGsi().then((ok) => {
      if (!cancelled && ok) setReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [ready]);
  return { ready };
}

/** Google's final button is up: an iframe with real height and no draft text beside it. */
function googleButtonPainted(host: HTMLElement): boolean {
  const iframe = host.querySelector("iframe");
  if (!iframe || iframe.offsetHeight === 0) return false;
  for (const node of host.querySelectorAll<HTMLElement>("*")) {
    if (node.tagName === "IFRAME" || node.contains(iframe)) continue;
    if (node.offsetHeight > 0 && node.textContent?.trim()) return false;
  }
  return true;
}

/**
 * Google's official "Continue with Google" button (google.accounts.id.renderButton), with the
 * script loaded once per page session. Never personalized when size is medium/small; no One Tap,
 * no auto-select, no login hint.
 */
export function GoogleGsiButton({
  onCredential,
  onError,
  size,
  width,
  text = "continue_with",
  logoAlignment = "center",
  uxMode = "popup",
  loginUri,
  className,
  style,
  onPainted,
}: GoogleGsiButtonProps) {
  const { i18n } = useTranslation();
  const { ready } = useGoogleGsiReady();
  const hostRef = useRef<HTMLDivElement>(null);
  const callbacksRef = useRef({ onCredential, onError, onPainted });
  callbacksRef.current = { onCredential, onError, onPainted };
  const clientId = googleOAuthWebClientId() ?? "";
  const locale = i18n.language?.toLowerCase().startsWith("de") ? "de" : "en";
  const redirect = uxMode === "redirect" && Boolean(loginUri);

  // This button receives Google's credential while it is mounted.
  useEffect(() => {
    const handler = (response: GoogleCredentialResponse) => {
      if (!response.credential) callbacksRef.current.onError();
      else callbacksRef.current.onCredential(response);
    };
    setGoogleCredentialHandler(handler);
    return () => setGoogleCredentialHandler(null);
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!ready || !host || !clientId) return;
    initializeGoogleGsi({ clientId, uxMode: redirect ? "redirect" : "popup", loginUri: redirect ? loginUri : undefined });
    renderGoogleGsiButton(host, {
      type: "standard",
      theme: "outline",
      size,
      text,
      shape: "rectangular",
      logo_alignment: logoAlignment,
      width,
      locale,
    });

    let finished = false;
    let frame = 0;
    const finish = () => {
      if (finished) return;
      finished = true;
      callbacksRef.current.onPainted?.();
    };
    const check = () => {
      if (finished) return;
      if (googleButtonPainted(host)) {
        // One more frame so the swap from Google's draft has reached the screen.
        frame = requestAnimationFrame(finish);
        return;
      }
      frame = requestAnimationFrame(check);
    };
    frame = requestAnimationFrame(check);
    const fallback = window.setTimeout(finish, PAINT_FALLBACK_MS);
    return () => {
      finished = true;
      cancelAnimationFrame(frame);
      window.clearTimeout(fallback);
    };
  }, [ready, clientId, redirect, loginUri, size, text, logoAlignment, width, locale]);

  return (
    <div
      ref={hostRef}
      className={className}
      style={{ height: GSI_HEIGHT[size], ...style }}
    />
  );
}
