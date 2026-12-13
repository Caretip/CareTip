import { type FormEvent, type ReactNode } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { ArrowLeft, ShieldCheck } from "lucide-react";
import { CareTipLogo } from "@/app/components/CareTipLogo";
import type { AuthRole } from "@/components/ui/sign-in-card-2";
import { AuthButton } from "./AuthButton";
import { AuthCard } from "./AuthCard";
import { AuthHeader } from "./AuthHeader";
import { AuthInput } from "./AuthInput";
import { OTPInput } from "./OTPInput";
import { SocialLoginRow } from "./SocialLoginRow";
import { MerchantLegalAcceptanceCheckbox } from "@/app/components/legal/MerchantLegalAcceptanceCheckbox";
import { AuthLegalFooter } from "@/app/components/auth/AuthLegalFooter";
import { AuthCrossLaneLink } from "@/app/components/auth/AuthCrossLaneLink";
import type { OAuthProviderId } from "@/app/lib/oauthProviderIds";
import "@/styles/caretip-mobile-web-auth.css";

function MobileWebAuthBackNav() {
  const { t } = useTranslation();
  const label = t("staticPages.common.backToHome");

  return (
    <div className="mw-auth-topbar">
      <Link to="/" className="mw-auth-back" aria-label={label}>
        <ArrowLeft className="mw-auth-back__icon" strokeWidth={2.25} aria-hidden />
        <span className="mw-auth-back__label">{label}</span>
      </Link>
    </div>
  );
}

function MobileWebAuthHero({
  title,
  subtitle,
  icon,
}: {
  title?: string;
  subtitle?: string;
  icon?: ReactNode;
}) {
  return (
    <div className="mw-auth-hero">
      <div className="mw-auth-hero__bar">
        <MobileWebAuthBackNav />
        <div className="mw-auth-brand">
          <CareTipLogo size="auth" variant="wordmark" tone="white" className="mw-auth-brand__logo" />
        </div>
      </div>
      {title ? <AuthHeader title={title} subtitle={subtitle} icon={icon} /> : null}
    </div>
  );
}

export type MobileWebAuthMode = "login" | "register" | "otp";

export type MobileWebAuthShellProps = {
  mode: MobileWebAuthMode;
  role: AuthRole;
  authLane: "business" | "employee";
  name: string;
  email: string;
  password: string;
  confirmPassword: string;
  otpCode: string;
  error: string;
  busy: boolean;
  resendBusy?: boolean;
  showResendVerification?: boolean;
  inviteCode?: string;
  employeeVenueName?: string;
  onNameChange: (v: string) => void;
  onEmailChange: (v: string) => void;
  onPasswordChange: (v: string) => void;
  onConfirmPasswordChange: (v: string) => void;
  onOtpChange: (v: string) => void;
  onToggleMode: () => void;
  onSubmit: (e: FormEvent) => void;
  onOtpSubmit: (e: FormEvent) => void;
  onResend?: () => void;
  onSocialCredential: (provider: OAuthProviderId, idToken: string) => void;
  sessionBanner?: ReactNode;
  merchantLegalAccepted?: boolean;
  onMerchantLegalAcceptedChange?: (v: boolean) => void;
};

export function MobileWebAuthShell({
  mode,
  role: _role,
  authLane,
  name,
  email,
  password,
  confirmPassword,
  otpCode,
  error,
  busy,
  resendBusy = false,
  showResendVerification = false,
  inviteCode = "",
  employeeVenueName,
  onNameChange,
  onEmailChange,
  onPasswordChange,
  onConfirmPasswordChange,
  onOtpChange,
  onToggleMode,
  onSubmit,
  onOtpSubmit,
  onResend,
  onSocialCredential,
  sessionBanner,
  merchantLegalAccepted = false,
  onMerchantLegalAcceptedChange,
}: MobileWebAuthShellProps) {
  const { t } = useTranslation();
  const isEmployee = authLane === "employee";
  const isLogin = mode === "login";
  const legalGateOk = isLogin || isEmployee || merchantLegalAccepted;
  const allowSocialSignUp =
    isLogin ||
    (!isEmployee && merchantLegalAccepted) ||
    (isEmployee && inviteCode.trim().length > 0 && name.trim().length > 0);

  if (sessionBanner) {
    return (
      <div className="mw-auth" data-mw-auth="session">
        <div className="mw-auth__inner">
          <MobileWebAuthHero />
          <AuthCard>{sessionBanner}</AuthCard>
        </div>
      </div>
    );
  }

  if (mode === "otp") {
    return (
      <div className="mw-auth" data-mw-auth="otp">
        <div className="mw-auth__inner">
          <MobileWebAuthHero
            title={onResend ? t("auth.mobileWebAuth.otpTitle") : t("auth.page.mfaCodeLabel")}
            subtitle={onResend ? t("auth.mobileWebAuth.otpSubtitle") : t("auth.page.mfaSubtitle")}
            icon={
              <div className="mw-auth-header__icon-badge" aria-hidden>
                <ShieldCheck className="h-7 w-7" strokeWidth={2.25} />
              </div>
            }
          />
          <AuthCard variant="otp">
            <form className="mw-auth-form" onSubmit={onOtpSubmit} noValidate>
              <OTPInput
                value={otpCode}
                onChange={onOtpChange}
                disabled={busy}
                ariaLabel={t("auth.mobileWebAuth.otpAria")}
              />
              {onResend ? (
              <p className="mw-auth-resend">
                {t("auth.mobileWebAuth.otpResendPrompt")}{" "}
                <button
                  type="button"
                  className="mw-auth-resend__action"
                  disabled={busy || resendBusy}
                  onClick={() => onResend()}
                >
                  {t("auth.mobileWebAuth.otpResend")}
                </button>
              </p>
              ) : null}
              <p className="mw-auth-error" role="alert">{error}</p>
              <AuthButton loading={busy} loadingLabel={t("auth.mobileWebAuth.verifying")}>
                {t("auth.mobileWebAuth.verify")}
              </AuthButton>
            </form>
          </AuthCard>
        </div>
      </div>
    );
  }

  return (
    <div className="mw-auth" data-mw-auth={mode}>
      <div className="mw-auth__inner">
        <MobileWebAuthHero
          title={
            isLogin
              ? t("auth.mobileWebAuth.loginTitle")
              : isEmployee
                ? employeeVenueName
                  ? t("auth.employeeAuth.titleWelcomeVenue", { venue: employeeVenueName })
                  : t("auth.employeeAuth.titleJoinTeam")
                : t("auth.mobileWebAuth.registerTitle")
          }
          subtitle={
            isLogin
              ? t("auth.mobileWebAuth.loginSubtitle")
              : isEmployee
                ? t("auth.employeeAuth.subtitleInviteVerified")
                : t("auth.mobileWebAuth.registerSubtitle")
          }
        />

        <AuthCard>
          <form
            className="mw-auth-form"
            onSubmit={(e) => {
              if (!legalGateOk) {
                e.preventDefault();
                return;
              }
              onSubmit(e);
            }}
            noValidate
          >
            <input
              type="text"
              name="bot_trap"
              tabIndex={-1}
              autoComplete="off"
              aria-hidden
              className="hidden"
              style={{ display: "none" }}
            />

            <SocialLoginRow
              disabled={busy}
              isLogin={isLogin}
              role={_role}
              name={name}
              inviteCode={inviteCode}
              merchantLegalAccepted={merchantLegalAccepted}
              allowSocialSignUp={allowSocialSignUp}
              blockedTitle={
                !isLogin && !isEmployee && !merchantLegalAccepted
                  ? t("auth.merchantLegalAcceptance.requiredError")
                  : undefined
              }
              onSocialCredential={onSocialCredential}
            />

            <div className="mw-auth-divider" role="separator">
              {t("auth.page.dividerOr")}
            </div>

            {!isLogin ? (
              <AuthInput
                label={t("auth.mobileWebAuth.labelName")}
                name="fullName"
                autoComplete="name"
                placeholder={t("auth.mobileWebAuth.placeholderName")}
                value={name}
                onChange={(e) => onNameChange(e.target.value)}
                disabled={busy}
              />
            ) : null}

            <AuthInput
              label={t("auth.page.labelEmail")}
              id={isLogin ? "mw-auth-email" : undefined}
              name="email"
              type="email"
              inputMode="email"
              autoComplete="email"
              placeholder={t("auth.page.placeholderEmailExample")}
              value={email}
              onChange={(e) => onEmailChange(e.target.value)}
              disabled={busy}
            />

            <AuthInput
              label={t("auth.page.labelPassword")}
              name="password"
              passwordToggle
              autoComplete={isLogin ? "current-password" : "new-password"}
              labelAside={
                isLogin ? (
                  <Link to="/forgot-password" className="mw-auth-forgot__link">
                    {t("auth.page.forgotPassword")}
                  </Link>
                ) : undefined
              }
              value={password}
              onChange={(e) => onPasswordChange(e.target.value)}
              disabled={busy}
            />

            {!isLogin ? (
              <AuthInput
                label={t("auth.page.labelConfirmPassword")}
                name="confirmPassword"
                passwordToggle
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => onConfirmPasswordChange(e.target.value)}
                disabled={busy}
              />
            ) : null}

            {!isLogin && !isEmployee ? (
              <MerchantLegalAcceptanceCheckbox
                checked={merchantLegalAccepted}
                onCheckedChange={(v) => onMerchantLegalAcceptedChange?.(v)}
                dense
                className="mw-auth-checkbox"
              />
            ) : null}

            <p className="mw-auth-error" role="alert">{error}</p>

            {isLogin && showResendVerification ? (
              <AuthButton
                type="button"
                variant="secondary"
                loading={resendBusy}
                onClick={() => onResend?.()}
              >
                {t("auth.page.resendVerificationEmail")}
              </AuthButton>
            ) : null}

            <AuthButton
              loading={busy}
              loadingLabel={
                isLogin ? t("common.loading.signingIn") : t("auth.page.creatingAccountWait")
              }
              disabled={!legalGateOk}
            >
              {isLogin ? t("auth.mobileWebAuth.logIn") : t("auth.mobileWebAuth.signUp")}
            </AuthButton>
          </form>

          <p className="mw-auth-footer">
            {isLogin
              ? t("auth.mobileWebAuth.footerNoAccount")
              : t("auth.mobileWebAuth.footerHasAccount")}{" "}
            <button
              type="button"
              className="mw-auth-footer__action"
              onClick={onToggleMode}
              disabled={busy}
            >
              {isLogin ? t("auth.mobileWebAuth.signUpLink") : t("auth.mobileWebAuth.signInLink")}
            </button>
          </p>

          <AuthCrossLaneLink lane={authLane} isLogin={isLogin} className="mw-auth-cross-lane" />

          <AuthLegalFooter className="mw-auth-legal-footer" />
        </AuthCard>
      </div>
    </div>
  );
}
