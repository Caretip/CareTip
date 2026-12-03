import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { Loader2, ShieldCheck } from "lucide-react";
import "@/styles/bundles/auth.css";
import { AuthCardBrandMark } from "@/app/components/auth/AuthCardBrandMark";
import { acceptPlatformAdminInvitation, inspectPlatformAdminInvitation } from "../../lib/api";
import { toUserFriendlyMessage } from "../../lib/errorMessages";
import { caretipBtnPrimaryFull } from "@/lib/caretipButtonSystem";
import { cn } from "@/lib/utils";

const K = "admin.acceptInvitation";

/** Read the single-use token from the URL fragment (never sent to servers or in Referer headers). */
function tokenFromHash(): string {
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  return params.get("token")?.trim() ?? "";
}

/**
 * Public page for an approved platform-admin invitation. The server checks the token (single use,
 * 72 h, bound to the invited email) and creates the account; MFA enrolment follows at first sign-in.
 */
export function PlatformAdminAcceptInvitationPage() {
  const { t } = useTranslation();
  const token = useMemo(tokenFromHash, []);
  const [state, setState] = useState<"checking" | "ready" | "invalid" | "done">("checking");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    // Drop the token from the address bar and history once read.
    if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
    if (!token) {
      setState("invalid");
      return;
    }
    inspectPlatformAdminInvitation(token)
      .then((r) => {
        setEmail(r.email);
        setState("ready");
      })
      .catch(() => setState("invalid"));
  }, [token]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (password !== confirm) {
      setError(t(`${K}.mismatch`));
      return;
    }
    setBusy(true);
    try {
      await acceptPlatformAdminInvitation(token, password);
      setState("done");
    } catch (err) {
      setError(toUserFriendlyMessage(err) || t(`${K}.failed`));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="caretip-auth-page relative flex min-h-[100dvh] flex-col overflow-x-hidden font-sans">
      <main className="caretip-auth-stage relative flex min-h-0 flex-1 flex-col">
        <div className="caretip-auth-card-wrap caretip-auth-enter relative z-10">
          <div className="caretip-auth-card">
            <div className="caretip-auth-header !mb-5">
              <AuthCardBrandMark />
              <h1 className="caretip-auth-title inline-flex items-center justify-center gap-2">
                <ShieldCheck className="h-5 w-5 text-primary" aria-hidden />
                {t(`${K}.title`)}
              </h1>
            </div>
            {state === "checking" ? (
              <p className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> {t(`${K}.checking`)}
              </p>
            ) : null}
            {state === "invalid" ? (
              <p className="text-center text-sm text-muted-foreground" role="alert">{t(`${K}.invalid`)}</p>
            ) : null}
            {state === "done" ? (
              <div className="space-y-4 text-center">
                <p className="text-sm">{t(`${K}.done`)}</p>
                <Link to="/platform-admin/login" className={cn(caretipBtnPrimaryFull, "caretip-auth-submit inline-flex justify-center")}>
                  {t(`${K}.toLogin`)}
                </Link>
              </div>
            ) : null}
            {state === "ready" ? (
              <form onSubmit={(e) => void submit(e)} className="caretip-auth-form text-foreground" noValidate aria-busy={busy}>
                <p className="caretip-auth-subtitle w-full">{t(`${K}.subtitle`, { email })}</p>
                <input
                  type="password"
                  autoComplete="new-password"
                  placeholder={t(`${K}.password`)}
                  aria-label={t(`${K}.password`)}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="caretip-auth-field"
                />
                <input
                  type="password"
                  autoComplete="new-password"
                  placeholder={t(`${K}.confirm`)}
                  aria-label={t(`${K}.confirm`)}
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  className="caretip-auth-field"
                />
                <p className="text-xs text-muted-foreground">{t(`${K}.rules`)}</p>
                {error ? (
                  <p className="text-sm font-medium text-red-600 dark:text-red-400" role="alert">{error}</p>
                ) : null}
                <button type="submit" disabled={busy} className={cn(caretipBtnPrimaryFull, "caretip-auth-submit relative disabled:cursor-not-allowed")}>
                  {busy ? <Loader2 className="h-4 w-4 animate-spin text-white" aria-hidden /> : t(`${K}.submit`)}
                </button>
              </form>
            ) : null}
          </div>
        </div>
      </main>
    </div>
  );
}
