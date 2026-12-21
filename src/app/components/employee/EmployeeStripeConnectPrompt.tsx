import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, Landmark } from "lucide-react";
import { toast } from "sonner";
import { FixPrompt, type FixPromptDensity } from "../FixPrompt";
import { EMPLOYEE_PAYMENTS_CONNECT_HREF } from "./employeeDashboardNav";
import { employeeStripeConnectPromptActive } from "./employeePayoutAccountPresentation";
import {
  createEmployeeConnectAccountLink,
  getEmployeeConnectStatus,
  type EmployeeConnectStatus,
} from "../../lib/api";
import { logClientError } from "../../lib/clientLog";
import { toUserFriendlyMessage } from "../../lib/errorMessages";
import { performExternalStripeRedirect } from "../../lib/externalStripeRedirect";
import { useStaleExternalStripeStateReset } from "../../hooks/useStaleExternalStripeStateReset";

type EmployeeStripeConnectPromptProps = {
  density?: FixPromptDensity;
  className?: string;
};

export function EmployeeStripeConnectPrompt({ density, className }: EmployeeStripeConnectPromptProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [opening, setOpening] = useState(false);
  const clearOpening = useCallback(() => setOpening(false), []);
  // Back from Stripe can restore this page from the bfcache with the spinner still on.
  useStaleExternalStripeStateReset({ onReset: clearOpening });
  const [data, setData] = useState<EmployeeConnectStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void getEmployeeConnectStatus()
      .then((status) => {
        if (!cancelled) {
          setData(status);
          setError(false);
        }
      })
      .catch((err) => {
        logClientError("EmployeeStripeConnectPrompt", err);
        if (!cancelled) {
          setData(null);
          setError(true);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const issueActive = !loading && !error && employeeStripeConnectPromptActive(data);
  const conditionVersion = data?.connectionState ?? "not_connected";
  const setupStarted = Boolean(data?.hasAccount && data.connectionState !== "not_connected");

  /**
   * Same Account Link the payout page uses (server builds it and its return URL), so the button lands
   * on Stripe at once. If Stripe cannot be reached the payout page explains the state instead.
   */
  const openStripe = useCallback(async (): Promise<boolean> => {
    if (opening) return false;
    setOpening(true);
    try {
      const { url } = await createEmployeeConnectAccountLink();
      if (!performExternalStripeRedirect(url, "connect").ok) {
        throw new Error("Stripe redirect rejected");
      }
      return true;
    } catch (err) {
      logClientError("EmployeeStripeConnectPrompt.openStripe", err);
      toast.error(toUserFriendlyMessage(err) || t("employee.payouts.connectFailed"));
      setOpening(false);
      navigate(EMPLOYEE_PAYMENTS_CONNECT_HREF);
      return false;
    }
  }, [navigate, opening, t]);

  return (
    <FixPrompt
      id="stripeConnect"
      issueActive={issueActive}
      conditionVersion={conditionVersion}
      tone="info"
      density={density}
      icon={<Landmark />}
      title={t(
        setupStarted ? "employee.dashboard.fixConnectTitleIncomplete" : "employee.dashboard.fixConnectTitle",
      )}
      description={t(
        setupStarted ? "employee.dashboard.fixConnectDescIncomplete" : "employee.dashboard.fixConnectDesc",
      )}
      actionLabel={t(
        setupStarted ? "employee.dashboard.fixConnectActionComplete" : "employee.dashboard.fixConnectAction",
      )}
      onAction={openStripe}
      actionBusy={opening}
      actionIcon={<ArrowUpRight className="h-4 w-4" aria-hidden />}
      className={className}
    />
  );
}
