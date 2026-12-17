import { Link } from "react-router";
import { useCallback, useEffect, useState } from "react";
import { useStaleExternalStripeStateReset } from "../../../../hooks/useStaleExternalStripeStateReset";
import { useTranslation } from "react-i18next";
import { ExternalLink, Landmark, Loader2, Zap } from "lucide-react";
import {
  createConnectLoginLink,
  createInstantPayout,
  getInstantPayoutEligibility,
  getMyConnectPayout,
  listMyConnectPayouts,
  type ConnectPayout,
  type InstantPayoutEligibility,
} from "../../../../lib/api";
import { businessPayoutMetricsMode } from "./businessPayoutMetricsPresentation";
import {
  formatConnectPayoutAmount,
  formatConnectPayoutDate,
  sanitizePayoutFailureDisplay,
} from "../../../../lib/connectPayoutDisplay";
import { ConnectPayoutStatusBadge } from "../../../connect/ConnectPayoutBadges";
import {
  ConnectPayoutDetailDialog,
  useConnectPayoutDetail,
} from "../../../connect/ConnectPayoutDetailDialog";
import { ListFilterLoadError } from "../../../shared/ListFilterLoadError";
import { classifyFetchError } from "../../../../lib/listFilterUx";
import { isApiAuthSessionError } from "../../../../lib/apiError";
import { logClientError } from "../../../../lib/clientLog";
import { toUserFriendlyMessage } from "../../../../lib/errorMessages";
import { performExternalStripeRedirect } from "../../../../lib/externalStripeRedirect";
import { toast } from "sonner";
import { dashboardWorkspaceUi } from "../../../dashboard/dashboardWorkspaceUi";
import { businessUi } from "../../../business/businessDashboardUi";
import { cn } from "@/lib/utils";
import { caretipBtnPrimaryCompact } from "@/lib/caretipButtonSystem";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../ui/dialog";
import { Button } from "@/components/ui/button";
import { InstantPayoutTermsCheckbox } from "../../../finance/InstantPayoutTermsCheckbox";
import { PendingReleaseList } from "../../../finance/payout/PendingReleaseList";
import { PayoutDestinationCard } from "../../../finance/payout/PayoutDestinationCard";
import { PayoutWorkspacePanel } from "../../../finance/payout/PayoutWorkspacePanel";
import {
  PayoutBalanceHero,
  PayoutBalanceHeroSkeleton,
  PayoutHeroAction,
} from "../../../finance/payout/PayoutBalanceHero";
import {
  groupPayoutRowsByMonth,
  PayoutLedgerEmpty,
  PayoutLedgerHeader,
  PayoutLedgerIcon,
  PayoutLedgerMonth,
  PayoutLedgerRow,
} from "../../../finance/payout/PayoutLedger";
import { payoutWorkspaceLedgerToolbar, payoutWorkspaceRoot } from "../../../finance/payout/payoutWorkspaceClasses";

const PAGE_SIZE = 20;

function payoutRefLabel(id: string): string {
  const trimmed = id.trim();
  if (trimmed.length <= 8) return trimmed;
  return `…${trimmed.slice(-8)}`;
}

function formatMaskedMethod(last4: string | null): string | null {
  if (!last4) return null;
  return `••••\u00a0${last4}`;
}

/** Fee row only when Stripe net_available reported a positive platform Instant application fee. */
function hasChargedInstantFee(eligibility: InstantPayoutEligibility): boolean {
  return eligibility.feeConfigured && eligibility.platformFeeCents > 0;
}

function feeRateLabel(eligibility: InstantPayoutEligibility): string | null {
  if (!hasChargedInstantFee(eligibility)) return null;
  const bps = eligibility.displayedFeeBps;
  if (typeof bps !== "number" || !Number.isFinite(bps) || bps <= 0) return null;
  const pct = bps / 100;
  return Number.isInteger(pct) ? String(pct) : pct.toFixed(1);
}

/** Reasons where the Instant figure means nothing (no account, closed, unsupported). */
const INSTANT_HIDDEN_REASONS = new Set([
  "not_connected",
  "stripe_not_configured",
  "business_closed",
  "payouts_disabled",
  "country_unsupported",
]);

export function ConnectPayoutsPanel({ loading: bootLoading }: { loading?: boolean }) {
  const { t, i18n } = useTranslation();
  const [items, setItems] = useState<ConnectPayout[]>([]);
  const [total, setTotal] = useState(0);
  const [skip, setSkip] = useState(0);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<ReturnType<typeof classifyFetchError>>("api");
  const [dashboardBusy, setDashboardBusy] = useState(false);
  const resetDashboardBusy = useCallback(() => setDashboardBusy(false), []);
  useStaleExternalStripeStateReset({ onReset: resetDashboardBusy });
  const [eligibility, setEligibility] = useState<InstantPayoutEligibility | null>(null);
  const [eligibilityLoading, setEligibilityLoading] = useState(true);
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [methodFilter, setMethodFilter] = useState("all");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [payoutBusy, setPayoutBusy] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const [termsAccepted, setTermsAccepted] = useState(false);
  const detail = useConnectPayoutDetail(getMyConnectPayout);

  const loadHistory = useCallback(
    async (nextSkip: number) => {
      setHistoryLoading(true);
      setError(null);
      try {
        const res = await listMyConnectPayouts({
          take: PAGE_SIZE,
          skip: nextSkip,
          q: q || undefined,
          status: statusFilter === "all" ? undefined : statusFilter,
          method: methodFilter === "all" ? undefined : methodFilter,
        });
        setItems(res.items);
        setTotal(res.total);
        setSkip(nextSkip);
      } catch (err) {
        logClientError("ConnectPayoutsPanel", err);
        setErrorKind(classifyFetchError(err));
        setError(toUserFriendlyMessage(err) || t("business.billing.payouts.loadError"));
        setItems([]);
        setTotal(0);
      } finally {
        setHistoryLoading(false);
      }
    },
    [t, q, statusFilter, methodFilter],
  );

  const loadEligibility = useCallback(async () => {
    setEligibilityLoading(true);
    try {
      const next = await getInstantPayoutEligibility();
      setEligibility(next);
    } catch (err) {
      logClientError("ConnectPayoutsPanel.instant", err);
      setEligibility(null);
    } finally {
      setEligibilityLoading(false);
    }
  }, []);

  const openStripeDashboard = useCallback(async function openStripeDashboard() {
    if (dashboardBusy) return;
    setDashboardBusy(true);
    try {
      const { url } = await createConnectLoginLink();
      const redirect = performExternalStripeRedirect(url, "expressDashboard");
      if (!redirect.ok) {
        toast.error(t("business.billing.connect.openDashboardError"));
        setDashboardBusy(false);
      }
    } catch (err) {
      toast.error(toUserFriendlyMessage(err) || t("business.billing.connect.openDashboardError"));
      setDashboardBusy(false);
    }
  }, [dashboardBusy, t]);

  /** Opens the review step. Terms are accepted there, next to the amount, before anything is sent. */
  function openInstantConfirm() {
    if (!eligibility?.eligible || payoutBusy || !eligibility.terms?.version) return;
    setIdempotencyKey(
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `ip_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`,
    );
    setConfirmOpen(true);
  }

  async function confirmInstantPayout() {
    const termsVersion = eligibility?.terms?.version?.trim();
    if (!idempotencyKey || payoutBusy || !eligibility?.eligible || !termsAccepted || !termsVersion) return;
    setPayoutBusy(true);
    try {
      const result = await createInstantPayout(idempotencyKey, termsVersion);
      setEligibility(result.eligibility);
      setConfirmOpen(false);
      setItems((prev) => {
        if (prev.some((row) => row.id === result.payout.id)) return prev;
        return [result.payout, ...prev];
      });
      setTotal((n) => n + 1);
      toast.success(t("business.billing.payouts.instant.success"));
      await loadHistory(0);
    } catch (err) {
      if (!isApiAuthSessionError(err)) {
        logClientError("ConnectPayoutsPanel.instantCreate", err);
      }
      toast.error(toUserFriendlyMessage(err) || t("business.billing.payouts.instant.createError"));
    } finally {
      setPayoutBusy(false);
    }
  }

  useEffect(() => {
    const handle = window.setTimeout(() => setQ(qInput.trim()), 300);
    return () => window.clearTimeout(handle);
  }, [qInput]);

  useEffect(() => {
    void loadHistory(0);
  }, [loadHistory]);

  useEffect(() => {
    void loadEligibility();
  }, [loadEligibility]);

  const locale = i18n.language;
  const heroLoading = eligibilityLoading || Boolean(bootLoading);
  const showConnectedRails =
    Boolean(bootLoading) ||
    eligibilityLoading ||
    eligibility == null ||
    eligibility.connected === true;
  const filtersActive = q !== "" || statusFilter !== "all" || methodFilter !== "all";
  const showLedger = showConnectedRails || items.length > 0 || filtersActive;

  return (
    <div className={cn(payoutWorkspaceRoot, "space-y-5 sm:space-y-6")}>
      <BusinessPayoutHero
        eligibility={eligibility}
        eligibilityLoading={heroLoading}
        locale={locale}
        dashboardBusy={dashboardBusy}
        payoutBusy={payoutBusy}
        onRetryEligibility={() => void loadEligibility()}
        onOpenDashboard={() => void openStripeDashboard()}
        onRequestPayout={openInstantConfirm}
      />

      {showLedger ? (
        <div className="caretip-payout-layout caretip-payout-layout--stacked min-w-0">
          <PayoutWorkspacePanel
            className="min-w-0"
            paddingClassName="p-5 sm:p-6"
            aria-labelledby="caretip-payout-history-heading"
          >
            <PayoutLedgerHeader
              id="caretip-payout-history-heading"
              title={t("business.billing.payouts.activityTitle")}
              description={t("business.billing.payouts.activityHint")}
              action={
                <button
                  type="button"
                  disabled={dashboardBusy}
                  aria-busy={dashboardBusy}
                  aria-label={t("business.billing.payouts.viewInStripe")}
                  onClick={() => void openStripeDashboard()}
                  className="caretip-payout-link"
                >
                  {dashboardBusy ? t("business.billing.connect.starting") : t("business.billing.payouts.headerDashboardCta")}
                  <ExternalLink className="size-3.5" aria-hidden />
                </button>
              }
            />

            <div className={payoutWorkspaceLedgerToolbar()}>
              <label className="min-w-0">
                <span className="sr-only">{t("business.stripe.payoutsWorkspace.business.search")}</span>
                <input
                  type="search"
                  value={qInput}
                  onChange={(e) => setQInput(e.target.value)}
                  placeholder={t("business.stripe.payoutsWorkspace.business.searchPlaceholder")}
                  className="outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
                />
              </label>
              <label className="min-w-0">
                <span className="sr-only">{t("business.billing.payouts.colStatus")}</span>
                <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
                  <option value="all">{t("business.stripe.payoutsWorkspace.business.filterAllStatus")}</option>
                  <option value="pending">{t("business.billing.payouts.status.pending")}</option>
                  <option value="in_transit">{t("business.billing.payouts.status.in_transit")}</option>
                  <option value="paid">{t("business.billing.payouts.status.paid")}</option>
                  <option value="failed">{t("business.billing.payouts.status.failed")}</option>
                  <option value="canceled">{t("business.billing.payouts.status.canceled")}</option>
                </select>
              </label>
              <label className="min-w-0">
                <span className="sr-only">{t("business.billing.payouts.colMethod")}</span>
                <select value={methodFilter} onChange={(e) => setMethodFilter(e.target.value)}>
                  <option value="all">{t("business.stripe.payoutsWorkspace.business.filterAllMethod")}</option>
                  <option value="standard">{t("business.billing.payouts.methodStandard")}</option>
                  <option value="instant">{t("business.billing.payouts.methodInstant")}</option>
                </select>
              </label>
            </div>

            {error ? (
              <ListFilterLoadError kind={errorKind} message={error} onRetry={() => void loadHistory(skip)} />
            ) : historyLoading && items.length === 0 ? (
              <HistorySkeleton />
            ) : items.length === 0 ? (
              <PayoutLedgerEmpty
                title={t("business.billing.payouts.emptyTitle")}
                body={t("business.billing.payouts.emptyBody")}
              />
            ) : (
              <BusinessPayoutLedger items={items} locale={locale} onOpen={(payout) => detail.openFor(payout.id, payout)} />
            )}

            {!error && total > PAGE_SIZE ? (
              <div className="caretip-payout-ledger-pager">
                <span className="min-w-0 tabular-nums">
                  {t("business.billing.payouts.showing", {
                    from: skip + 1,
                    to: Math.min(skip + items.length, total),
                    total,
                  })}
                </span>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className={cn(dashboardWorkspaceUi.btnGhost, "h-9 min-h-9 px-3 text-sm")}
                    disabled={skip === 0 || historyLoading}
                    onClick={() => void loadHistory(Math.max(0, skip - PAGE_SIZE))}
                  >
                    {t("business.billing.payouts.prev")}
                  </button>
                  <button
                    type="button"
                    className={cn(dashboardWorkspaceUi.btnGhost, "h-9 min-h-9 px-3 text-sm")}
                    disabled={skip + PAGE_SIZE >= total || historyLoading}
                    onClick={() => void loadHistory(skip + PAGE_SIZE)}
                  >
                    {t("business.billing.payouts.next")}
                  </button>
                </div>
              </div>
            ) : null}
          </PayoutWorkspacePanel>

          {showConnectedRails ? (
            <div className="caretip-payout-rail caretip-payout-rail--split">
              <BusinessPendingReleasesSection eligibility={eligibility} loading={heroLoading} locale={locale} />
              <BusinessPayoutDestinationSection
                eligibility={eligibility}
                dashboardBusy={dashboardBusy}
                onOpenDashboard={() => void openStripeDashboard()}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      <ConnectPayoutDetailDialog
        open={detail.open}
        onOpenChange={detail.setOpen}
        title={t("business.billing.payouts.detailTitle")}
        payout={detail.payout}
        loading={detail.loading}
        error={detail.error}
      />
      <InstantPayoutConfirmDialog
        open={confirmOpen}
        eligibility={eligibility}
        locale={locale}
        confirming={payoutBusy}
        termsAccepted={termsAccepted}
        onTermsAcceptedChange={setTermsAccepted}
        onCancel={() => setConfirmOpen(false)}
        onConfirm={() => void confirmInstantPayout()}
      />
    </div>
  );
}

function payoutIssueText(
  payout: ConnectPayout,
  t: (key: string) => string,
): string | null {
  if (payout.status === "failed") {
    return sanitizePayoutFailureDisplay(payout.failureMessage) || t("business.billing.payouts.failedFallback");
  }
  if (payout.status === "canceled") {
    return t("business.billing.payouts.canceledFallback");
  }
  return null;
}

function payoutKindLabel(payout: ConnectPayout, t: (key: string) => string): string {
  if (payout.method === "instant") return t("payouts.ledger.instant");
  if (payout.method === "standard") return t("payouts.ledger.standard");
  return t("payouts.ledger.payout");
}

function payoutIconTone(payout: ConnectPayout): "default" | "danger" | "muted" {
  if (payout.status === "failed" || payout.returnedAt) return "danger";
  if (payout.status === "canceled") return "muted";
  return "default";
}

function payoutListDateIso(payout: ConnectPayout): string {
  return payout.arrivalDate ?? payout.stripeCreatedAt;
}

function formatPayoutListDate(iso: string, locale: string): string {
  try {
    return new Date(iso).toLocaleDateString(locale, { dateStyle: "medium" });
  } catch {
    return iso;
  }
}

/** Month-grouped ledger: rows on phones and tablets, a four-column table from lg. */
function BusinessPayoutLedger({
  items,
  locale,
  onOpen,
}: {
  items: ConnectPayout[];
  locale: string;
  onOpen: (payout: ConnectPayout) => void;
}) {
  const { t } = useTranslation();
  const groups = groupPayoutRowsByMonth(items, payoutListDateIso, locale);

  return (
    <>
      <div className={cn(businessUi.mobileList, "caretip-payout-ledger-list")}>
        {groups.map((group) => (
          <div key={group.key} className="caretip-payout-ledger-group">
            <PayoutLedgerMonth label={group.label} />
            {group.items.map((payout) => {
              const issue = payoutIssueText(payout, t);
              const masked = formatMaskedMethod(payout.destinationLast4 ?? null);
              return (
                <PayoutLedgerRow
                  key={payout.id}
                  icon={<PayoutLedgerIcon kind={payout.method === "instant" ? "instant" : "standard"} tone={payoutIconTone(payout)} />}
                  title={payoutKindLabel(payout, t)}
                  meta={[formatPayoutListDate(payoutListDateIso(payout), locale), masked].filter(Boolean).join(" · ")}
                  amount={formatConnectPayoutAmount(payout.amountCents, payout.currency, locale)}
                  amountTone={payout.status === "failed" || payout.status === "canceled" ? "muted" : "default"}
                  status={<ConnectPayoutStatusBadge className="text-xs" status={payout.status} returnedAt={payout.returnedAt} />}
                  issue={issue}
                  onOpen={() => onOpen(payout)}
                  openLabel={t("business.billing.payouts.openDetail")}
                />
              );
            })}
          </div>
        ))}
      </div>

      <div className={cn(businessUi.tableWrap, "caretip-payout-ledger")}>
        <table className="w-full min-w-[720px] text-left text-sm">
          <caption className="sr-only">{t("business.billing.payouts.tableCaption")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("business.stripe.payoutsWorkspace.business.colPayout")}</th>
              <th scope="col">{t("business.billing.payouts.colArrival")}</th>
              <th scope="col">{t("business.billing.payouts.colStatus")}</th>
              <th scope="col" className="text-right">{t("business.billing.payouts.colAmount")}</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((group) => (
              <BusinessLedgerTableGroup key={group.key} label={group.label} items={group.items} locale={locale} onOpen={onOpen} />
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function BusinessLedgerTableGroup({
  label,
  items,
  locale,
  onOpen,
}: {
  label: string;
  items: ConnectPayout[];
  locale: string;
  onOpen: (payout: ConnectPayout) => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <tr className="caretip-payout-ledger__month-row">
        <td colSpan={4}>{label}</td>
      </tr>
      {items.map((payout) => {
        const issue = payoutIssueText(payout, t);
        return (
          <tr key={payout.id} className="caretip-payout-ledger__data-row" onClick={() => onOpen(payout)}>
            <td>
              <div className="flex min-w-0 items-center gap-3">
                <PayoutLedgerIcon kind={payout.method === "instant" ? "instant" : "standard"} tone={payoutIconTone(payout)} />
                <div className="min-w-0">
                  <button
                    type="button"
                    className="text-left text-sm font-semibold text-foreground underline-offset-2 hover:underline"
                    onClick={(event) => {
                      event.stopPropagation();
                      onOpen(payout);
                    }}
                  >
                    {payoutKindLabel(payout, t)}
                    <span className="sr-only">, {t("business.billing.payouts.openDetail")}</span>
                  </button>
                  <span className="caretip-payout-ledger__ref" title={payout.id}>
                    {payoutRefLabel(payout.id)}
                  </span>
                </div>
              </div>
            </td>
            <td className="whitespace-nowrap tabular-nums text-muted-foreground">
              {formatConnectPayoutDate(payout.arrivalDate, locale)}
            </td>
            <td>
              <ConnectPayoutStatusBadge status={payout.status} returnedAt={payout.returnedAt} />
              {issue ? <p className="mt-1 max-w-[18rem] text-xs font-medium text-red-800 dark:text-red-200">{issue}</p> : null}
            </td>
            <td
              className={cn(
                "caretip-payout-ledger__amount-cell",
                (payout.status === "failed" || payout.status === "canceled") && "text-muted-foreground",
              )}
            >
              {formatConnectPayoutAmount(payout.amountCents, payout.currency, locale)}
            </td>
          </tr>
        );
      })}
    </>
  );
}

function HistorySkeleton() {
  return (
    <div className="space-y-3 pt-2" aria-hidden>
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="flex items-center gap-3">
          <div className="size-9 animate-pulse rounded-full bg-muted" />
          <div className="h-4 flex-1 animate-pulse rounded bg-muted" />
          <div className="h-4 w-16 animate-pulse rounded bg-muted" />
        </div>
      ))}
    </div>
  );
}

/**
 * The balance hero: available balance first, pending and Instant as supporting figures,
 * and the Instant action beside it. Not connected → one onboarding card instead.
 */
function BusinessPayoutHero({
  eligibility,
  eligibilityLoading,
  locale,
  dashboardBusy,
  payoutBusy,
  onRetryEligibility,
  onOpenDashboard,
  onRequestPayout,
}: {
  eligibility: InstantPayoutEligibility | null;
  eligibilityLoading: boolean;
  locale: string;
  dashboardBusy: boolean;
  payoutBusy: boolean;
  onRetryEligibility: () => void;
  onOpenDashboard: () => void;
  onRequestPayout: () => void;
}) {
  const { t } = useTranslation();
  const mode = businessPayoutMetricsMode({
    loading: eligibilityLoading,
    eligibility,
  });

  if (mode === "loading") {
    return <PayoutBalanceHeroSkeleton />;
  }

  if (mode === "setup") {
    return (
      <section className="caretip-payout-panel caretip-payout-onboard" aria-labelledby="business-payout-balance-setup-heading">
        <div className="min-w-0">
          <span className="caretip-payout-onboard__icon" aria-hidden>
            <Landmark className="size-5" strokeWidth={1.9} />
          </span>
          <h2 id="business-payout-balance-setup-heading" className="caretip-payout-onboard__title">
            {t("business.stripe.payoutsWorkspace.business.setupTitle")}
          </h2>
          <p className="caretip-payout-onboard__body">{t("business.stripe.payoutsWorkspace.business.setupBody")}</p>
        </div>
        <div className="caretip-payout-onboard__steps">
          <p className="text-sm leading-snug text-muted-foreground">
            {t("business.stripe.payoutsWorkspace.business.setupAfter")}
          </p>
          <Link
            to="/dashboard/stripe/connect"
            className={cn(caretipBtnPrimaryCompact, "inline-flex h-auto min-h-11 w-full items-center justify-center whitespace-normal")}
          >
            {t("business.billing.payouts.instant.connectCta")}
          </Link>
        </div>
      </section>
    );
  }

  const currency = eligibility?.currency || "eur";
  const money = (cents: number) => formatConnectPayoutAmount(cents, currency, locale);
  const balancesOk = Boolean(eligibility?.connected && eligibility.balancesRetrieved === true);
  // Unreadable balances show a dash, never €0.00, and the explanation goes in the hint line, not the headline.
  const formatStandard = (cents: number | undefined) => (eligibility && balancesOk ? money(cents ?? 0) : "—");
  const last4 = eligibility?.destinationLast4 ?? null;
  const kind = eligibility?.destinationKind ?? null;

  return (
    <PayoutBalanceHero
      headingId="business-payout-balance-heading"
      eyebrow={t("business.stripe.payoutsWorkspace.business.kpiAvailable")}
      amount={formatStandard(eligibility?.availableCents)}
      hint={
        balancesOk
          ? t("business.stripe.payoutsWorkspace.business.kpiAvailableHint")
          : t("business.stripe.payoutsWorkspace.business.balanceUnavailable")
      }
      // The Instant figure lives in the action zone beside this, so it is not repeated as a stat.
      stats={[
        {
          label: t("business.stripe.payoutsWorkspace.business.kpiPending"),
          value: formatStandard(eligibility?.pendingCents),
        },
      ]}
      footer={
        last4 ? (
          <span className="caretip-payout-chip">
            <span className="caretip-payout-chip__icon" aria-hidden>
              <Landmark className="size-3.5" strokeWidth={2} />
            </span>
            {kind === "card"
              ? t("business.stripe.payoutsWorkspace.business.methodCard")
              : t("business.stripe.payoutsWorkspace.business.methodBank")}
            <span className="caretip-payout-chip__digits">•••• {last4}</span>
          </span>
        ) : null
      }
      action={
        <BusinessInstantAction
          eligibility={eligibility}
          locale={locale}
          dashboardBusy={dashboardBusy}
          payoutBusy={payoutBusy}
          onRetryEligibility={onRetryEligibility}
          onOpenDashboard={onOpenDashboard}
          onRequestPayout={onRequestPayout}
        />
      }
    />
  );
}

function BusinessInstantAction({
  eligibility,
  locale,
  dashboardBusy,
  payoutBusy,
  onRetryEligibility,
  onOpenDashboard,
  onRequestPayout,
}: {
  eligibility: InstantPayoutEligibility | null;
  locale: string;
  dashboardBusy: boolean;
  payoutBusy: boolean;
  onRetryEligibility: () => void;
  onOpenDashboard: () => void;
  onRequestPayout: () => void;
}) {
  const { t } = useTranslation();
  const headingId = "caretip-payout-balance-heading";

  if (!eligibility) {
    return (
      <PayoutHeroAction
        headingId={headingId}
        icon={<Zap className="size-4" strokeWidth={2.2} />}
        title={t("business.billing.payouts.instant.sectionTitle")}
        note={t("business.billing.payouts.instant.loadError")}
      >
        <button type="button" onClick={onRetryEligibility} className={cn(dashboardWorkspaceUi.btnGhost, "h-10 min-h-10 w-full px-4 text-sm")}>
          {t("business.billing.payouts.instant.retry")}
        </button>
      </PayoutHeroAction>
    );
  }

  const currency = eligibility.currency || "eur";
  const showFee = hasChargedInstantFee(eligibility);
  const receiveCents = eligibility.instantAvailableNetCents ?? 0;
  const grossCents = eligibility.instantAvailableGrossCents ?? receiveCents;
  const feeCents = eligibility.platformFeeCents ?? 0;
  const rate = feeRateLabel(eligibility);
  const masked = formatMaskedMethod(eligibility.destinationLast4);
  const receiveFormatted = formatConnectPayoutAmount(receiveCents, currency, locale);
  const thresholdBlocked =
    eligibility.reason === "below_minimum" || eligibility.reason === "zero_balance";

  const rows: { label: string; value: string; tone?: "default" | "negative" }[] = [];
  if (eligibility.eligible) {
    if (showFee) {
      rows.push({
        label: t("business.stripe.payoutsWorkspace.business.gross"),
        value: formatConnectPayoutAmount(grossCents, currency, locale),
      });
      rows.push({
        label: t("business.billing.payouts.instant.fee"),
        value: `−${
          rate
            ? t("business.billing.payouts.instant.feeWithRate", {
                amount: formatConnectPayoutAmount(feeCents, currency, locale),
                rate,
              })
            : formatConnectPayoutAmount(feeCents, currency, locale)
        }`,
        tone: "negative",
      });
    }
    if (masked) rows.push({ label: t("business.billing.payouts.instant.methodLabel"), value: masked });
  }

  return (
    <PayoutHeroAction
      headingId={headingId}
      icon={<Zap className="size-4" strokeWidth={2.2} />}
      title={t("business.billing.payouts.instant.sectionTitle")}
      amount={INSTANT_HIDDEN_REASONS.has(eligibility.reason) ? undefined : receiveFormatted}
      amountCaption={t("business.billing.payouts.instant.youReceive")}
      rows={rows}
      note={
        eligibility.eligible
          ? t("business.billing.payouts.instant.confirmArrival")
          : t(`business.billing.payouts.instant.reason.${eligibility.reason}`)
      }
      noteTone={eligibility.eligible ? "positive" : "muted"}
    >
      {eligibility.eligible ? (
        <button
          type="button"
          disabled={payoutBusy || !eligibility.terms?.version}
          aria-busy={payoutBusy}
          onClick={onRequestPayout}
          className={cn(caretipBtnPrimaryCompact, "h-auto min-h-11 w-full whitespace-normal")}
        >
          {payoutBusy ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              {t("business.billing.payouts.instant.ctaSending")}
            </>
          ) : (
            t("business.billing.payouts.instant.ctaAmount", { amount: receiveFormatted })
          )}
        </button>
      ) : thresholdBlocked ? (
        <button
          type="button"
          disabled
          aria-disabled="true"
          className={cn(caretipBtnPrimaryCompact, "h-auto min-h-11 w-full whitespace-normal")}
        >
          {t("business.billing.payouts.instant.ctaAmount", { amount: receiveFormatted })}
        </button>
      ) : null}
      {!eligibility.eligible ? (
        <IneligibleInstantActions
          eligibility={eligibility}
          dashboardBusy={dashboardBusy}
          onOpenDashboard={onOpenDashboard}
        />
      ) : null}
    </PayoutHeroAction>
  );
}

function IneligibleInstantActions({
  eligibility,
  dashboardBusy,
  onOpenDashboard,
}: {
  eligibility: InstantPayoutEligibility;
  dashboardBusy: boolean;
  onOpenDashboard: () => void;
}) {
  const { t } = useTranslation();
  const reason = eligibility.reason;

  if (reason === "not_connected") {
    return (
      <Link to="/dashboard/stripe/connect" className={cn(dashboardWorkspaceUi.btnSecondary, "inline-flex h-auto min-h-10 w-full items-center justify-center whitespace-normal px-4 text-sm")}>
        {t("business.billing.payouts.instant.connectCta")}
      </Link>
    );
  }

  const showDashboard =
    reason === "no_instant_destination" ||
    reason === "payouts_disabled" ||
    reason === "country_unsupported" ||
    (eligibility.canOpenExpressDashboard && reason !== "below_minimum" && reason !== "zero_balance");
  if (!showDashboard) return null;

  const dashboardLabel =
    reason === "no_instant_destination"
      ? t("business.billing.payouts.instant.addDestinationCta")
      : t("business.billing.payouts.instant.openStripe");

  return (
    <button
      type="button"
      disabled={dashboardBusy}
      onClick={onOpenDashboard}
      className={cn(dashboardWorkspaceUi.btnSecondary, "h-auto min-h-10 w-full whitespace-normal px-4 text-sm")}
    >
      {dashboardLabel}
    </button>
  );
}

/** Rail: when pending money becomes available, as a short timeline. */
function BusinessPendingReleasesSection({
  eligibility,
  loading,
  locale,
}: {
  eligibility: InstantPayoutEligibility | null;
  loading: boolean;
  locale: string;
}) {
  const { t } = useTranslation();
  if (loading || !eligibility || !eligibility.connected || eligibility.balancesRetrieved !== true) return null;
  if (eligibility.pendingCents <= 0) return null;
  const currency = eligibility.currency || "eur";
  return (
    <PayoutWorkspacePanel paddingClassName="p-5 sm:px-6" aria-labelledby="business-payout-releases-heading">
      <div className="caretip-payout-rail-card__head">
        <h2 id="business-payout-releases-heading" className="caretip-payout-section-title">
          {t("payouts.pendingReleases.title")}
        </h2>
        <span className="caretip-payout-rail-card__figure">
          {formatConnectPayoutAmount(eligibility.pendingCents, currency, locale)}
        </span>
      </div>
      <PendingReleaseList
        releases={eligibility.pendingReleases}
        complete={eligibility.pendingReleasesComplete}
        pendingCents={eligibility.pendingCents}
        currency={currency}
        showTitle={false}
      />
    </PayoutWorkspacePanel>
  );
}

function InstantPayoutConfirmDialog({
  open,
  eligibility,
  locale,
  confirming,
  termsAccepted,
  onTermsAcceptedChange,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  eligibility: InstantPayoutEligibility | null;
  locale: string;
  confirming: boolean;
  termsAccepted: boolean;
  onTermsAcceptedChange: (next: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  if (!eligibility) return null;
  const currency = eligibility.currency || "eur";
  const showFee = hasChargedInstantFee(eligibility);
  const rate = feeRateLabel(eligibility);
  const sendCents = eligibility.instantAvailableNetCents;
  const masked =
    formatMaskedMethod(eligibility.destinationLast4) ?? t("business.billing.payouts.instant.methodUnknown");

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !confirming) onCancel(); }}>
      <DialogContent className="sm:max-w-md" aria-describedby="instant-payout-confirm-desc">
        <DialogHeader>
          <DialogTitle>{t("business.billing.payouts.instant.confirmTitle")}</DialogTitle>
          <DialogDescription id="instant-payout-confirm-desc">
            {t("business.billing.payouts.instant.confirmLead")}
          </DialogDescription>
        </DialogHeader>
        <div className="rounded-xl border border-border/70 bg-muted/30 px-4 py-4">
          <p className="text-xs font-medium text-muted-foreground">{t("business.billing.payouts.instant.confirmSending")}</p>
          <p className="mt-1 text-3xl font-semibold tabular-nums tracking-tight text-foreground">
            {formatConnectPayoutAmount(sendCents, currency, locale)}
          </p>
        </div>
        <dl className="space-y-2.5 text-sm">
          {showFee ? (
            <div className="flex items-start justify-between gap-3">
              <dt className="min-w-0 text-muted-foreground">{t("business.stripe.payoutsWorkspace.business.gross")}</dt>
              <dd className="shrink-0 tabular-nums font-medium text-foreground">
                {formatConnectPayoutAmount(eligibility.instantAvailableGrossCents, currency, locale)}
              </dd>
            </div>
          ) : null}
          {showFee ? (
            <div className="flex items-start justify-between gap-3">
              <dt className="min-w-0 text-muted-foreground">{t("business.billing.payouts.instant.fee")}</dt>
              <dd className="min-w-0 text-right tabular-nums font-medium text-foreground">
                {rate
                  ? t("business.billing.payouts.instant.feeWithRate", {
                      amount: formatConnectPayoutAmount(eligibility.platformFeeCents, currency, locale),
                      rate,
                    })
                  : formatConnectPayoutAmount(eligibility.platformFeeCents, currency, locale)}
              </dd>
            </div>
          ) : null}
          <div className="flex items-start justify-between gap-3">
            <dt className="min-w-0 text-muted-foreground">{t("business.billing.payouts.instant.methodLabel")}</dt>
            <dd className="min-w-0 text-right font-medium tabular-nums text-foreground">{masked}</dd>
          </div>
          <div className="flex items-start justify-between gap-3">
            <dt className="min-w-0 text-muted-foreground">{t("business.billing.payouts.instant.arrivalLabel")}</dt>
            <dd className="min-w-0 text-right text-foreground">{t("business.billing.payouts.instant.confirmArrival")}</dd>
          </div>
        </dl>
        <div className="border-t border-border/70 pt-4">
          <InstantPayoutTermsCheckbox
            checked={termsAccepted}
            onCheckedChange={onTermsAcceptedChange}
            disabled={confirming}
            termsPath={eligibility.terms?.path || "/terms"}
            id="business-instant-terms-confirm"
          />
        </div>
        <DialogFooter className="gap-2 sm:justify-end">
          <Button type="button" variant="outline" onClick={onCancel} disabled={confirming}>
            {t("common.cancel")}
          </Button>
          <button
            type="button"
            className={caretipBtnPrimaryCompact}
            disabled={confirming || !eligibility.eligible || !termsAccepted}
            onClick={onConfirm}
          >
            {confirming ? t("business.billing.payouts.instant.ctaSending") : t("business.billing.payouts.instant.confirmCta")}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function BusinessPayoutDestinationSection({
  eligibility,
  dashboardBusy,
  onOpenDashboard,
}: {
  eligibility: InstantPayoutEligibility | null;
  dashboardBusy: boolean;
  onOpenDashboard: () => void;
}) {
  const { t } = useTranslation();
  const last4 = eligibility?.destinationLast4 ?? null;
  const kind = eligibility?.destinationKind ?? null;
  const label =
    kind === "card"
      ? t("business.stripe.payoutsWorkspace.business.methodCard")
      : t("business.stripe.payoutsWorkspace.business.methodBank");
  const masked = last4
    ? `•••• ${last4}`
    : t("business.stripe.payoutsWorkspace.business.methodMasked");

  return (
    <PayoutWorkspacePanel paddingClassName="p-5 sm:px-6" aria-labelledby="business-payout-destination-heading">
      <h2 id="business-payout-destination-heading" className="caretip-payout-section-title mb-3">
        {t("business.stripe.payoutsWorkspace.business.methodCardAria")}
      </h2>
      <PayoutDestinationCard
        methodLabel={label}
        kind={kind}
        defaultBadgeLabel={t("business.stripe.payoutsWorkspace.business.methodDefault")}
        maskedDisplay={masked}
        ariaLabel={t("business.stripe.payoutsWorkspace.business.methodCardAria")}
        changeAction={
          eligibility?.canOpenExpressDashboard
            ? (
                <button
                  type="button"
                  disabled={dashboardBusy}
                  onClick={onOpenDashboard}
                  className="caretip-payout-link"
                >
                  {t("business.billing.payouts.instant.changeMethod")}
                </button>
              )
            : undefined
        }
      />
    </PayoutWorkspacePanel>
  );
}
