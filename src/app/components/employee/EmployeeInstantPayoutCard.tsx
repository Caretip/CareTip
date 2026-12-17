import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, Zap } from "lucide-react";
import { toast } from "sonner";
import {
  createEmployeeInstantPayout,
  getEmployeeInstantPayoutEligibility,
  type EmployeeInstantPayoutEligibility,
} from "../../lib/api";
import { formatEur } from "../../lib/formatEur";
import { logClientError } from "../../lib/clientLog";
import { toUserFriendlyMessage } from "../../lib/errorMessages";
import { InstantPayoutTermsCheckbox } from "../finance/InstantPayoutTermsCheckbox";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { employeeUi } from "./employeeDashboardUi";
import { caretipBtnPrimary } from "@/lib/caretipButtonSystem";
import { cn } from "@/lib/utils";
import { PayoutHeroAction } from "../finance/payout/PayoutBalanceHero";
import { PayoutWorkspacePanel } from "../finance/payout/PayoutWorkspacePanel";
import {
  employeeInstantBlockedReasonKey,
  employeeInstantCtaEnabled,
  employeeInstantFeePercentLabel,
  employeeInstantShowCta,
  employeeInstantShowEligiblePill,
  employeeInstantUiMode,
  employeeInstantVisibleForTipRouting,
} from "./employeeInstantPayoutPresentation";

function newIdempotencyKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `eip_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Instant payout for an employee.
 * - layout "hero": the action zone inside the balance hero (Payments → Connect).
 * - layout "panel": the same content in its own card, used when the balance hero is not shown.
 * The button opens a review step with the amount, fee, destination and the Terms checkbox; the payout is
 * sent only from there.
 */
export function EmployeeInstantPayoutCard(props: {
  businessDistribution?: boolean;
  routingReady?: boolean;
  layout?: "hero" | "panel";
  sharedEligibility?: EmployeeInstantPayoutEligibility | null;
  sharedLoading?: boolean;
  sharedError?: string | null;
  onSharedReload?: () => Promise<void>;
  onSharedEligibilityChange?: (next: EmployeeInstantPayoutEligibility) => void;
}) {
  const { t } = useTranslation();
  const controlled = typeof props.onSharedReload === "function";
  const [localEligibility, setLocalEligibility] = useState<EmployeeInstantPayoutEligibility | null>(null);
  const [localLoading, setLocalLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const inFlightKey = useRef<string | null>(null);

  const eligibility = controlled ? (props.sharedEligibility ?? null) : localEligibility;
  const loading = controlled ? Boolean(props.sharedLoading) : localLoading;
  const error = controlled ? (props.sharedError ?? null) : localError;

  const reload = useCallback(async () => {
    if (props.onSharedReload) {
      await props.onSharedReload();
      return;
    }
    setLocalLoading(true);
    setLocalError(null);
    try {
      const next = await getEmployeeInstantPayoutEligibility();
      setLocalEligibility(next);
    } catch (err) {
      logClientError("EmployeeInstantPayoutCard", err);
      setLocalError(toUserFriendlyMessage(err) || t("employee.payouts.instant.loadError"));
      setLocalEligibility(null);
    } finally {
      setLocalLoading(false);
    }
  }, [props.onSharedReload, t]);

  useEffect(() => {
    if (controlled) return;
    void reload();
  }, [reload, controlled]);

  const onRequest = async () => {
    const termsVersion = eligibility?.terms?.version?.trim();
    if (!eligibility?.eligible || busy || inFlightKey.current || !termsAccepted || !termsVersion) return;
    const key = newIdempotencyKey();
    inFlightKey.current = key;
    setBusy(true);
    setSuccess(false);
    try {
      const result = await createEmployeeInstantPayout(key, termsVersion);
      if (props.onSharedEligibilityChange) {
        props.onSharedEligibilityChange(result.eligibility);
      } else {
        setLocalEligibility(result.eligibility);
      }
      setSuccess(true);
      setConfirmOpen(false);
      toast.success(t("employee.payouts.instant.success"));
    } catch (err) {
      logClientError("EmployeeInstantPayoutCard.create", err);
      toast.error(toUserFriendlyMessage(err) || t("employee.payouts.instant.failed"));
    } finally {
      inFlightKey.current = null;
      setBusy(false);
    }
  };

  if (props.routingReady === false) {
    return null;
  }

  const panel = props.layout === "panel";
  const wrap = (node: ReactElement) =>
    panel ? (
      <PayoutWorkspacePanel paddingClassName="p-5 sm:px-6" aria-labelledby="employee-instant-heading">
        {node}
      </PayoutWorkspacePanel>
    ) : (
      node
    );

  if (loading) {
    if (props.businessDistribution) {
      return null;
    }
    return wrap(
      <div className="flex items-center gap-2 py-2 text-sm text-muted-foreground" role="status">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        {t("employee.payouts.instant.checking")}
      </div>,
    );
  }

  if (error) {
    if (props.businessDistribution) {
      return null;
    }
    return wrap(
      <PayoutHeroAction
        headingId="employee-instant-heading"
        icon={<Zap className="size-4" strokeWidth={2.2} />}
        title={t("employee.payouts.instant.title")}
        note={<span role="alert">{error}</span>}
      >
        <Button type="button" variant="outline" className={cn(employeeUi.btnSecondary, "w-full")} onClick={() => void reload()}>
          {t("employee.payouts.retry")}
        </Button>
      </PayoutHeroAction>,
    );
  }

  const mode = employeeInstantUiMode(eligibility);
  if (!eligibility || !employeeInstantVisibleForTipRouting(props.businessDistribution === true, mode)) {
    return null;
  }

  const net = eligibility.instantAvailableNetCents;
  const gross = eligibility.instantAvailableGrossCents;
  const min = eligibility.minPayoutCents;
  const minLabel = formatEur(min / 100);
  const receiveLabel = formatEur(net / 100);
  const grossLabel = formatEur((gross > 0 ? gross : net) / 100);
  const percent = employeeInstantFeePercentLabel(eligibility);
  const last4 = eligibility.destinationLast4;
  const showCta = employeeInstantShowCta(mode);
  const termsVersion = eligibility.terms?.version?.trim() ?? "";
  const termsPath = eligibility.terms?.path || "/terms";
  const ctaEnabled = employeeInstantCtaEnabled(mode) && !busy && termsAccepted && Boolean(termsVersion);
  const canReview = employeeInstantCtaEnabled(mode) && !busy && Boolean(termsVersion);
  const thresholdId = "employee-instant-threshold";
  const feeCharged =
    (mode === "ready" || mode === "threshold") &&
    eligibility.feeConfigured &&
    eligibility.platformFeeCents > 0;
  const feeLabel = percent
    ? t("employee.payouts.dashboard.feeWithPercent", { percent })
    : t("employee.payouts.dashboard.fee");
  const masked = last4 ? t("employee.payouts.dashboard.methodMaskedLast4", { last4 }) : null;

  const rows: { label: string; value: string; tone?: "default" | "negative" }[] = [];
  if (mode === "ready" || mode === "threshold") {
    if (feeCharged) {
      rows.push({ label: t("employee.payouts.dashboard.gross"), value: grossLabel });
      rows.push({ label: feeLabel, value: `−${formatEur(eligibility.platformFeeCents / 100)}`, tone: "negative" });
    }
    if (masked) rows.push({ label: t("employee.payouts.dashboard.methodCardAria"), value: masked });
  }

  let note: string | null = null;
  let noteTone: "muted" | "positive" = "muted";
  if (success) {
    note = t("employee.payouts.instant.success");
    noteTone = "positive";
  } else if (mode === "threshold") {
    note = t("employee.payouts.instant.belowMinExplain", { amount: minLabel });
  } else if (mode === "blocked") {
    note = t(employeeInstantBlockedReasonKey(eligibility.reason));
  } else if (employeeInstantShowEligiblePill(mode)) {
    note = feeCharged ? t("employee.payouts.instant.eligible") : t("employee.payouts.instant.feeUnknown");
    noteTone = feeCharged ? "positive" : "muted";
  }

  return (
    <>
      {wrap(
        <PayoutHeroAction
          headingId="employee-instant-heading"
          icon={<Zap className="size-4" strokeWidth={2.2} />}
          title={t("employee.payouts.instant.title")}
          amount={mode === "blocked" ? undefined : receiveLabel}
          amountCaption={t("employee.payouts.instant.youReceive")}
          rows={rows}
          note={note ? <span id={mode === "threshold" ? thresholdId : undefined}>{note}</span> : null}
          noteTone={noteTone}
        >
          {showCta ? (
            <Button
              type="button"
              className={cn(caretipBtnPrimary, "h-auto min-h-11 w-full min-w-0 px-4 py-2.5 text-center leading-snug whitespace-normal")}
              onClick={() => setConfirmOpen(true)}
              disabled={!canReview}
              aria-busy={busy}
              aria-describedby={mode === "threshold" ? thresholdId : undefined}
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              {busy
                ? t("employee.payouts.instant.processing")
                : t("employee.payouts.instant.ctaAmount", { amount: receiveLabel })}
            </Button>
          ) : null}
          {mode === "threshold" ? (
            <p className="sr-only">{t("employee.payouts.instant.belowMinAria", { amount: minLabel })}</p>
          ) : null}
        </PayoutHeroAction>,
      )}

      <Dialog open={confirmOpen} onOpenChange={(next) => { if (!next && !busy) setConfirmOpen(false); }}>
        <DialogContent className="sm:max-w-md" aria-describedby="employee-instant-confirm-desc">
          <DialogHeader>
            <DialogTitle>{t("business.billing.payouts.instant.confirmTitle")}</DialogTitle>
            <DialogDescription id="employee-instant-confirm-desc">
              {t("business.billing.payouts.instant.confirmLead")}
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-xl border border-border/70 bg-muted/30 px-4 py-4">
            <p className="text-xs font-medium text-muted-foreground">{t("employee.payouts.instant.youReceive")}</p>
            <p className="mt-1 text-3xl font-semibold tabular-nums tracking-tight text-foreground">{receiveLabel}</p>
          </div>
          <dl className="space-y-2.5 text-sm">
            {feeCharged ? (
              <>
                <div className="flex items-start justify-between gap-3">
                  <dt className="min-w-0 text-muted-foreground">{t("employee.payouts.dashboard.gross")}</dt>
                  <dd className="shrink-0 tabular-nums font-medium text-foreground">{grossLabel}</dd>
                </div>
                <div className="flex items-start justify-between gap-3">
                  <dt className="min-w-0 text-muted-foreground">{feeLabel}</dt>
                  <dd className="shrink-0 tabular-nums font-medium text-foreground">
                    −{formatEur(eligibility.platformFeeCents / 100)}
                  </dd>
                </div>
              </>
            ) : null}
            <div className="flex items-start justify-between gap-3">
              <dt className="min-w-0 text-muted-foreground">{t("employee.payouts.dashboard.methodCardAria")}</dt>
              <dd className="min-w-0 text-right font-medium tabular-nums text-foreground">
                {masked ?? t("employee.payouts.dashboard.methodMasked")}
              </dd>
            </div>
            <div className="flex items-start justify-between gap-3">
              <dt className="min-w-0 text-muted-foreground">{t("business.billing.payouts.instant.arrivalLabel")}</dt>
              <dd className="min-w-0 text-right text-foreground">{t("business.billing.payouts.instant.confirmArrival")}</dd>
            </div>
          </dl>
          <div className="border-t border-border/70 pt-4">
            <InstantPayoutTermsCheckbox
              checked={termsAccepted}
              onCheckedChange={setTermsAccepted}
              disabled={busy}
              termsPath={termsPath}
              id="employee-instant-terms"
            />
          </div>
          <DialogFooter className="gap-2 sm:justify-end">
            <Button type="button" variant="outline" onClick={() => setConfirmOpen(false)} disabled={busy}>
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              className={cn(caretipBtnPrimary, "h-auto min-h-10 whitespace-normal")}
              onClick={() => void onRequest()}
              disabled={!ctaEnabled}
              aria-busy={busy}
              data-instant-cta={ctaEnabled ? "enabled" : "disabled"}
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              {busy
                ? t("employee.payouts.instant.processing")
                : t("business.billing.payouts.instant.confirmCta")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
