import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Quiet one-line footer for the sign-in and sign-up forms: the security note plus the legal links,
 * instead of a separate trust badge competing with the form.
 */
export function AuthLegalFooter({ className }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <p className={cn("caretip-auth-legal-footer", className)} aria-label={t("auth.page.legalFooterAria")}>
      <span className="caretip-auth-legal-footer__secure">
        <ShieldCheck className="caretip-auth-legal-footer__icon" aria-hidden />
        {t("auth.trust.secureAuth")}
      </span>
      <span aria-hidden className="caretip-auth-legal-footer__sep">
        ·
      </span>
      <Link to="/privacy" className="caretip-auth-legal-footer__link">
        {t("footer.privacy")}
      </Link>
      <span aria-hidden className="caretip-auth-legal-footer__sep">
        ·
      </span>
      <Link to="/imprint" className="caretip-auth-legal-footer__link">
        {t("footer.imprint")}
      </Link>
    </p>
  );
}
