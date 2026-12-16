import { useCallback, useEffect, useState } from "react";
import { GoogleLogin } from "@react-oauth/google";
import { Link2, Unlink } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  listLinkedOAuthAccountsAPI,
  linkOAuthAccountAPI,
  unlinkOAuthAccountAPI,
  type LinkedOAuthAccount,
  type OAuthLinkReauth,
  type OAuthLinkReauthRequirements,
  type OAuthProviderId,
} from "../../../lib/api";
import { googleOAuthWebClientId } from "../../../lib/googleOAuthWebClientId";
import {
  appleOAuthWebClientId,
  facebookOAuthWebAppId,
  OAUTH_PROVIDER_ORDER,
  providerDisplayName,
} from "../../../lib/oauthProviderIds";
import { requestAppleIdToken, isAppleSdkAvailable } from "../../../lib/appleOAuthWeb";
import {
  captureFacebookOAuthClickContext,
  isFacebookSdkReady,
  registerFacebookOrphanedTokenHandler,
  requestFacebookAccessToken,
  warmFacebookSdk,
} from "../../../lib/facebookOAuthWeb";
import {
  isFacebookOAuthRedirectEnabled,
  submitFacebookOAuthRedirectStart,
} from "../../../lib/facebookOAuthRedirectWeb";
import { beginFacebookOAuthDiagnostic } from "../../../lib/facebookOAuthDiagnostic";
import { isFacebookLoginError } from "../../../lib/facebookLoginError";
import { presentFacebookLoginError } from "../../../lib/facebookOAuthPresent";
import { logClientError } from "../../../lib/clientLog";
import { toUserFriendlyMessage } from "../../../lib/errorMessages";
import { AuthGoogleOAuthScope } from "@/app/components/auth/AuthGoogleOAuthScope";
import { useAuth } from "@/app/hooks/useAuth";
import { isWalkthroughDemoAccount } from "@/app/lib/walkthroughDemo";

const TEAL = "#eb992c";

function providerConfigured(provider: OAuthProviderId): boolean {
  switch (provider) {
    case "google":
      return Boolean(googleOAuthWebClientId()?.trim());
    case "apple":
      return Boolean(appleOAuthWebClientId());
    case "facebook":
      return Boolean(facebookOAuthWebAppId());
  }
}

export function LinkedOAuthAccountsSection({ loading }: { loading?: boolean }) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const walkthroughDemo = isWalkthroughDemoAccount(user);
  const [accounts, setAccounts] = useState<LinkedOAuthAccount[]>([]);
  const [hasPassword, setHasPassword] = useState(true);
  const [fetching, setFetching] = useState(true);
  const [busyProvider, setBusyProvider] = useState<OAuthProviderId | null>(null);
  const [linkingGoogle, setLinkingGoogle] = useState(false);
  const [appleReady, setAppleReady] = useState<boolean | null>(null);
  const [reauthReq, setReauthReq] = useState<OAuthLinkReauthRequirements>({ password: true, totp: false, recentLogin: false });
  /** Sign-in method change waiting for the user to re-enter their factors (F-03). */
  const [pending, setPending] = useState<
    { kind: "link"; provider: OAuthProviderId; idToken: string } | { kind: "unlink"; provider: OAuthProviderId } | null
  >(null);
  const [reauthPassword, setReauthPassword] = useState("");
  const [reauthCode, setReauthCode] = useState("");
  const needsPrompt = reauthReq.password || reauthReq.totp;

  const refresh = useCallback(async () => {
    setFetching(true);
    try {
      const data = await listLinkedOAuthAccountsAPI();
      setAccounts(data.providers ?? []);
      setHasPassword(Boolean(data.hasPassword));
      setReauthReq(
        data.reauth ?? { password: Boolean(data.hasPassword), totp: false, recentLogin: !data.hasPassword },
      );
    } catch (e) {
      logClientError("LinkedOAuthAccountsSection.load", e);
      toast.error(toUserFriendlyMessage(e));
    } finally {
      setFetching(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!appleOAuthWebClientId()) {
      setAppleReady(null);
      return;
    }
    let cancelled = false;
    void isAppleSdkAvailable().then((ok) => {
      if (!cancelled) setAppleReady(ok);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!facebookOAuthWebAppId() || isFacebookSdkReady()) return;
    void warmFacebookSdk().catch(() => {
      // Link UI surfaces errors on click; warm is best-effort.
    });
  }, []);

  useEffect(() => {
    if (busyProvider !== "facebook") return;
    if (isFacebookOAuthRedirectEnabled()) return;
    const safetyMs = 150_000;
    const timer = window.setTimeout(() => {
      setBusyProvider(null);
    }, safetyMs);
    return () => window.clearTimeout(timer);
  }, [busyProvider]);

  const linkedMap = new Map(accounts.map((a) => [a.provider, a]));

  // Apple and Facebook are hidden unless already linked, so existing links can still be removed.
  const visibleProviders = OAUTH_PROVIDER_ORDER.filter((p) =>
    p === "apple" || p === "facebook" ? linkedMap.has(p) : providerConfigured(p) || linkedMap.has(p),
  );

  const submitLink = useCallback(async (provider: OAuthProviderId, idToken: string, reauth: OAuthLinkReauth) => {
    setBusyProvider(provider);
    try {
      await linkOAuthAccountAPI(provider, idToken, reauth);
      toast.success(t("business.accountSettings.toastOAuthLinked", { provider: providerDisplayName(provider) }), {
        style: { background: TEAL, color: "#fff" },
      });
      setLinkingGoogle(false);
      await refresh();
    } catch (e) {
      logClientError("LinkedOAuthAccountsSection.link", e);
      toast.error(toUserFriendlyMessage(e));
    } finally {
      setBusyProvider(null);
    }
  }, [refresh, t]);

  const finishLink = useCallback(async (provider: OAuthProviderId, idToken: string) => {
    if (walkthroughDemo) {
      toast.error(t("business.accountSettings.walkthroughDemoLinkForbidden"));
      setLinkingGoogle(false);
      return;
    }
    if (needsPrompt) {
      setLinkingGoogle(false);
      setPending({ kind: "link", provider, idToken });
      return;
    }
    await submitLink(provider, idToken, {});
  }, [needsPrompt, submitLink, t, walkthroughDemo]);

  useEffect(() => {
    registerFacebookOrphanedTokenHandler((token) => {
      void finishLink("facebook", token);
    });
    return () => registerFacebookOrphanedTokenHandler(null);
  }, [finishLink]);

  useEffect(() => {
    if (busyProvider !== "facebook") return;
    if (isFacebookOAuthRedirectEnabled()) return;
    const safetyMs = 150_000;
    const timer = window.setTimeout(() => {
      setBusyProvider(null);
    }, safetyMs);
    return () => window.clearTimeout(timer);
  }, [busyProvider]);

  const handleUnlink = (provider: OAuthProviderId) => {
    if (needsPrompt) {
      setPending({ kind: "unlink", provider });
      return;
    }
    void submitUnlink(provider, {});
  };

  const submitReauth = () => {
    const current = pending;
    if (!current) return;
    const reauth: OAuthLinkReauth = {
      ...(reauthReq.password ? { currentPassword: reauthPassword } : {}),
      ...(reauthReq.totp ? { code: reauthCode.trim() } : {}),
    };
    setPending(null);
    setReauthPassword("");
    setReauthCode("");
    if (current.kind === "unlink") void submitUnlink(current.provider, reauth);
    else void submitLink(current.provider, current.idToken, reauth);
  };

  const submitUnlink = async (provider: OAuthProviderId, reauth: OAuthLinkReauth) => {
    setBusyProvider(provider);
    try {
      await unlinkOAuthAccountAPI(provider, reauth);
      toast.success(t("business.accountSettings.toastOAuthUnlinked", { provider: providerDisplayName(provider) }), {
        style: { background: TEAL, color: "#fff" },
      });
      await refresh();
    } catch (e) {
      logClientError("LinkedOAuthAccountsSection.unlink", e);
      toast.error(toUserFriendlyMessage(e));
    } finally {
      setBusyProvider(null);
    }
  };

  const handleLink = async (provider: OAuthProviderId) => {
    if (walkthroughDemo) {
      toast.error(t("business.accountSettings.walkthroughDemoLinkForbidden"));
      return;
    }
    if (provider === "google") {
      setLinkingGoogle(true);
      return;
    }
    setBusyProvider(provider);
    try {
      let idToken: string;
      if (provider === "apple") {
        idToken = await requestAppleIdToken();
      } else if (isFacebookOAuthRedirectEnabled()) {
        const correlationId = beginFacebookOAuthDiagnostic();
        submitFacebookOAuthRedirectStart(
          {
            isLogin: true,
            returnPath:
              typeof window !== "undefined" ? window.location.pathname : "/dashboard/settings",
            correlationId,
          },
          "/api/auth/facebook/start/link",
          () => setBusyProvider(null),
        );
        return;
      } else {
        const clickContext = captureFacebookOAuthClickContext();
        const correlationId = beginFacebookOAuthDiagnostic();
        idToken = await requestFacebookAccessToken(clickContext, correlationId);
      }
      await finishLink(provider, idToken);
    } catch (e) {
      logClientError("LinkedOAuthAccountsSection.linkStart", e);
      if (isFacebookLoginError(e)) {
        if (e.kind === "cancelled" || e.kind === "concurrent") {
          setBusyProvider(null);
          return;
        }
        presentFacebookLoginError(e, t, {
          onNotConfigured: () => toast.error(t("auth.oauth.providerNotConfigured")),
          onGeneric: (message) => toast.error(message),
        });
      } else {
        toast.error(toUserFriendlyMessage(e));
      }
      setBusyProvider(null);
    }
  };

  if (visibleProviders.length === 0) {
    return null;
  }

  return (
    <AuthGoogleOAuthScope>
    <div className="space-y-4">
      {walkthroughDemo ? (
        <p className="text-xs text-muted-foreground">
          {t("business.accountSettings.walkthroughDemoLinkForbidden")}
        </p>
      ) : null}
      {!hasPassword ? (
        <p className="text-xs text-muted-foreground">
          {t("business.accountSettings.linkedAccountsPasswordHint")}
        </p>
      ) : null}
      {reauthReq.recentLogin ? (
        <p className="text-xs text-muted-foreground">{t("business.accountSettings.reauthRecentLoginHint")}</p>
      ) : null}
      {pending ? (
        <form
          className="space-y-3 rounded-lg border border-border bg-muted/10 px-4 py-3"
          onSubmit={(e) => {
            e.preventDefault();
            submitReauth();
          }}
        >
          <p className="text-sm font-medium">{t("business.accountSettings.reauthTitle")}</p>
          {reauthReq.password ? (
            <label className="block space-y-1 text-sm">
              <span>{t("business.accountSettings.reauthPasswordLabel")}</span>
              <input
                type="password"
                autoComplete="current-password"
                required
                value={reauthPassword}
                onChange={(e) => setReauthPassword(e.target.value)}
                className="w-full rounded-lg border border-border bg-background px-3 py-2"
              />
            </label>
          ) : null}
          {reauthReq.totp ? (
            <label className="block space-y-1 text-sm">
              <span>{t("business.accountSettings.reauthCodeLabel")}</span>
              <input
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9 ]{6,7}"
                required
                value={reauthCode}
                onChange={(e) => setReauthCode(e.target.value)}
                className="w-full rounded-lg border border-border bg-background px-3 py-2"
              />
            </label>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="submit"
              className="inline-flex min-h-[40px] items-center rounded-lg border border-border px-3 py-2 text-sm hover:bg-muted"
            >
              {t("business.accountSettings.reauthContinue")}
            </button>
            <button
              type="button"
              className="text-xs text-muted-foreground underline"
              onClick={() => {
                setPending(null);
                setReauthPassword("");
                setReauthCode("");
              }}
            >
              {t("business.accountSettings.cancel")}
            </button>
          </div>
        </form>
      ) : null}
      {loading || fetching ? (
        <p className="text-sm text-muted-foreground">{t("business.settings.loading")}</p>
      ) : (
        <ul className="space-y-3">
          {visibleProviders.map((provider) => {
            const linked = linkedMap.get(provider);
            const busy = busyProvider === provider;
            const canLink =
              !walkthroughDemo &&
              providerConfigured(provider) &&
              !(provider === "apple" && appleReady === false);

            return (
              <li
                key={provider}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/10 px-4 py-3"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium">{providerDisplayName(provider)}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {linked
                      ? linked.emailAtLink
                        ? t("business.accountSettings.linkedAs", { email: linked.emailAtLink })
                        : t("business.accountSettings.linkedStatus")
                      : t("business.accountSettings.notLinkedStatus")}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {linked ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleUnlink(provider)}
                      className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm hover:bg-muted disabled:opacity-50"
                    >
                      <Unlink className="h-4 w-4" />
                      {t("business.accountSettings.unlinkProvider")}
                    </button>
                  ) : provider === "google" && linkingGoogle && !walkthroughDemo ? (
                    <div className="min-w-[220px]">
                      <GoogleLogin
                        onSuccess={(cred) => {
                          if (cred.credential) void finishLink("google", cred.credential);
                        }}
                        onError={() => {
                          toast.error(t("auth.oauth.googleOriginError", {
                            origin: typeof window !== "undefined" ? window.location.origin : "",
                          }));
                          setLinkingGoogle(false);
                        }}
                        useOneTap={false}
                        theme="outline"
                        size="medium"
                        text="continue_with"
                        shape="rectangular"
                        width={220}
                      />
                      <button
                        type="button"
                        className="mt-1 text-xs text-muted-foreground underline"
                        onClick={() => setLinkingGoogle(false)}
                      >
                        {t("business.accountSettings.cancel")}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={busy || !canLink}
                      title={
                        walkthroughDemo
                          ? t("business.accountSettings.walkthroughDemoLinkForbidden")
                          : provider === "apple" && appleReady === false
                            ? t("auth.oauth.appleSdkUnavailable")
                            : !canLink
                              ? t("business.accountSettings.providerNotConfigured")
                              : undefined
                      }
                      onClick={() => void handleLink(provider)}
                      className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm hover:bg-muted disabled:opacity-50"
                    >
                      <Link2 className="h-4 w-4" />
                      {t("business.accountSettings.linkProvider")}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
    </AuthGoogleOAuthScope>
  );
}
