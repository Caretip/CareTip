import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { Landmark, Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  clearEmployeeConnectStatusClientCache,
  createEmployeeConnectAccountLink,
  createEmployeeConnectLoginLink,
  getEmployeeConnectStatus,
  type EmployeeConnectStatus,
} from "../../lib/api";
import { toUserFriendlyMessage } from "../../lib/errorMessages";
import { formatEur } from "../../lib/formatEur";
import { logClientError } from "../../lib/clientLog";
import { performExternalStripeRedirect } from "../../lib/externalStripeRedirect";
import { useClearStaleStripeRedirectBusy } from "../../hooks/useClearStaleStripeRedirectBusy";
import { Button } from "../ui/button";
import { EmployeePayoutMethodCard } from "./EmployeePayoutMethodCard";
import { PayoutWorkspacePanel } from "../finance/payout/PayoutWorkspacePanel";
import { employeeUi } from "./employeeDashboardUi";
import { caretipBtnPrimary } from "@/lib/caretipButtonSystem";
import { cn } from "@/lib/utils";
import {
  employeeConnectIsBusinessDistribution,
  employeePayoutAccountBodyKey,
  employeePayoutHeldBufferCents,
  employeePayoutPrimaryCta,
  employeePayoutPrimaryCtaKey,
  employeePayoutShowAccountSection,
  employeePayoutShowPrimaryStripeCta,
  employeePayoutUiPhase,
  isEmployeePayoutReady,
} from "./employeePayoutAccountPresentation";

type Phase = ReturnType<typeof employeePayoutUiPhase>;

function phaseDotClass(phase: Phase): string {
  if (phase === "ready") return "caretip-payout-account-status__dot--success";
  if (phase === "error") return "caretip-payout-account-status__dot--danger";
  if (phase === "attention" || phase === "setup_incomplete") return "caretip-payout-account-status__dot--warning";
  return "";
}

const payoutActionClass =
  "h-auto min-h-11 w-full min-w-0 whitespace-normal px-4 py-2 text-center leading-snug";

/**
 * The Stripe payout account.
 * - layout "hero": no account yet — one onboarding card that leads the page with the Connect action.
 * - layout "rail": status, where payouts land, and the account actions, in the side rail.
 */
export function EmployeePayoutAccountCard(props: {
  /** Authoritative Business routing from connect status; optional until this card’s own load completes. */
  businessDistribution?: boolean;
  last4?: string | null;
  destinationKind?: "card" | "bank_account" | null;
  layout?: "hero" | "rail";
}) {
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const [data, setData] = useState<EmployeeConnectStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"onboarding" | "dashboard" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const status = await getEmployeeConnectStatus();
      setData(status);
    } catch (err) {
      logClientError("EmployeePayoutAccountCard", err);
      setError(toUserFriendlyMessage(err) || t("employee.payouts.loadError"));
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useClearStaleStripeRedirectBusy(setBusy, "payoutConnect", searchParams);

  useEffect(() => {
    const flag = searchParams.get("payoutConnect");
    if (flag !== "return" && flag !== "refresh") return;
    clearEmployeeConnectStatusClientCache();
    void reload().then(() => {
      if (flag === "refresh") {
        toast.message(t("employee.payouts.linkExpired"));
      } else {
        toast.success(t("employee.payouts.returned"));
      }
      const next = new URLSearchParams(searchParams);
      next.delete("payoutConnect");
      setSearchParams(next, { replace: true });
    });
  }, [reload, searchParams, setSearchParams, t]);

  const onConnect = async () => {
    setBusy("onboarding");
    try {
      const { url } = await createEmployeeConnectAccountLink();
      const redirect = performExternalStripeRedirect(url, "connect");
      if (!redirect.ok) {
        toast.error(t("employee.payouts.redirectFailed"));
        setBusy(null);
      }
    } catch (err) {
      logClientError("EmployeePayoutAccountCard.connect", err);
      toast.error(toUserFriendlyMessage(err) || t("employee.payouts.connectFailed"));
      setBusy(null);
    }
  };

  const onDashboard = async () => {
    setBusy("dashboard");
    try {
      const { url } = await createEmployeeConnectLoginLink();
      const redirect = performExternalStripeRedirect(url, "expressDashboard");
      if (!redirect.ok) {
        toast.error(t("employee.payouts.redirectFailed"));
        setBusy(null);
      }
    } catch (err) {
      logClientError("EmployeePayoutAccountCard.dashboard", err);
      toast.error(toUserFriendlyMessage(err) || t("employee.payouts.dashboardFailed"));
      setBusy(null);
    }
  };

  const phase = employeePayoutUiPhase({ loading, error, data });
  const state = data?.connectionState ?? "not_connected";
  const ready = isEmployeePayoutReady(data);
  const primaryCta = employeePayoutPrimaryCta(phase);
  const businessDistribution =
    employeeConnectIsBusinessDistribution(data) || props.businessDistribution === true;
  const bodyKey = employeePayoutAccountBodyKey(businessDistribution, phase, state);
  const showPrimaryCta = employeePayoutShowPrimaryStripeCta(businessDistribution, phase);
  const heldBufferCents = employeePayoutHeldBufferCents(data, phase);
  const hero = props.layout === "hero";

  if (!employeePayoutShowAccountSection(businessDistribution, phase)) {
    return null;
  }

  if (phase === "loading") {
    return (
      <PayoutWorkspacePanel paddingClassName="p-5 sm:px-6">
        <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          {t("employee.payouts.loading")}
        </div>
      </PayoutWorkspacePanel>
    );
  }

  if (phase === "error") {
    return (
      <PayoutWorkspacePanel paddingClassName="p-5 sm:px-6">
        <div className="space-y-3" role="alert">
          <p className="text-sm font-medium text-destructive">{error}</p>
          <p className="text-xs text-muted-foreground">{t("employee.payouts.statusErrorHint")}</p>
          <Button
            type="button"
            variant="outline"
            className={cn(employeeUi.btnSecondary, payoutActionClass)}
            onClick={() => void reload()}
          >
            {t("employee.payouts.retry")}
          </Button>
        </div>
      </PayoutWorkspacePanel>
    );
  }

  const statusLabel = ready ? t("employee.payouts.connectedReady") : t(`employee.payouts.state.${state}`);
  const bodyText =
    phase === "ready" && !businessDistribution
      ? t("employee.payouts.stripeSchedule")
      : bodyKey
        ? t(bodyKey)
        : null;

  const status = (
    <div className="caretip-payout-account-status">
      <span className={cn("caretip-payout-account-status__dot", phaseDotClass(phase))} aria-hidden />
      <span className="text-sm font-semibold text-foreground">
        <span className="sr-only">{t("employee.payouts.colStatus")}: </span>
        {statusLabel}
      </span>
    </div>
  );

  const heldBuffer =
    heldBufferCents > 0 ? (
      <div role="note" data-payout-held-buffer>
        <p className="caretip-payout-onboard__held">
          {t("employee.payouts.heldBuffer.title", { amount: formatEur(heldBufferCents / 100) })}
        </p>
        <p className="mt-1 text-xs leading-snug text-muted-foreground">
          {t(
            phase === "not_connected"
              ? "employee.payouts.heldBuffer.bodyConnect"
              : "employee.payouts.heldBuffer.bodyFinish",
          )}
        </p>
      </div>
    ) : null;

  const actions = (
    <div className="grid min-w-0 gap-2">
      {showPrimaryCta && primaryCta ? (
        <Button
          type="button"
          variant={ready ? "outline" : "default"}
          className={cn(ready ? employeeUi.btnSecondary : caretipBtnPrimary, payoutActionClass)}
          onClick={() => void onConnect()}
          disabled={busy != null || data?.stripeConfigured === false}
          data-payout-cta={primaryCta}
        >
          {busy === "onboarding" ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
          {t(employeePayoutPrimaryCtaKey(primaryCta))}
        </Button>
      ) : null}
      {!ready && data?.canOpenDashboard ? (
        <Button
          type="button"
          variant="outline"
          className={cn(employeeUi.btnSecondary, payoutActionClass)}
          onClick={() => void onDashboard()}
          disabled={busy != null}
          data-payout-cta="dashboard"
        >
          {busy === "dashboard" ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
          {t("employee.payouts.openDashboard")}
        </Button>
      ) : null}
      {data?.stripeConfigured === false ? (
        <p className="text-xs text-muted-foreground">{t("employee.payouts.notConfigured")}</p>
      ) : null}
    </div>
  );

  if (hero) {
    return (
      <section className="caretip-payout-panel caretip-payout-onboard" aria-labelledby="employee-payout-account-heading">
        <div className="min-w-0">
          <span className="caretip-payout-onboard__icon" aria-hidden>
            <Landmark className="size-5" strokeWidth={1.9} />
          </span>
          <h2 id="employee-payout-account-heading" className="caretip-payout-onboard__title">
            {t(businessDistribution ? "employee.payouts.accountTitleCompact" : "employee.payouts.accountTitle")}
          </h2>
          {bodyText ? <p className="caretip-payout-onboard__body">{bodyText}</p> : null}
          {status}
        </div>
        <div className="caretip-payout-onboard__steps">
          {heldBuffer}
          {actions}
        </div>
      </section>
    );
  }

  return (
    <PayoutWorkspacePanel paddingClassName="p-5 sm:px-6" aria-labelledby="employee-payout-account-heading">
      <h2 id="employee-payout-account-heading" className="caretip-payout-section-title">
        {t(businessDistribution ? "employee.payouts.accountTitleCompact" : "employee.payouts.dashboard.payoutAccount")}
      </h2>
      {status}
      {bodyText ? <p className="caretip-payout-section-lead mt-2">{bodyText}</p> : null}
      {heldBuffer ? <div className="mt-4 rounded-xl bg-muted/40 px-3.5 py-3">{heldBuffer}</div> : null}
      {props.last4 || ready ? (
        <div className="mt-4">
          <EmployeePayoutMethodCard last4={props.last4 ?? null} kind={props.destinationKind ?? null} />
          {ready && data?.canOpenDashboard ? (
            <button
              type="button"
              className="caretip-payout-link mt-3"
              onClick={() => void onDashboard()}
              disabled={busy != null}
              data-payout-cta="dashboard"
            >
              {busy === "dashboard" ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
              {t("employee.payouts.dashboard.changeAccount")}
            </button>
          ) : null}
        </div>
      ) : null}
      {(showPrimaryCta && primaryCta) || (!ready && data?.canOpenDashboard) || data?.stripeConfigured === false ? (
        <div className="mt-4">{actions}</div>
      ) : null}
    </PayoutWorkspacePanel>
  );
}
