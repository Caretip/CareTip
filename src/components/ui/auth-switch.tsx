import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface AuthCurvedBlobShellProps {
  /** Animates the curved blob toward the sign-up position when true. */
  signUpMode?: boolean;
  brandPanel: ReactNode;
  authPanel: ReactNode;
  className?: string;
}

/** Matches the blob slide in caretip-auth.css (transition 1.8s). */
const SWITCH_MS = 1800;

/**
 * Auth layout with curved-blob sign-in ↔ sign-up animation (desktop); mobile static orange-black stack.
 */
export function AuthCurvedBlobShell({
  signUpMode = false,
  brandPanel,
  authPanel,
  className,
}: AuthCurvedBlobShellProps) {
  /**
   * Set only while a Sign in ↔ Sign up switch is animating (never on first render), so the stylesheet can
   * fade the form out while the arc sweeps across it. Direction-specific, so a switch back mid-slide
   * restarts the fade.
   */
  const [switching, setSwitching] = useState<"to-signup" | "to-signin" | null>(null);
  const previousMode = useRef(signUpMode);
  useEffect(() => {
    if (previousMode.current === signUpMode) return;
    previousMode.current = signUpMode;
    setSwitching(signUpMode ? "to-signup" : "to-signin");
    const timer = window.setTimeout(() => setSwitching(null), SWITCH_MS);
    return () => window.clearTimeout(timer);
  }, [signUpMode]);

  return (
    <main
      className={cn(
        "caretip-auth-curved-container",
        signUpMode && "caretip-auth-curved-container--sign-up",
        switching && `caretip-auth-curved-container--switching-${switching}`,
        className,
      )}
    >
      <div className="caretip-auth-curved-blob" aria-hidden />
      <div className="caretip-auth-curved-brand">
        {brandPanel}
      </div>
      <div className="caretip-auth-mobile-divider" aria-hidden />
      <section className="caretip-auth-split-layout__panel" aria-label="Authentication">
        {authPanel}
      </section>
    </main>
  );
}

/** Alias for shadcn / ui folder convention */
export type AuthSwitchProps = AuthCurvedBlobShellProps;
export const AuthSwitch = AuthCurvedBlobShell;
