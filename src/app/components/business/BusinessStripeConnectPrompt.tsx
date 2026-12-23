import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, Landmark } from "lucide-react";
import { toast } from "sonner";
import { FixPrompt, type FixPromptDensity } from "../FixPrompt";
import { STRIPE_CONNECT_HREF } from "./businessDashboardNav";
import { connectNeedsSetup, useConnectStatus } from "../../hooks/useConnectStatus";
import { useAuth } from "../../hooks/useAuth";
import {
  createConnectAccountLink,
  getEmployeeTipPayoutMode,
  hasClientAccessToken,
  type EmployeeTipPayoutMode,
} from "../../lib/api";
import { logClientError } from "../../lib/clientLog";
import { isApiAuthSessionError } from "../../lib/apiError";
import { isAuthenticatedWithAccessToken } from "../../lib/authRestore";
import { toUserFriendlyMessage } from "../../lib/errorMessages";
import { performExternalStripeRedirect } from "../../lib/externalStripeRedirect";
import { useStaleExternalStripeStateReset } from "../../hooks/useStaleExternalStripeStateReset";

type BusinessStripeConnectPromptProps = {
  density?: FixPromptDensity;
  className?: string;
};

export function BusinessStripeConnectPrompt({ density, className }: BusinessStripeConnectPromptProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [opening, setOpening] = useState(false);
  const clearOpening = useCallback(() => setOpening(false), []);
  // Back from Stripe can restore this page from the bfcache with the spinner still on.
  useStaleExternalStripeStateReset({ onReset: clearOpening });
  const { user, authStatus } = useAuth();
  const apiReady = isAuthenticatedWithAccessToken(user, authStatus);
  const { data, loading, error } = useConnectStatus(apiReady);
  const [payoutMode, setPayoutMode] = useState<EmployeeTipPayoutMode | null>(null);
  /** Mode request finished (success or failure): a failed lookup must not hide the prompt. */
  const [payoutModeSettled, setPayoutModeSettled] = useState(false);
  const issueActive = connectNeedsSetup(data, loading, error);
  const conditionVersion = `${data?.status ?? "not_ready"}:${payoutMode ?? "unknown"}`;

  const setupStarted = Boolean(data?.hasAccount && data.status !== "not_connected");

  /**
   * Same Account Link the Stripe page uses (server builds it and its return URL), so the button lands
   * on Stripe at once. Without Stripe configured, or if the link fails, the Stripe page explains why.
   */
  const openStripe = useCallback(async (): Promise<boolean> => {
    if (opening) return false;
    if (data?.stripeConfigured !== true) {
      navigate(STRIPE_CONNECT_HREF);
      return true;
    }
    setOpening(true);
    try {
      const { url } = await createConnectAccountLink();
      if (!performExternalStripeRedirect(url, "connect").ok) {
        throw new Error("Stripe redirect rejected");
      }
      return true;
    } catch (err) {
      if (!isApiAuthSessionError(err)) {
        logClientError("BusinessStripeConnectPrompt.openStripe", err);
      }
      toast.error(toUserFriendlyMessage(err) || t("business.billing.connect.startError"));
      setOpening(false);
      navigate(STRIPE_CONNECT_HREF);
      return false;
    }
  }, [data?.stripeConfigured, navigate, opening, t]);

  /**
   * Evaluating is a write: reporting "not active" before status has loaded resolves the prompt, and
   * the real report then counts as a new occurrence, which clears the user's dismissal. Only
   * evaluate on known inputs. Payout mode is part of the fingerprint, so it must be known too.
   */
  const evaluationReady =
    !loading && !error && data != null && (!issueActive || payoutModeSettled);

  useEffect(() => {
    // The mode is part of the prompt's fingerprint (dismissals are per status + mode).
    if (!issueActive || !apiReady || !hasClientAccessToken()) return undefined;
    let cancelled = false;
    void getEmployeeTipPayoutMode()
      .then((res) => {
        if (!cancelled) {
          setPayoutMode(res.mode);
          setPayoutModeSettled(true);
        }
      })
      .catch((err) => {
        if (!isApiAuthSessionError(err)) {
          logClientError("BusinessStripeConnectPrompt.mode", err);
        }
        if (!cancelled) {
          setPayoutMode(null);
          setPayoutModeSettled(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [apiReady, issueActive]);

  return (
    <FixPrompt
      id="stripeConnect"
      enabled={evaluationReady}
      issueActive={issueActive}
      conditionVersion={conditionVersion}
      tone="info"
      density={density}
      icon={<Landmark />}
      title={t(setupStarted ? "business.fixConnect.titleIncomplete" : "business.fixConnect.title")}
      description={t(
        setupStarted ? "business.fixConnect.descriptionIncomplete" : "business.fixConnect.description",
      )}
      actionLabel={t(setupStarted ? "business.fixConnect.actionComplete" : "business.fixConnect.action")}
      onAction={openStripe}
      actionBusy={opening}
      actionIcon={<ArrowUpRight className="h-4 w-4" aria-hidden />}
      className={className}
    />
  );
}
