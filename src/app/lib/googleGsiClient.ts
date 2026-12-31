/**
 * Google Identity Services (GIS) loader: one script per page session.
 *
 * `@react-oauth/google` added a new <script src=".../gsi/client"> every time its provider mounted,
 * removed it on unmount, and showed nothing until that fresh copy fired `load`. Every visit to a
 * sign-in page therefore re-downloaded and re-ran Google's script (≈0.4 s of an empty box before
 * Google could even start drawing its button). Here the script is added once and kept; later
 * mounts see `window.google.accounts.id` and render at once.
 *
 * Only auth surfaces call this (never the public landing tree), so GIS still never competes with
 * the homepage's first paint.
 */
import { markGoogleGsiScriptFailed } from "./googleGsiScriptStatus";

const GSI_SRC = "https://accounts.google.com/gsi/client";

/** Credential returned by Google's button (a Google ID token; verified on the server). */
export type GoogleCredentialResponse = {
  credential?: string;
  clientId?: string;
  select_by?: string;
};

type GsiButtonOptions = {
  type: "standard";
  theme: "outline" | "filled_blue" | "filled_black";
  size: "large" | "medium" | "small";
  text: "signin_with" | "signup_with" | "continue_with" | "signin";
  shape: "rectangular" | "pill" | "circle" | "square";
  logo_alignment?: "left" | "center";
  width?: number;
  locale?: string;
};

type GsiInitializeConfig = {
  client_id: string;
  callback: (response: { credential?: string; select_by?: string; clientId?: string; client_id?: string }) => void;
  auto_select?: boolean;
  ux_mode?: "popup" | "redirect";
  login_uri?: string;
};

type GsiAccountsId = {
  initialize: (config: GsiInitializeConfig) => void;
  renderButton: (parent: HTMLElement, options: GsiButtonOptions) => void;
};

declare global {
  interface Window {
    google?: { accounts?: { id?: GsiAccountsId } };
  }
}

function gsi(): GsiAccountsId | null {
  if (typeof window === "undefined") return null;
  return window.google?.accounts?.id ?? null;
}

/** True once Google's script has run in this page (synchronous: lets return visits skip the wait). */
export function isGoogleGsiReady(): boolean {
  return gsi() != null;
}

let loading: Promise<boolean> | null = null;

/** Add Google's script once and keep it. Resolves false when it was blocked or failed. */
export function loadGoogleGsi(): Promise<boolean> {
  if (isGoogleGsiReady()) return Promise.resolve(true);
  if (loading) return loading;
  loading = new Promise<boolean>((resolve) => {
    let script = document.querySelector<HTMLScriptElement>(`script[src^="${GSI_SRC}"]`);
    const done = (ok: boolean) => {
      if (!ok) {
        markGoogleGsiScriptFailed();
        // Allow a later visit to try again (e.g. the network came back).
        loading = null;
        script?.remove();
      }
      resolve(ok);
    };
    if (!script) {
      script = document.createElement("script");
      script.src = GSI_SRC;
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    }
    script.addEventListener("load", () => done(isGoogleGsiReady()), { once: true });
    script.addEventListener("error", () => done(false), { once: true });
  });
  return loading;
}

let preconnected = false;

/**
 * Start Google's connection and script as soon as a sign-in route begins rendering, in parallel with the
 * sign-in code, instead of after the sign-in form mounts. Sign-in routes only: never call this from the
 * public landing tree. Idempotent; the button then finds the script loading or loaded.
 */
export function warmGoogleGsi(): void {
  if (typeof document === "undefined") return;
  if (!preconnected) {
    preconnected = true;
    const link = document.createElement("link");
    link.rel = "preconnect";
    link.href = "https://accounts.google.com";
    document.head.appendChild(link);
  }
  void loadGoogleGsi();
}

/**
 * GIS keeps one global configuration. Re-initializing on every render (what the wrapper did) makes
 * Google warn and redo work; only re-initialize when the configuration actually changes. The
 * callback is fixed and forwards to whichever button is mounted now.
 */
let activeHandler: ((response: GoogleCredentialResponse) => void) | null = null;
let initializedKey: string | null = null;

export function setGoogleCredentialHandler(handler: ((response: GoogleCredentialResponse) => void) | null): void {
  activeHandler = handler;
}

export function initializeGoogleGsi(config: {
  clientId: string;
  uxMode?: "popup" | "redirect";
  loginUri?: string;
}): boolean {
  const id = gsi();
  if (!id) return false;
  const key = JSON.stringify([config.clientId, config.uxMode ?? "popup", config.loginUri ?? ""]);
  if (initializedKey === key) return true;
  id.initialize({
    client_id: config.clientId,
    auto_select: false,
    callback: (response) => {
      activeHandler?.({
        credential: response?.credential,
        clientId: response?.clientId ?? response?.client_id,
        select_by: response?.select_by,
      });
    },
    ...(config.uxMode === "redirect" && config.loginUri
      ? { ux_mode: "redirect" as const, login_uri: config.loginUri }
      : {}),
  });
  initializedKey = key;
  return true;
}

export function renderGoogleGsiButton(parent: HTMLElement, options: GsiButtonOptions): boolean {
  const id = gsi();
  if (!id) return false;
  parent.replaceChildren();
  id.renderButton(parent, options);
  return true;
}
