import { useCallback, useEffect, useRef } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Cookie } from "lucide-react";
import { useCookieConsent } from "../../context/CookieConsentContext";
import { DialogPortal } from "../ui/dialog";
import { cookieConsentClasses as cc } from "./cookieConsentPresentation";

/**
 * Compact consent bar: one sentence and three text actions instead of a card with buttons.
 * Reject and Accept share the same size and weight (equal prominence, as German regulators expect);
 * only colour separates them. Behaviour is unchanged: non-modal, no dismiss by Escape or outside click.
 */
const COOKIE_BAR_SPACE_VAR = "--caretip-cookie-bar-space";

/**
 * Publishes the screen space the open bar takes at the bottom, so fixed action bars (the guest tip
 * journey's "Continue to payment") sit above it instead of underneath. Presentation only: the bar,
 * its choices and their prominence are unchanged.
 */
function useCookieBarSpace(): (node: HTMLElement | null) => void {
  const observerRef = useRef<ResizeObserver | null>(null);
  useEffect(
    () => () => {
      observerRef.current?.disconnect();
      document.documentElement.style.removeProperty(COOKIE_BAR_SPACE_VAR);
    },
    [],
  );
  return useCallback((node: HTMLElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    const root = document.documentElement;
    if (!node) {
      root.style.removeProperty(COOKIE_BAR_SPACE_VAR);
      return;
    }
    const measure = () => {
      const top = node.getBoundingClientRect().top;
      const space = Math.max(0, Math.round(window.innerHeight - top + 8));
      root.style.setProperty(COOKIE_BAR_SPACE_VAR, `${space}px`);
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      observerRef.current = new ResizeObserver(measure);
      observerRef.current.observe(node);
    }
  }, []);
}

export function CookieConsentBanner() {
  const { t } = useTranslation();
  const { bannerVisible, acceptAll, rejectNonEssential, openSettings } = useCookieConsent();
  const cookieBarSpaceRef = useCookieBarSpace();

  if (!bannerVisible) return null;

  return (
    <DialogPrimitive.Root open={bannerVisible} modal={false}>
      <DialogPortal>
        <DialogPrimitive.Overlay className={cc.backdropPassive} />
        <DialogPrimitive.Content
          ref={cookieBarSpaceRef}
          className={cc.bar}
          aria-describedby="cookie-consent-desc"
          // Land focus on the bar itself (no ring), not on its first action: Tab then reaches the choices.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement | null)?.focus({ preventScroll: true });
          }}
          onEscapeKeyDown={(event) => event.preventDefault()}
          onPointerDownOutside={(event) => event.preventDefault()}
          onInteractOutside={(event) => event.preventDefault()}
        >
          <DialogPrimitive.Title className="sr-only">{t("cookieConsent.banner.title")}</DialogPrimitive.Title>

          <span className={cc.barMark} aria-hidden>
            <Cookie size={16} strokeWidth={2.2} />
          </span>

          <DialogPrimitive.Description id="cookie-consent-desc" className={cc.barText}>
            {t("cookieConsent.banner.compact")}{" "}
            <Link to="/privacy" className={cc.barPrivacy}>
              {t("cookieConsent.banner.privacyShort")}
            </Link>
          </DialogPrimitive.Description>

          <div className={cc.barActions} role="group" aria-label={t("cookieConsent.banner.actionsLabel")}>
            <button
              type="button"
              onClick={openSettings}
              className={`${cc.barAction} ${cc.barActionQuiet}`}
              aria-label={t("cookieConsent.banner.settings")}
            >
              {t("cookieConsent.banner.settingsShort")}
            </button>
            <button
              type="button"
              onClick={rejectNonEssential}
              className={cc.barAction}
              aria-label={t("cookieConsent.banner.reject")}
            >
              {t("cookieConsent.banner.rejectShort")}
            </button>
            <button type="button" onClick={acceptAll} className={`${cc.barAction} ${cc.barActionAccept}`}>
              {t("cookieConsent.banner.acceptAll")}
            </button>
          </div>
        </DialogPrimitive.Content>
      </DialogPortal>
    </DialogPrimitive.Root>
  );
}
