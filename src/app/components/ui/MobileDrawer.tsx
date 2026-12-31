import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useReducedMotion } from "motion/react";
import { cn } from "@/lib/utils";
import { DASHBOARD_MOBILE_DRAWER_PANEL_CLASS } from "@/lib/theme/dashboardSidebarUi";
import {
  MOBILE_MENU_DISMISS_GUARD_MS,
  canDismissMobileMenuOverlay,
} from "@/app/lib/mobileMenuDismissGuard";

type MobileDrawerProps = {
  isOpen: boolean;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  /** Defaults to left slide-in panel. */
  side?: "left" | "top" | "bottom";
  ariaLabel?: string;
  /**
   * Close on the browser / Android back button. Opening adds one history entry (same URL);
   * closing any other way removes it again. Links inside should navigate with `replace`
   * so that entry is swapped for the destination instead of staying behind as a duplicate.
   */
  dismissOnBack?: boolean;
};

const SHEET_HISTORY_MARKER = "caretipSheet";

function historyStateMarker(): unknown {
  try {
    return (window.history.state as Record<string, unknown> | null)?.[SHEET_HISTORY_MARKER] ?? null;
  } catch {
    return null;
  }
}

/**
 * Lightweight mobile drawer — instant open, short close, no backdrop-blur (mobile GPU friendly).
 */
export function MobileDrawer({
  isOpen,
  onClose,
  children,
  className,
  side = "left",
  ariaLabel,
  dismissOnBack = false,
}: MobileDrawerProps) {
  const { t } = useTranslation();
  const reduceMotion = useReducedMotion();
  const openedAtRef = useRef(0);
  const [backdropDismissible, setBackdropDismissible] = useState(false);

  useEffect(() => {
    if (!isOpen) {
      setBackdropDismissible(false);
      return;
    }
    openedAtRef.current = performance.now();
    const id = window.setTimeout(
      () => setBackdropDismissible(true),
      MOBILE_MENU_DISMISS_GUARD_MS,
    );
    return () => window.clearTimeout(id);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const html = document.documentElement;
    const body = document.body;
    const prevHtmlOverflow = html.style.overflow;
    const prevBodyOverflow = body.style.overflow;
    html.style.overflow = "hidden";
    body.style.overflow = "hidden";
    // The drawer cannot outrank root-level banners from its stacking context; see caretip-mobile-perf.css.
    html.dataset.caretipMobileDrawerOpen = "";
    return () => {
      html.style.overflow = prevHtmlOverflow;
      body.style.overflow = prevBodyOverflow;
      delete html.dataset.caretipMobileDrawerOpen;
    };
  }, [isOpen]);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  /** A link inside was tapped: its (replace) navigation will swap our history entry. */
  const linkNavigationRef = useRef(false);

  useEffect(() => {
    if (!isOpen || !dismissOnBack) return;
    const marker = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let pushed = false;
    let popped = false;
    linkNavigationRef.current = false;
    const onPopState = () => {
      if (historyStateMarker() === marker) return;
      popped = true;
      onCloseRef.current();
    };
    // Deferred so a StrictMode mount/unmount/mount does not leave a stray entry behind.
    const id = window.setTimeout(() => {
      try {
        const prev = (window.history.state as Record<string, unknown> | null) ?? {};
        window.history.pushState({ ...prev, [SHEET_HISTORY_MARKER]: marker }, "");
        pushed = true;
        window.addEventListener("popstate", onPopState);
      } catch {
        /* History unavailable: the close button, backdrop and Escape still work. */
      }
    }, 0);
    return () => {
      window.clearTimeout(id);
      window.removeEventListener("popstate", onPopState);
      // Closed by button / backdrop / Escape: drop our entry. Not after a link tap: the router
      // navigates asynchronously (lazy page code first), and going back now would cancel it;
      // its `replace` swaps our entry for the destination instead.
      if (pushed && !popped && !linkNavigationRef.current && historyStateMarker() === marker) {
        window.history.back();
      }
    };
  }, [isOpen, dismissOnBack]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const panelMotionClass =
    side === "left"
      ? reduceMotion
        ? "translate-x-0"
        : "caretip-mobile-drawer-panel--open"
      : side === "bottom"
        ? "caretip-mobile-drawer-panel--open-bottom"
        : reduceMotion
          ? "translate-y-0 opacity-100"
          : "caretip-mobile-drawer-panel--open-top";

  const handleBackdropDismiss = () => {
    if (!backdropDismissible || !canDismissMobileMenuOverlay(openedAtRef.current)) return;
    onClose();
  };

  const drawer = (
    <>
      <button
        type="button"
        aria-label={t("nav.closeMenu")}
        className={cn(
          "fixed inset-0 z-40 touch-manipulation bg-black/50 lg:hidden",
          reduceMotion ? "opacity-100" : "caretip-mobile-drawer-backdrop--open",
          side === "bottom" && "caretip-mobile-drawer-backdrop--bottom",
          !backdropDismissible && "pointer-events-none",
        )}
        onClick={handleBackdropDismiss}
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        className={cn(
          "caretip-mobile-drawer-panel fixed z-50 flex touch-manipulation flex-col overflow-x-clip overscroll-contain lg:hidden",
          side === "left"
            ? cn(
                "caretip-mobile-drawer-panel--left inset-y-0 left-0 w-[min(100%,20.5rem)] max-w-[88vw] border-r",
                DASHBOARD_MOBILE_DRAWER_PANEL_CLASS,
              )
            : side === "bottom"
              ? cn("caretip-mobile-drawer-panel--bottom inset-x-0 bottom-0", DASHBOARD_MOBILE_DRAWER_PANEL_CLASS)
              : cn("left-0 right-0 top-full border-b shadow-lg", DASHBOARD_MOBILE_DRAWER_PANEL_CLASS),
          panelMotionClass,
          className,
        )}
        onPointerDown={(e) => e.stopPropagation()}
        onClickCapture={
          dismissOnBack
            ? (e) => {
                const link = (e.target as Element | null)?.closest?.("a[href]");
                if (!link || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                if (link.getAttribute("target") && link.getAttribute("target") !== "_self") return;
                linkNavigationRef.current = true;
              }
            : undefined
        }
      >
        {children}
      </aside>
    </>
  );

  return side === "bottom" ? createPortal(drawer, document.body) : drawer;
}
