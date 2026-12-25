import { useState, useEffect, useCallback, useRef, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useLocation } from 'react-router';
import "@/styles/bundles/auth.css";
import "@/styles/caretip-auth-refined.css";
import { AuthFieldGroup } from './auth/AuthFieldGroup';
import { AuthEmployeeVenueBanner } from './auth/AuthEmployeeVenueBanner';
import { AuthLegalFooter } from './auth/AuthLegalFooter';
import { AuthCrossLaneLink } from './auth/AuthCrossLaneLink';
import { beginAuthPostLoginTransition, isAuthPostLoginTransitionActive, subscribeAuthPostLoginTransition } from '../lib/authPostLoginTransition';
import { isAuthLogoutTransitionActive, subscribeAuthLogoutTransition } from '../lib/authLogoutTransition';
import {
  beginAuthSignInHandoff,
  markSignInHandoffAuthCompleted,
  markSignInHandoffNavigating,
  isAuthSignInHandoffActive,
  subscribeAuthSignInHandoff,
  endAuthSignInHandoff,
  setAuthSignInHandoffProvider,
  formatSignInHandoffTimingReport,
  getSignInHandoffMaxMs,
  getSignInHandoffTimingSnapshot,
} from '../lib/authSignInHandoff';
import { scheduleAuthNavigationRecovery } from '../lib/authCredentialExchangeDeadline';
import { useSignalLogoutAuthPageReady } from '../lib/useSignalLogoutAuthPageReady';
import { AuthOAuthButtons } from './AuthOAuthButtons';
import { MerchantLegalAcceptanceCheckbox } from './legal/MerchantLegalAcceptanceCheckbox';
import { SignInCard2, type AuthRole } from '@/components/ui/sign-in-card-2';
import { useAuth, type User, parseUser } from '../hooks/useAuth';
import { Eye, EyeOff, Check } from 'lucide-react';
import {
  getPasswordChecklist,
  isPasswordStrong,
  getPasswordStrength,
} from '../lib/passwordValidation';
import { toUserFriendlyMessage } from '../lib/errorMessages';
import {
  resendVerificationEmailAPI,
  isApiRequestError,
  EMAIL_NOT_VERIFIED_CODE,
  isMfaLoginChallenge,
  loginMfaEnableAPI,
  loginMfaVerifyAPI,
} from '../lib/api';
import { classifyMfaVerifyFailure, MFA_CHALLENGE_INVALID } from '../lib/mfaLoginErrors';
import type { OAuthProviderId } from '../lib/oauthProviderIds';
import { validateInviteCode } from "../lib/api";
import { logClientError } from '../lib/clientLog';
import {
  caretipBtnPrimaryCompact,
} from '@/lib/caretipButtonSystem';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import { resolvePostAuthTarget } from '../lib/authRedirects';
import { persistCheckoutIntentFromSearchParams } from '../lib/checkoutIntent';
import { commitAuthUser } from '../lib/authUserStore';
import {
  AuthErrorSlot,
  AuthFormStatusSlot,
  AuthStableSubmitButton,
} from './auth/AuthFormStability';
import { sessionMatchesBusinessStaffAuthTarget, shouldShowLoginSessionResumeUi } from '../lib/authSession';
import { useLoginBootstrapWaitExpired } from '../hooks/useLoginBootstrapWaitExpired';
import { shouldShowAuthBootstrapShell } from '../lib/authBootstrapUi';
import { AuthBootstrapShell } from './auth/AuthBootstrapShell';
import {
  clearValidatedInviteContext,
  readValidatedInviteContext,
  saveValidatedInviteContext,
  type ValidatedInviteContext,
} from '../lib/inviteContextStore';
import { scheduleIdleWork } from "@/lib/publicRouteDefer";
import { connectionDiscouragesPrefetch } from "@/lib/connectionHints";
import { prefetchDashboardRoutes, preparePostAuthDestination } from "../lib/prefetchAuthenticatedRoutes";
import {
  APP_LOADING_PRIORITY,
  useAppLoadingRegistration,
} from "../lib/globalAppLoading";
import { isAppShellInteractive } from "../lib/appShellLifecycle";
import { useSessionEndNotice } from "../hooks/useSessionEndNotice";
import { MobileWebAuthShell } from "./auth/mobileWeb";
import { AuthOAuthProgress, type OAuthProgressProvider } from "./auth/AuthOAuthProgress";
import {
  hasPendingGoogleRedirectHandoff,
  peekGoogleRedirectReturn,
  takeGoogleRedirectHandoff,
} from "../lib/googleOAuthRedirectWeb";

/**
 * Phones and portrait tablets get the stacked mobile shell (orange header band, white form sheet). The
 * desktop split layout's arc only filled a corner of a tall portrait iPad and left half the screen empty.
 * Keep in sync with caretip-mobile-web-auth.css.
 */
const MOBILE_WEB_AUTH_QUERY = "(max-width: 767px), (orientation: portrait) and (max-width: 1100px)";

function subscribeMobileWebAuth(onChange: () => void) {
  const mq = window.matchMedia(MOBILE_WEB_AUTH_QUERY);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

function getMobileWebAuthSnapshot() {
  return window.matchMedia(MOBILE_WEB_AUTH_QUERY).matches;
}

const ROLE_MISMATCH_TOAST_STYLE = { background: '#000000', color: '#ffffff' } as const;

type AuthLane = 'business' | 'employee';

function resolveAuthLane(pathname: string): AuthLane {
  if (pathname === '/employee/login' || pathname === '/join/signup') return 'employee';
  return 'business';
}

export type { AuthRole };

const FIELD_CLASS = "caretip-auth-field";
const FIELD_ICON = "caretip-auth-field caretip-auth-field--has-icon";
const FIELD_PASSWORD = "caretip-auth-field caretip-auth-field--password-toggle";

const FIELD = {
  name: 'fullName',
  inviteCode: 'inviteCode',
  email: 'email',
  password: 'password',
  confirmPassword: 'confirmPassword',
} as const;

export function AuthPage() {
  const { t, i18n } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const authLane = resolveAuthLane(location.pathname);
  const isEmployeeJoinSignup = location.pathname === '/join/signup';
  const role: AuthRole = authLane === 'employee' ? 'employee' : 'business';

  useEffect(() => {
    if (authLane !== 'business') return;
    persistCheckoutIntentFromSearchParams(new URLSearchParams(location.search));
  }, [authLane, location.search]);

  useSessionEndNotice(true);

  const [isLogin, setIsLogin] = useState(() => {
    const sp = new URLSearchParams(location.search);
    if (location.pathname === '/signup' || location.pathname === '/join/signup') return false;
    if (location.pathname === '/auth' && sp.get('mode') === 'signup') return false;
    return true;
  });

  const [inviteContext, setInviteContext] = useState<ValidatedInviteContext | null>(null);
  const [inviteGateReady, setInviteGateReady] = useState(!isEmployeeJoinSignup);
  const inviteGateBlocking = isEmployeeJoinSignup && !inviteGateReady;
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  /** Returning from Google (full-page redirect): the user's own choices on this form before they left. */
  const [googleReturn] = useState(() => {
    const intent = peekGoogleRedirectReturn();
    return intent && intent.isLogin === isLogin ? intent : null;
  });
  const [name, setName] = useState(googleReturn?.name ?? '');
  const [inviteCode, setInviteCode] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [showResendVerification, setShowResendVerification] = useState(false);
  const [resendBusy, setResendBusy] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [showPasswordChecklist, setShowPasswordChecklist] = useState(false);
  const [unlockedFields, setUnlockedFields] = useState<Set<string>>(() => new Set());
  const [pendingMfaToken, setPendingMfaToken] = useState('');
  const [mfaSetupRequired, setMfaSetupRequired] = useState(false);
  const [otpCode, setOtpCode] = useState('');
  const [merchantLegalAccepted, setMerchantLegalAccepted] = useState(
    googleReturn?.merchantLegalAccepted === true,
  );
  const { login, register, loginWithOAuth, logout, user, sessionValidated, authStatus, completeAuthLogin } = useAuth();
  const loginWaitExpired = useLoginBootstrapWaitExpired(authStatus);
  const authInFlightRef = useRef(false);
  const postAuthRedirectRef = useRef<string | null>(null);
  const navigationRecoveryCancelRef = useRef<(() => void) | null>(null);
  /** Suppresses session-resume UI during fresh sign-in before navigation completes. */
  const [authFlowInProgress, setAuthFlowInProgress] = useState(false);
  /**
   * Provider whose credential is being exchanged — shows AuthOAuthProgress over the form. Starts set
   * when a Google redirect hand-off is waiting, so the login form never paints on the way back from
   * Google (it used to show until the exchange began, then flash away again).
   */
  const [oauthProgress, setOauthProgress] = useState<OAuthProgressProvider | null>(() =>
    hasPendingGoogleRedirectHandoff() ? "google" : null,
  );
  const isMobileWebAuth = useSyncExternalStore(
    subscribeMobileWebAuth,
    getMobileWebAuthSnapshot,
    () => false,
  );

  // Form buttons keep local busy state — never reopen the global brand overlay for sign-in/up.
  useAppLoadingRegistration(
    "auth-invite-gate",
    APP_LOADING_PRIORITY.AUTH,
    inviteGateBlocking && !isAppShellInteractive(),
    t("common.loading.sessionCheck"),
  );

  const clearNavigationRecovery = useCallback(() => {
    navigationRecoveryCancelRef.current?.();
    navigationRecoveryCancelRef.current = null;
  }, []);

  const armNavigationRecovery = useCallback(() => {
    clearNavigationRecovery();
    navigationRecoveryCancelRef.current = scheduleAuthNavigationRecovery({
      delayMs: getSignInHandoffMaxMs(),
      isRedirectPending: () => postAuthRedirectRef.current != null,
      onRecover: () => {
        navigationRecoveryCancelRef.current = null;
        postAuthRedirectRef.current = null;
        setIsSubmitting(false);
        setAuthFlowInProgress(false);
        setOauthProgress(null);
        endAuthSignInHandoff("auth_navigation_recovery");
        setError(t("auth.page.navigationRecovery"));
      },
    });
  }, [clearNavigationRecovery, t]);

  useEffect(() => clearNavigationRecovery, [clearNavigationRecovery]);

  /** Single post-auth navigation — cover stays until dashboard shell paints (not widgets). */
  const redirectAfterAuth = useCallback(
    async (sessionUser: User): Promise<boolean> => {
      const target = resolvePostAuthTarget(
        sessionUser,
        (location.state as { from?: unknown } | null)?.from,
      );
      if (location.pathname === target) return false;
      if (postAuthRedirectRef.current === target) return false;
      postAuthRedirectRef.current = target;
      if (!isAuthSignInHandoffActive()) {
        beginAuthSignInHandoff();
      }
      setAuthFlowInProgress(true);
      setIsSubmitting(true);
      markSignInHandoffAuthCompleted();
      void preparePostAuthDestination(target);
      // Cover mounts at root before AuthPage unmounts; soft-nav clears branded overlays.
      flushSync(() => {
        markSignInHandoffNavigating(target);
        beginAuthPostLoginTransition(target);
      });
      navigate(target, { replace: true });
      armNavigationRecovery();
      if (import.meta.env.DEV) {
        // Snapshot mid-flight; final report logs when handoff ends.
        console.info("[AuthHandoff] navigate issued\n" + formatSignInHandoffTimingReport(getSignInHandoffTimingSnapshot()));
      }
      return true;
    },
    [armNavigationRecovery, location.pathname, location.state, navigate],
  );

  const resolvedInviteCode =
    authLane === 'employee' && !isLogin
      ? (inviteContext?.inviteCode ?? inviteCode).trim()
      : '';

  const unlockField = (key: string) => {
    setUnlockedFields((prev) => new Set(prev).add(key));
  };

  const isFieldLocked = (key: string) => !unlockedFields.has(key);

  useEffect(() => {
    const p = location.pathname;
    const sp = new URLSearchParams(location.search);
    if (p === '/signup' || p === '/join/signup' || (p === '/auth' && sp.get('mode') === 'signup')) {
      setIsLogin(false);
    } else if (p === '/login' || p === '/employee/login' || p === '/auth' || p === '/business/login') {
      setIsLogin(true);
    }
  }, [location.pathname, location.search]);

  /** Facebook redirect OAuth → MFA handoff (state only; never in URL). */
  useEffect(() => {
    const state = location.state as {
      mfaChallenge?: {
        mfaRequired?: boolean;
        mfaSetupRequired?: boolean;
        pendingMfaToken?: string;
      };
    } | null;
    const challenge = state?.mfaChallenge;
    const token = challenge?.pendingMfaToken?.trim() ?? "";
    if (!token || challenge?.mfaRequired !== true) return;

    setPendingMfaToken(token);
    setMfaSetupRequired(Boolean(challenge.mfaSetupRequired));
    setOtpCode("");
    setError("");
    setIsLogin(true);
    navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
  }, [location.state, location.pathname, location.search, navigate]);

  useEffect(() => {
    // Both dashboards, before we know which one this visitor needs: skipped on data saver / 2G / 3G,
    // where it competed with the sign-in request itself. preparePostAuthDestination still warms the
    // real destination as soon as the role is known.
    if (connectionDiscouragesPrefetch()) return;
    scheduleIdleWork(() => prefetchDashboardRoutes(), 1500);
  }, []);

  /** Business signup must not accept employee invite params — send to /join. */
  useEffect(() => {
    if (authLane !== 'business') return;
    const sp = new URLSearchParams(location.search);
    if (sp.get('role') === 'employee' || sp.get('inviteCode') || sp.get('code')) {
      const code = (sp.get('inviteCode') || sp.get('code'))?.trim();
      navigate(code ? `/join/${encodeURIComponent(code)}` : '/join', { replace: true });
    }
  }, [authLane, location.search, navigate]);

  /** Employee signup requires persisted validated invite context. */
  useEffect(() => {
    if (!isEmployeeJoinSignup) {
      setInviteGateReady(true);
      return;
    }

    let cancelled = false;
    (async () => {
      const stored = readValidatedInviteContext();
      if (stored?.inviteCode?.trim()) {
        if (!cancelled) {
          setInviteContext(stored);
          setInviteCode(stored.inviteCode);
          setInviteGateReady(true);
        }
        return;
      }

      const sp = new URLSearchParams(location.search);
      const fromUrl = (sp.get('inviteCode') || sp.get('code'))?.trim();
      if (fromUrl) {
        try {
          const validated = await validateInviteCode(fromUrl);
          const ctx = saveValidatedInviteContext({
            inviteCode: fromUrl,
            businessName: validated.businessName,
            businessId: validated.businessId,
            businessSlug: validated.businessSlug,
            businessLocation: validated.businessLocation,
          });
          if (!cancelled) {
            setInviteContext(ctx);
            setInviteCode(ctx.inviteCode);
            setInviteGateReady(true);
          }
          return;
        } catch (err) {
          logClientError('AuthPage.inviteGate', err);
        }
      }

      if (!cancelled) {
        navigate('/join', { replace: true });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [isEmployeeJoinSignup, location.search, navigate]);

  useEffect(() => {
    setUnlockedFields(new Set());
  }, [isLogin, location.pathname]);

  // Login and sign-up routes share this component: an error belongs to the page it happened on.
  const errorPathRef = useRef(location.pathname);
  useEffect(() => {
    if (errorPathRef.current === location.pathname) return;
    errorPathRef.current = location.pathname;
    setError('');
    setShowResendVerification(false);
  }, [location.pathname]);

  const validateEmail = (email: string) => {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  };

  const resumeSessionPending = user != null && !sessionValidated && !loginWaitExpired;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setShowResendVerification(false);

    if (resumeSessionPending) return;
    if (user != null && sessionValidated) {
      setAuthFlowInProgress(true);
      setIsSubmitting(true);
      const navigated = await redirectAfterAuth(user);
      if (!navigated && !postAuthRedirectRef.current) {
        setIsSubmitting(false);
        setAuthFlowInProgress(false);
      }
      return;
    }

    if (!email || !password) {
      setError(t('auth.page.errorBothRequired'));
      return;
    }

    if (!validateEmail(email)) {
      setError(t('auth.page.errorInvalidEmail'));
      return;
    }

    if (!isLogin) {
      if ((authLane === 'employee' || isMobileWebAuth) && !name.trim()) {
        setError(t("auth.page.errorFullName"));
        return;
      }
      if (password !== confirmPassword) {
        setError(t("auth.page.errorPasswordsMismatch"));
        return;
      }
      if (!isPasswordStrong(password)) {
        setError(t("auth.page.errorPasswordWeak"));
        return;
      }
      if (authLane === 'employee' && !resolvedInviteCode) {
        setError(t("auth.page.errorInviteRequired"));
        return;
      }
      if (authLane === 'business' && !merchantLegalAccepted) {
        setError(t("auth.merchantLegalAcceptance.requiredError"));
        return;
      }
    }

    // A completed sign-in that is already navigating must not be repeated by a late second credential
    // or a second tap (would issue a second session).
    if (authInFlightRef.current || postAuthRedirectRef.current) return;
    authInFlightRef.current = true;
    beginAuthSignInHandoff();
    setAuthFlowInProgress(true);
    setIsSubmitting(true);

    try {
      if (isLogin) {
        const result = await login(email, password);
        if (isMfaLoginChallenge(result)) {
          endAuthSignInHandoff("AuthPage_mfa_challenge");
          setPendingMfaToken(result.pendingMfaToken);
          setMfaSetupRequired(Boolean(result.mfaSetupRequired));
          setOtpCode('');
          setIsSubmitting(false);
          setAuthFlowInProgress(false);
          return;
        }
        await redirectAfterAuth(parseUser(result.user));
        return;
      } else {
        const payload = {
          email,
          password,
          name: name.trim() ? name.trim() : undefined,
          role: role as 'business' | 'employee',
          inviteCode: authLane === 'employee' ? resolvedInviteCode : undefined,
          ...(authLane === 'business' ? { merchantLegalAccepted: true } : {}),
        };
        if (authLane === 'employee') {
          await validateInviteCode(resolvedInviteCode);
        }
        const created = await register(payload);
        if (authLane === 'employee') {
          clearValidatedInviteContext();
        }
        const verifyTarget = '/verify-email';
        postAuthRedirectRef.current = verifyTarget;
        markSignInHandoffAuthCompleted();
        void preparePostAuthDestination(verifyTarget);
        flushSync(() => {
          markSignInHandoffNavigating(verifyTarget);
          beginAuthPostLoginTransition(verifyTarget);
        });
        navigate(verifyTarget, {
          replace: true,
          state: { pendingEmail: created.email, pendingRole: created.role },
        });
        armNavigationRecovery();
        return;
      }
    } catch (err) {
      logClientError('AuthPage', err);
      endAuthSignInHandoff("AuthPage_submit_error");
      if (isApiRequestError(err) && err.code === EMAIL_NOT_VERIFIED_CODE) {
        // Ensure we don't keep a stale session from a previous login when backend rejects unverified access.
        try {
          localStorage.removeItem("caretip_user");
          window.dispatchEvent(new CustomEvent("caretip-auth-storage-sync"));
        } catch {
          // ignore
        }
        setError(err.message);
        setShowResendVerification(err.canResend === true);
        // No session is issued for unverified users; keep them here with resend.
        return;
      }
      setShowResendVerification(false);
      const raw = err instanceof Error ? err.message : String(err);
      const msg = toUserFriendlyMessage(err);
      if (
        raw.includes('does not have Business permissions') ||
        raw.includes('does not have Staff permissions')
      ) {
        toast.error(msg, { style: ROLE_MISMATCH_TOAST_STYLE });
      } else {
        setError(msg);
      }
    } finally {
      authInFlightRef.current = false;
      // Keep button spinner until unmount when a post-auth redirect is in flight.
      if (!postAuthRedirectRef.current) {
        setIsSubmitting(false);
        setAuthFlowInProgress(false);
      }
    }
  };

  const handleResendVerification = async () => {
    if (!email.trim() || !password) {
      setError(t('auth.page.resendNeedPassword'));
      return;
    }
    setResendBusy(true);
    setError('');
    try {
      const loc = i18n.resolvedLanguage?.toLowerCase().startsWith("de") ? "de" : "en";
      const r = await resendVerificationEmailAPI(email.trim(), password, loc);
      toast.success(r.message || t('auth.page.toastResendDefault'), {
        style: ROLE_MISMATCH_TOAST_STYLE,
      });
    } catch (err) {
      logClientError('AuthPage.resendVerification', err);
      setError(toUserFriendlyMessage(err));
    } finally {
      setResendBusy(false);
    }
  };

  const handleMfaSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const code = otpCode.replace(/\D/g, "").slice(0, 6);
    if (!pendingMfaToken || code.length !== 6) {
      setError(t('auth.page.mfaCodeRequired'));
      return;
    }
    // A completed sign-in that is already navigating must not be repeated by a late second credential
    // or a second tap (would issue a second session).
    if (authInFlightRef.current || postAuthRedirectRef.current) return;
    authInFlightRef.current = true;
    beginAuthSignInHandoff();
    setAuthFlowInProgress(true);
    setIsSubmitting(true);
    try {
      const data = mfaSetupRequired
        ? await loginMfaEnableAPI(pendingMfaToken, code)
        : await loginMfaVerifyAPI(pendingMfaToken, code);
      const sessionUser = completeAuthLogin(data);
      setPendingMfaToken('');
      setOtpCode('');
      await redirectAfterAuth(sessionUser);
    } catch (err) {
      const kind = classifyMfaVerifyFailure(err);
      if (kind === "unavailable" || kind === "rate_limited") {
        logClientError('AuthPage.mfa', err);
      }
      endAuthSignInHandoff('AuthPage_mfa_error');
      if (kind === "challenge_ended") {
        setPendingMfaToken('');
        setMfaSetupRequired(false);
        setOtpCode('');
        const invalidChallenge = isApiRequestError(err) && err.code === MFA_CHALLENGE_INVALID;
        setError(t(invalidChallenge ? 'auth.page.mfaChallengeInvalid' : 'auth.page.mfaChallengeExpired'));
      } else if (kind === "invalid_code") {
        setOtpCode('');
        setError(t('auth.page.mfaInvalidCode'));
        requestAnimationFrame(() => {
          document.getElementById('auth-mfa-code')?.focus();
        });
      } else if (kind === "rate_limited") {
        setError(t('auth.page.mfaRateLimited'));
      } else {
        setError(t('auth.page.mfaVerifyUnavailable'));
      }
    } finally {
      authInFlightRef.current = false;
      if (!postAuthRedirectRef.current) {
        setIsSubmitting(false);
        setAuthFlowInProgress(false);
      }
    }
  };

  const toggleAuthMode = () => {
    if (authLane === 'employee') {
      navigate(isLogin ? '/join' : '/employee/login', { replace: true });
      setError('');
      setShowResendVerification(false);
      return;
    }

    const nextLogin = !isLogin;
    setIsLogin(nextLogin);
    const base = nextLogin ? '/login' : '/signup';
    navigate(`${base}${location.search}`, { replace: true });
    setError('');
    setShowResendVerification(false);
    setEmail('');
    setPassword('');
    setName('');
    setInviteCode('');
    setConfirmPassword('');
    setShowPassword(false);
    setShowConfirmPassword(false);
    setShowPasswordChecklist(false);
    setUnlockedFields(new Set());
  };

  const nameField = name;
  const merchantLegalAcceptedField = merchantLegalAccepted;
  const resolvedInviteCodeField = resolvedInviteCode;
  const runSocialOAuth = async (
    provider: OAuthProviderId,
    idToken: string,
    /** Google redirect mode: the form state was lost in the full-page redirect — use the saved intent. */
    restored?: { name?: string; inviteCode?: string; merchantLegalAccepted?: boolean },
  ) => {
    const name = restored?.name ?? nameField;
    const merchantLegalAccepted = restored?.merchantLegalAccepted ?? merchantLegalAcceptedField;
    const resolvedInviteCode = (restored?.inviteCode ?? resolvedInviteCodeField).trim();
    // Always complete provider auth → API resolution. Do not short-circuit on an
    // existing CareTip session (that previously redirected as the stale user).
    if (!isLogin && authLane === 'employee') {
      if (!name.trim()) {
        setOauthProgress(null);
        setError(t("auth.page.errorFullName"));
        return;
      }
      if (!resolvedInviteCode) {
        setOauthProgress(null);
        setError(t("auth.page.errorInviteRequired"));
        return;
      }
    }
    if (!isLogin && authLane === 'business' && !merchantLegalAccepted) {
      setOauthProgress(null);
      setError(t("auth.merchantLegalAcceptance.requiredError"));
      return;
    }
    // A completed sign-in that is already navigating must not be repeated by a late second credential
    // or a second tap (would issue a second session).
    if (authInFlightRef.current || postAuthRedirectRef.current) return;
    authInFlightRef.current = true;
    setOauthProgress(provider);
    beginAuthSignInHandoff();
    setAuthSignInHandoffProvider(provider);
    setAuthFlowInProgress(true);
    setIsSubmitting(true);
    setError('');
    setShowResendVerification(false);
    commitAuthUser(null);
    try {
      if (!isLogin && authLane === 'employee') {
        await validateInviteCode(resolvedInviteCode);
      }
      const loggedIn = await loginWithOAuth(provider, idToken, {
        isLogin,
        ...(!isLogin
          ? {
              intendedRole: role,
              name: name.trim() ? name.trim() : undefined,
              inviteCode: authLane === 'employee' ? resolvedInviteCode : undefined,
              ...(authLane === 'business' ? { merchantLegalAccepted: true } : {}),
            }
          : {}),
      });
      if (isMfaLoginChallenge(loggedIn)) {
        endAuthSignInHandoff("AuthPage_mfa_challenge");
        setOauthProgress(null);
        setPendingMfaToken(loggedIn.pendingMfaToken);
        setMfaSetupRequired(Boolean(loggedIn.mfaSetupRequired));
        setOtpCode('');
        setIsSubmitting(false);
        setAuthFlowInProgress(false);
        return;
      }
      if (!isLogin && authLane === 'employee') {
        clearValidatedInviteContext();
      }
      await redirectAfterAuth(loggedIn);
      return;
    } catch (err) {
      logClientError('AuthPage.oauth', err);
      endAuthSignInHandoff("AuthPage_oauth_error");
      setOauthProgress(null);
      setError(toUserFriendlyMessage(err));
      const raw = err instanceof Error ? err.message : String(err);
      if (
        raw.includes('does not have Business permissions') ||
        raw.includes('does not have Staff permissions')
      ) {
        toast.error(toUserFriendlyMessage(err), { style: ROLE_MISMATCH_TOAST_STYLE });
      }
    } finally {
      authInFlightRef.current = false;
      if (!postAuthRedirectRef.current) {
        setIsSubmitting(false);
        setAuthFlowInProgress(false);
        setOauthProgress(null);
      }
    }
  };

  // Google redirect mode (mobile web): finish sign-in once with the sealed credential handed back by
  // /auth/google/complete. One-shot (taken from storage), so refresh/back never replays it.
  const googleRedirectResumedRef = useRef(false);
  useEffect(() => {
    if (googleRedirectResumedRef.current || !hasPendingGoogleRedirectHandoff()) return;
    if (authStatus === "initializing") return;
    googleRedirectResumedRef.current = true;
    const handoff = takeGoogleRedirectHandoff();
    if (!handoff) {
      setOauthProgress(null);
      setError(t("auth.oauth.googleRedirect.error_expired"));
      return;
    }
    void runSocialOAuth("google", handoff, {
      name: googleReturn?.name,
      inviteCode: googleReturn?.inviteCode,
      merchantLegalAccepted: googleReturn?.merchantLegalAccepted,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authStatus]);

  const employeeSignupIncomplete =
    !isLogin && authLane === 'employee' && (!name.trim() || !resolvedInviteCode);

  const signUpDisabled =
    !isLogin &&
    (!email ||
      !validateEmail(email) ||
      !isPasswordStrong(password) ||
      password !== confirmPassword ||
      employeeSignupIncomplete ||
      (authLane === 'business' && !merchantLegalAccepted));

  const showEmployeeSignupFields = !isLogin && authLane === 'employee';

  const logoutHandoffActive = useSyncExternalStore(
    subscribeAuthLogoutTransition,
    isAuthLogoutTransitionActive,
    () => false,
  );
  const postLoginTransitionActive = useSyncExternalStore(
    subscribeAuthPostLoginTransition,
    isAuthPostLoginTransitionActive,
    () => false,
  );
  const signInHandoffActive = useSyncExternalStore(
    subscribeAuthSignInHandoff,
    isAuthSignInHandoffActive,
    () => false,
  );
  const authTransitionPending =
    postLoginTransitionActive ||
    signInHandoffActive ||
    (authFlowInProgress && Boolean(postAuthRedirectRef.current));

  const loginChromeReady =
    !inviteGateBlocking &&
    (logoutHandoffActive ||
      !shouldShowAuthBootstrapShell({
        authStatus,
        authTransitionPending,
        allowImmediateLoginPaint: true,
        waitExpired: loginWaitExpired,
      }));
  useSignalLogoutAuthPageReady(loginChromeReady);

  if (inviteGateBlocking) {
    return <AuthBootstrapShell />;
  }
  if (!loginChromeReady) {
    return <AuthBootstrapShell />;
  }

  // Once the page shows, the form stays: an anonymous first frame, a slow restore and a running
  // sign-in used to leave the desktop card empty.
  const showSignInForm =
    authFlowInProgress ||
    isSubmitting ||
    (!user ||
      !sessionValidated ||
      (!isLogin && !sessionMatchesBusinessStaffAuthTarget(user.role, role)));
  const showAuthenticatedSessionHint = shouldShowLoginSessionResumeUi({
    authStatus,
    user,
    sessionValidated,
    showSignInForm,
    authFlowInProgress: authFlowInProgress || isSubmitting,
  });

  const sessionRoleLabel =
    user?.role === 'platform_admin' || user?.role === 'admin'
      ? t('auth.page.sessionRolePlatformAdmin')
      : user?.role === 'employee'
        ? t('auth.page.sessionRoleStaff')
        : user?.role === 'business'
          ? t('auth.page.sessionRoleBusiness')
          : user?.role ?? '';

  const sessionHintBanner = showAuthenticatedSessionHint ? (
    <div
      className="caretip-auth-session-resume"
      role="region"
      aria-label={t('auth.page.crossSessionRegionAria')}
    >
      <div className="caretip-auth-notice caretip-auth-notice--session-resume">
        <p className="font-medium leading-snug">{t('auth.page.crossSessionBody', { role: sessionRoleLabel })}</p>
        <div className="mt-4 flex flex-col gap-2.5 sm:flex-row sm:flex-wrap">
          <button
            type="button"
            disabled={!user}
            onClick={() => {
              if (!user) return;
              beginAuthSignInHandoff();
              void redirectAfterAuth(user);
            }}
            className={cn(caretipBtnPrimaryCompact, "min-h-10 w-full px-4 text-sm sm:w-auto sm:min-w-[10rem] disabled:opacity-50")}
          >
            {t('auth.page.crossSessionContinue')}
          </button>
          <button
            type="button"
            onClick={() => {
              logout();
              setError('');
            }}
            className="inline-flex min-h-10 w-full items-center justify-center rounded-lg border border-border bg-card px-4 text-sm font-semibold text-foreground shadow-[0_2px_8px_rgba(0,0,0,0.03)] transition-[transform,background-color] duration-150 hover:-translate-y-0.5 hover:bg-muted/60 sm:w-auto"
          >
            {t('auth.page.crossSessionSwitch')}
          </button>
        </div>
      </div>
    </div>
  ) : null;

  const mobileAuthMode = pendingMfaToken
    ? 'otp'
    : isLogin
      ? 'login'
      : 'register';

  return (
    <>
    {oauthProgress ? <AuthOAuthProgress provider={oauthProgress} /> : null}
    <div
      className={cn(
        "caretip-auth-page caretip-auth-page--refined relative font-sans",
        isMobileWebAuth && "caretip-auth-page--has-mobile-web",
      )}
      // While a provider credential is exchanged the form stays mounted but out of reach.
      {...(oauthProgress ? { inert: "", "aria-hidden": true } : {})}
    >
        {isMobileWebAuth ? (
          <MobileWebAuthShell
            mode={mobileAuthMode}
            role={role}
            authLane={authLane}
            name={name}
            email={email}
            password={password}
            confirmPassword={confirmPassword}
            otpCode={otpCode}
            error={error}
            busy={isSubmitting || authFlowInProgress}
            resendBusy={resendBusy}
            showResendVerification={showResendVerification}
            inviteCode={resolvedInviteCode}
            employeeVenueName={inviteContext?.businessName}
            onNameChange={setName}
            onEmailChange={setEmail}
            onPasswordChange={setPassword}
            onConfirmPasswordChange={setConfirmPassword}
            onOtpChange={setOtpCode}
            onToggleMode={toggleAuthMode}
            onSubmit={(e) => void handleSubmit(e)}
            onOtpSubmit={(e) => void handleMfaSubmit(e)}
            onResend={
              pendingMfaToken ? undefined : () => void handleResendVerification()
            }
            onSocialCredential={(provider, token) => void runSocialOAuth(provider, token)}
            merchantLegalAccepted={merchantLegalAccepted}
            onMerchantLegalAcceptedChange={setMerchantLegalAccepted}
            sessionBanner={showAuthenticatedSessionHint ? sessionHintBanner : null}
          />
        ) : (
        // Exactly one form: phones used to mount this one too, hidden by CSS, with a second Google
        // and Facebook setup and a second set of fields.
        <SignInCard2
          isLogin={isLogin}
          onToggleMode={toggleAuthMode}
          formBusy={isSubmitting || authFlowInProgress}
          sessionActive={
            showAuthenticatedSessionHint || authFlowInProgress || postLoginTransitionActive
          }
          authLane={authLane}
          modeScope={isEmployeeJoinSignup ? 'signup-only' : 'both'}
          employeeVenueName={inviteContext?.businessName}
          inviteVerified={Boolean(inviteContext?.inviteCode)}
          onEmployeeSignUpClick={() => navigate('/join', { replace: true })}
        >
          {showAuthenticatedSessionHint ? (
            sessionHintBanner
          ) : pendingMfaToken ? (
          <form
            onSubmit={(e) => void handleMfaSubmit(e)}
            aria-busy={isSubmitting}
            className="caretip-auth-form text-foreground"
            noValidate
          >
              <p className="text-sm leading-snug text-muted-foreground">
                {t("auth.page.mfaSubtitle")}
              </p>
            <AuthFieldGroup label={t("auth.page.mfaCodeLabel")} htmlFor="auth-mfa-code">
              <input
                id="auth-mfa-code"
                placeholder={t("auth.page.mfaCodePlaceholder")}
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                maxLength={6}
                value={otpCode}
                onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                className={FIELD_CLASS}
                aria-invalid={Boolean(error) || undefined}
                aria-describedby={error ? "auth-mfa-error" : undefined}
              />
            </AuthFieldGroup>
            <AuthErrorSlot>
              {error ? (
                <p id="auth-mfa-error" className="text-sm font-medium text-red-600 dark:text-red-400" role="alert">
                  {error}
                </p>
              ) : null}
            </AuthErrorSlot>
            <AuthStableSubmitButton
              type="submit"
              disabled={isSubmitting || otpCode.replace(/\D/g, "").length !== 6}
              className="caretip-auth-submit relative"
            >
              {isSubmitting ? t("auth.mobileWebAuth.verifying") : t("auth.page.mfaVerify")}
            </AuthStableSubmitButton>
            <button
              type="button"
              className="mt-3 text-sm font-semibold text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
              onClick={() => {
                setPendingMfaToken("");
                setMfaSetupRequired(false);
                setOtpCode("");
                setError("");
              }}
            >
              {t("auth.recovery.backToSignIn")}
            </button>
          </form>
          ) : showSignInForm ? (
          <form
            onSubmit={handleSubmit}
            aria-busy={isSubmitting || resumeSessionPending}
            className="caretip-auth-form text-foreground"
            noValidate
          >
            <input
              type="text"
              name="bot_trap"
              tabIndex={-1}
              autoComplete="off"
              aria-hidden
              className="hidden"
              style={{ display: 'none' }}
            />

            {isEmployeeJoinSignup && inviteContext ? (
              <AuthEmployeeVenueBanner
                businessName={inviteContext.businessName}
                businessLocation={inviteContext.businessLocation}
                verified
              />
            ) : null}

            {showEmployeeSignupFields ? (
              <div className="caretip-auth-employee-fields">
                <AuthFieldGroup label={t('auth.page.labelFullName')} htmlFor="auth-full-name">
                  <input
                    placeholder={t('auth.page.placeholderFullName')}
                    type="text"
                    id="auth-full-name"
                    name={FIELD.name}
                    autoComplete="name"
                    value={name}
                    readOnly={isFieldLocked(FIELD.name)}
                    onFocus={() => unlockField(FIELD.name)}
                    onChange={(e) => setName(e.target.value)}
                    className={FIELD_CLASS}
                  />
                </AuthFieldGroup>
              </div>
            ) : null}

            <div className={cn("caretip-auth-oauth", isSubmitting && "caretip-auth-oauth--busy")}>
              <AuthOAuthButtons
                isLogin={isLogin}
                role={role}
                formBusy={isSubmitting || authFlowInProgress}
                name={name}
                inviteCode={resolvedInviteCode}
                merchantLegalAccepted={merchantLegalAccepted}
                onSocialCredential={(provider, token) => void runSocialOAuth(provider, token)}
              />
            </div>

            <div
              className="caretip-auth-oauth-divider relative flex items-center gap-3"
              role="separator"
              aria-label={t('auth.page.dividerOr')}
            >
              <div className="caretip-auth-divider-line" aria-hidden />
              <span className="caretip-auth-oauth-divider__label">{t('auth.page.dividerOr')}</span>
              <div className="caretip-auth-divider-line" aria-hidden />
            </div>

            <AuthFieldGroup label={t('auth.page.labelEmail')} htmlFor="auth-email">
              <input
                placeholder={t('auth.page.placeholderEmailExample')}
                type="email"
                id="auth-email"
                name={FIELD.email}
                inputMode="email"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className={FIELD_CLASS}
              />
            </AuthFieldGroup>

            {isLogin ? (
              <AuthFieldGroup
                label={t('auth.page.labelPassword')}
                htmlFor="auth-password"
                labelAside={
                  <Link to="/forgot-password" className="caretip-auth-inline-link">
                    {t('auth.page.forgotPassword')}
                  </Link>
                }
              >
                <div className="relative">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    id="auth-password"
                    name={FIELD.password}
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className={FIELD_PASSWORD}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="caretip-auth-field-toggle"
                    aria-label={showPassword ? t('auth.page.hidePassword') : t('auth.page.showPassword')}
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </AuthFieldGroup>
            ) : (
              <>
                <div className="caretip-auth-signup-password-row">
                  <AuthFieldGroup label={t('auth.page.labelPassword')} htmlFor="auth-password">
                    <div className="relative">
                      <input
                        type={showPassword ? 'text' : 'password'}
                        id="auth-password"
                        name={FIELD.password}
                        autoComplete="new-password"
                        value={password}
                        onChange={(e) => {
                          setPassword(e.target.value);
                          setShowPasswordChecklist(true);
                        }}
                        onFocus={() => setShowPasswordChecklist(true)}
                        onBlur={() => {
                          if (password.trim() === '') setShowPasswordChecklist(false);
                        }}
                        className={FIELD_PASSWORD}
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword(!showPassword)}
                        className="caretip-auth-field-toggle"
                        aria-label={showPassword ? t('auth.page.hidePassword') : t('auth.page.showPassword')}
                      >
                        {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                      <div className="caretip-auth-password-meter">
                        <div
                          className="caretip-auth-password-meter__fill"
                          style={{
                            transform: `scaleX(${getPasswordStrength(password).score / 100})`,
                            backgroundColor:
                              getPasswordStrength(password).strength === 'strong'
                                ? '#111827'
                                : getPasswordStrength(password).strength === 'fair'
                                  ? '#eb992c'
                                  : '#6B7280',
                            opacity: getPasswordStrength(password).strength === 'weak' ? 0.45 : 1,
                          }}
                        />
                      </div>
                    </div>
                  </AuthFieldGroup>

                  <AuthFieldGroup label={t('auth.page.labelConfirmPassword')} htmlFor="auth-confirm-password">
                    <div className="relative">
                      <input
                        type={showConfirmPassword ? 'text' : 'password'}
                        id="auth-confirm-password"
                        name={FIELD.confirmPassword}
                        autoComplete="new-password"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        className={FIELD_PASSWORD}
                      />
                      <button
                        type="button"
                        onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                        className="caretip-auth-field-toggle"
                        aria-label={
                          showConfirmPassword ? t('auth.page.hidePassword') : t('auth.page.showPassword')
                        }
                      >
                        {showConfirmPassword ? (
                          <EyeOff className="h-4 w-4" />
                        ) : (
                          <Eye className="h-4 w-4" />
                        )}
                      </button>
                    </div>
                  </AuthFieldGroup>
                </div>

                <div
                  className={cn(
                    'caretip-auth-password-rules-slot',
                    !showPasswordChecklist && 'caretip-auth-password-rules-slot--idle',
                  )}
                  aria-hidden={!showPasswordChecklist}
                >
                  <ul className="caretip-auth-password-rules">
                    {[
                      { key: 'minLength', label: t('auth.page.passwordRuleMinLength'), met: getPasswordChecklist(password).minLength },
                      { key: 'upper', label: t('auth.page.passwordRuleUpper'), met: getPasswordChecklist(password).hasUppercase },
                      { key: 'lower', label: t('auth.page.passwordRuleLower'), met: getPasswordChecklist(password).hasLowercase },
                      { key: 'number', label: t('auth.page.passwordRuleNumber'), met: getPasswordChecklist(password).hasNumber },
                      { key: 'special', label: t('auth.page.passwordRuleSpecial'), met: getPasswordChecklist(password).hasSpecial },
                    ].map(({ key, label, met }) => (
                      <li key={key} className={`flex items-center gap-1.5 ${met ? 'text-primary' : ''}`}>
                        <span
                          className={`flex h-3 w-3 flex-shrink-0 items-center justify-center rounded-full ${
                            met ? 'bg-primary text-black' : 'bg-neutral-200 dark:bg-neutral-800'
                          }`}
                        >
                          {met ? <Check className="h-2 w-2" strokeWidth={3} /> : null}
                        </span>
                        {label}
                      </li>
                    ))}
                  </ul>
                </div>
              </>
            )}

            <AuthErrorSlot>{error || null}</AuthErrorSlot>

            <div className="caretip-auth-resend-slot">
              {isLogin && showResendVerification && error ? (
                <AuthStableSubmitButton
                  type="button"
                  variant="secondary"
                  loading={resendBusy}
                  loadingAriaLabel={t('auth.page.resendSending')}
                  disabled={isSubmitting}
                  onClick={() => void handleResendVerification()}
                  className="h-10 min-h-10 text-sm"
                >
                  {t('auth.page.resendVerificationEmail')}
                </AuthStableSubmitButton>
              ) : null}
            </div>

            {!isLogin && authLane === 'business' ? (
              <MerchantLegalAcceptanceCheckbox
                checked={merchantLegalAccepted}
                onCheckedChange={setMerchantLegalAccepted}
                dense
                className="caretip-auth-legal-acceptance"
              />
            ) : null}

            <AuthStableSubmitButton
              type="submit"
              loading={isSubmitting}
              loadingAriaLabel={isLogin ? t("common.loading.signingIn") : t("auth.page.creatingAccountWait")}
              disabled={resumeSessionPending || (!isLogin && signUpDisabled)}
              className="disabled:cursor-not-allowed"
            >
              {isLogin ? t('auth.page.signIn') : t('auth.page.createAccount')}
            </AuthStableSubmitButton>

            <AuthFormStatusSlot>
              {isSubmitting
                ? isLogin
                  ? t("common.loading.signingIn")
                  : t("auth.page.creatingAccountWait")
                : null}
            </AuthFormStatusSlot>

            <AuthCrossLaneLink lane={authLane} isLogin={isLogin} />

            {/* The Sign in / Sign up tabs already switch modes; only the invite sign-up (no tabs) needs this. */}
            {isEmployeeJoinSignup ? (
            <p className="caretip-auth-form-footer">
              {isLogin
                ? authLane === 'employee'
                  ? t('auth.employeeAuth.footerNoAccount')
                  : t('auth.page.footerNoAccount')
                : authLane === 'employee'
                  ? t('auth.employeeAuth.footerHasAccount')
                  : t('auth.page.footerHasAccount')}
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => {
                  if (authLane === 'employee') {
                    navigate(isLogin ? '/join' : '/employee/login', { replace: true });
                    return;
                  }
                  toggleAuthMode();
                }}
                className="font-semibold text-foreground underline-offset-4 transition-colors hover:text-primary hover:underline disabled:opacity-50"
              >
                {isLogin
                  ? authLane === 'employee'
                    ? t('auth.employeeAuth.footerJoinTeam')
                    : t('auth.page.footerSignUp')
                  : authLane === 'employee'
                    ? t('auth.page.footerSignIn')
                    : t('auth.page.footerSignIn')}
              </button>
            </p>
            ) : null}

            <AuthLegalFooter />
          </form>
          ) : null}
        </SignInCard2>
        )}
    </div>
    </>
  );
}
