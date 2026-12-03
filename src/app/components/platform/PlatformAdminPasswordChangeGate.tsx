import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff, KeyRound, Loader2 } from "lucide-react";
import { toast } from "sonner";
import "@/styles/bundles/auth.css";
import { AuthCardBrandMark } from "@/app/components/auth/AuthCardBrandMark";
import { useAuth } from "../../hooks/useAuth";
import { changePasswordAPI } from "../../lib/api";
import { toUserFriendlyMessage } from "../../lib/errorMessages";
import { caretipBtnPrimaryFull } from "@/lib/caretipButtonSystem";
import { cn } from "@/lib/utils";

const K = "admin.passwordChangeGate";

/**
 * Shown instead of the platform workspace while an operator-provisioned admin still has the
 * initial password (passwordChangeRequired). The server refuses every platform route until the
 * password is replaced; changing it ends all sessions, so the admin then signs in again.
 */
export function PlatformAdminPasswordChangeGate() {
  const { t } = useTranslation();
  const { logout } = useAuth();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (!current || !next) {
      setError(t(`${K}.required`));
      return;
    }
    if (next !== confirm) {
      setError(t(`${K}.mismatch`));
      return;
    }
    if (next === current) {
      setError(t(`${K}.sameAsCurrent`));
      return;
    }
    setBusy(true);
    try {
      await changePasswordAPI(current, next);
      toast.success(t(`${K}.success`));
      logout();
    } catch (err) {
      setError(toUserFriendlyMessage(err) || t(`${K}.failed`));
      setBusy(false);
    }
  };

  const type = show ? "text" : "password";
  return (
    <div className="caretip-auth-page relative flex min-h-[100dvh] flex-col overflow-x-hidden font-sans">
      <main className="caretip-auth-stage relative flex min-h-0 flex-1 flex-col">
        <div className="caretip-auth-card-wrap caretip-auth-enter relative z-10">
          <div className="caretip-auth-card">
            <div className="caretip-auth-header !mb-5">
              <AuthCardBrandMark />
              <h1 className="caretip-auth-title inline-flex items-center justify-center gap-2">
                <KeyRound className="h-5 w-5 text-primary" aria-hidden />
                {t(`${K}.title`)}
              </h1>
              <p className="caretip-auth-subtitle w-full">{t(`${K}.subtitle`)}</p>
            </div>
            <form onSubmit={(e) => void submit(e)} className="caretip-auth-form text-foreground" noValidate aria-busy={busy}>
              <div className="relative">
                <input
                  id="admin-initial-password"
                  type={type}
                  autoComplete="current-password"
                  placeholder={t(`${K}.currentPlaceholder`)}
                  aria-label={t(`${K}.currentPlaceholder`)}
                  value={current}
                  onChange={(e) => setCurrent(e.target.value)}
                  className="caretip-auth-field caretip-auth-field--password-toggle"
                />
                <button
                  type="button"
                  onClick={() => setShow((v) => !v)}
                  className="caretip-auth-field-toggle"
                  aria-label={show ? t("admin.loginPage.hidePassword") : t("admin.loginPage.showPassword")}
                >
                  {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
              <input
                id="admin-new-password"
                type={type}
                autoComplete="new-password"
                placeholder={t(`${K}.newPlaceholder`)}
                aria-label={t(`${K}.newPlaceholder`)}
                value={next}
                onChange={(e) => setNext(e.target.value)}
                className="caretip-auth-field"
              />
              <input
                id="admin-confirm-password"
                type={type}
                autoComplete="new-password"
                placeholder={t(`${K}.confirmPlaceholder`)}
                aria-label={t(`${K}.confirmPlaceholder`)}
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                className="caretip-auth-field"
              />
              <p className="text-xs text-muted-foreground">{t(`${K}.rules`)}</p>
              {error ? (
                <p className="text-sm font-medium text-red-600 dark:text-red-400" role="alert">
                  {error}
                </p>
              ) : null}
              <button
                type="submit"
                disabled={busy}
                className={cn(caretipBtnPrimaryFull, "caretip-auth-submit relative disabled:cursor-not-allowed")}
              >
                {busy ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin text-white" aria-hidden />
                    {t(`${K}.saving`)}
                  </>
                ) : (
                  t(`${K}.submit`)
                )}
              </button>
              <button type="button" onClick={() => logout()} className="text-sm font-medium text-muted-foreground underline-offset-2 hover:underline">
                {t(`${K}.signOut`)}
              </button>
            </form>
          </div>
        </div>
      </main>
    </div>
  );
}
