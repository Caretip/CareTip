import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import {
  createTipDistributionBatch,
  getTipDistributionBatch,
  getTipDistributionEmployees,
  getTipDistributionHistory,
  getTipDistributionSummary,
  getEmployeeTipRoutingOverview,
  type TipDistributionBatchDetail,
  type TipDistributionBatchListRow,
  type TipDistributionEmployeeRow,
  type TipDistributionSummary,
} from "../../lib/api";
import { toUserFriendlyMessage } from "../../lib/errorMessages";
import { logClientError } from "../../lib/clientLog";
import { formatEur } from "../../lib/formatEur";
import { STRIPE_CONNECT_HREF } from "../../components/business/businessDashboardNav";
import { PayoutScheduleConnectNavCard } from "../../components/finance/payout/PayoutScheduleConnectNavCard";
import { TipDistributionReadyEmpty } from "../../components/business/TipDistributionReadyEmpty";
import { TipDistributionDirectToEmployeeStatus } from "../../components/business/TipDistributionDirectToEmployeeStatus";
import { businessUi } from "../../components/business/businessDashboardUi";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { cn } from "@/lib/utils";

function centsToEur(cents: number): string {
  return formatEur(cents / 100);
}

function formatDistributionDate(iso: string | null, locale: string): string {
  if (!iso) return "";
  return new Date(iso).toLocaleDateString(locale, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

const HISTORY_PAGE_SIZE = 20;

function newIdempotencyKey(): string {
  return `tip-dist-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function TipDistributionPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language.startsWith("de") ? "de-DE" : "en-GB";

  const [summary, setSummary] = useState<TipDistributionSummary | null>(null);
  const [employees, setEmployees] = useState<TipDistributionEmployeeRow[]>([]);
  const [history, setHistory] = useState<TipDistributionBatchListRow[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false);
  /** Read-only: shares CareTip holds until employees connect Stripe (null = unavailable). */
  const [heldPlatformCents, setHeldPlatformCents] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedEmployee, setSelectedEmployee] = useState<TipDistributionEmployeeRow | null>(null);
  const [amountInput, setAmountInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [detailBatch, setDetailBatch] = useState<TipDistributionBatchDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    setLoading(true);
    try {
      const [nextSummary, nextEmployees, nextHistory, overview] = await Promise.all([
        getTipDistributionSummary(),
        getTipDistributionEmployees(),
        getTipDistributionHistory({ take: HISTORY_PAGE_SIZE }),
        // Supplementary read-only figure; the workspace must not fail if it is unavailable.
        getEmployeeTipRoutingOverview().catch(() => null),
      ]);
      setSummary(nextSummary);
      setEmployees(nextEmployees.items);
      setHistory(nextHistory.items);
      setHistoryTotal(nextHistory.total);
      setHeldPlatformCents(overview ? overview.heldPlatformCents : null);
    } catch (err) {
      logClientError("TipDistributionPage.load", err);
      setError(toUserFriendlyMessage(err) || t("business.tipDistribution.loadError"));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadMoreHistory = async () => {
    setHistoryLoadingMore(true);
    try {
      const next = await getTipDistributionHistory({ take: HISTORY_PAGE_SIZE, skip: history.length });
      setHistory((prev) => {
        const seen = new Set(prev.map((row) => row.id));
        return [...prev, ...next.items.filter((row) => !seen.has(row.id))];
      });
      setHistoryTotal(next.total);
    } catch (err) {
      logClientError("TipDistributionPage.historyMore", err);
      setError(toUserFriendlyMessage(err) || t("business.tipDistribution.loadError"));
    } finally {
      setHistoryLoadingMore(false);
    }
  };

  /**
   * The routing setting only decides where NEW tips go. Viewing outstanding shares and history is
   * always available; "Record distribution" is offered only on rows where the business still holds
   * an employee share (the backend enforces the same: held_business payables only).
   */
  const isDirectToEmployee = summary?.routingMode === "direct_to_employee";
  const awaitingEmployees = useMemo(
    () => employees.filter((row) => row.remainingCents > 0 && row.employeeId),
    [employees],
  );

  const openDistribution = (row: TipDistributionEmployeeRow) => {
    setSelectedEmployee(row);
    setAmountInput((row.remainingCents / 100).toFixed(2));
    setSubmitError(null);
  };

  const closeDistribution = () => {
    if (submitting) return;
    setSelectedEmployee(null);
    setAmountInput("");
    setSubmitError(null);
  };

  const parsedAmountCents = useMemo(() => {
    const normalized = amountInput.replace(",", ".").trim();
    const value = Number(normalized);
    if (!Number.isFinite(value) || value <= 0) return null;
    return Math.round(value * 100);
  }, [amountInput]);

  const remainingAfter = useMemo(() => {
    if (!selectedEmployee || parsedAmountCents == null) return null;
    return Math.max(0, selectedEmployee.remainingCents - parsedAmountCents);
  }, [parsedAmountCents, selectedEmployee]);

  const confirmDisabled =
    submitting ||
    !selectedEmployee?.employeeId ||
    parsedAmountCents == null ||
    parsedAmountCents <= 0 ||
    (selectedEmployee != null && parsedAmountCents > selectedEmployee.remainingCents);

  const submitDistribution = async () => {
    if (!selectedEmployee?.employeeId || parsedAmountCents == null) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await createTipDistributionBatch({
        idempotencyKey: newIdempotencyKey(),
        items: [{ employeeId: selectedEmployee.employeeId, amountCents: parsedAmountCents }],
      });
      closeDistribution();
      await load();
    } catch (err) {
      logClientError("TipDistributionPage.submit", err);
      setSubmitError(toUserFriendlyMessage(err) || t("business.tipDistribution.submitError"));
    } finally {
      setSubmitting(false);
    }
  };

  const openBatchDetail = async (batchId: string) => {
    setDetailLoading(true);
    try {
      const detail = await getTipDistributionBatch(batchId);
      setDetailBatch(detail);
    } catch (err) {
      logClientError("TipDistributionPage.batchDetail", err);
      setError(toUserFriendlyMessage(err) || t("business.tipDistribution.loadError"));
    } finally {
      setDetailLoading(false);
    }
  };

  return (
    <div className={businessUi.modulePageShell}>
      <div className={businessUi.modulePageContained}>
        <PayoutScheduleConnectNavCard
          to={STRIPE_CONNECT_HREF}
          titleKey="business.tipDistribution.payoutScheduleNav.title"
          bodyKey="business.tipDistribution.payoutScheduleNav.body"
          linkKey="business.tipDistribution.payoutScheduleNav.link"
          className="mb-4"
        />

        {error ? (
          <div className="mb-4 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
            {error}
          </div>
        ) : null}

        {loading ? (
          <p className="text-sm text-muted-foreground">{t("business.tipDistribution.loading")}</p>
        ) : (
          <div className="tip-distribution-workspace">
            {isDirectToEmployee ? (
              <TipDistributionDirectToEmployeeStatus outstandingCents={summary?.totalToDistributeCents ?? 0} />
            ) : null}
            <section className="tip-distribution-kpi-strip" aria-label={t("business.tipDistribution.title")}>
              <div className="tip-distribution-kpi tip-distribution-kpi--primary">
                <p className="tip-distribution-kpi__label">{t("business.tipDistribution.summary.toDistribute")}</p>
                <p className="tip-distribution-kpi__value">{centsToEur(summary?.totalToDistributeCents ?? 0)}</p>
                {(summary?.totalToDistributeCents ?? 0) === 0 ? (
                  <p className="tip-distribution-kpi__hint">{t("business.tipDistribution.summary.allDistributed")}</p>
                ) : null}
              </div>
              <div className="tip-distribution-kpi">
                <p className="tip-distribution-kpi__label">{t("business.tipDistribution.summary.employeesAwaiting")}</p>
                <p className="tip-distribution-kpi__value">{summary?.employeesAwaitingCount ?? 0}</p>
              </div>
              <div className="tip-distribution-kpi">
                <p className="tip-distribution-kpi__label">{t("business.tipDistribution.summary.lastDistribution")}</p>
                <p className="tip-distribution-kpi__value text-base sm:text-lg">
                  {summary?.lastDistributionAt
                    ? formatDistributionDate(summary.lastDistributionAt, locale)
                    : t("business.tipDistribution.summary.noneRecorded")}
                </p>
              </div>
              {(summary?.heldUnverifiedCents ?? 0) > 0 ? (
                <div className="tip-distribution-kpi" data-tip-distribution-kpi="held-unverified" role="status">
                  <p className="tip-distribution-kpi__label">{t("business.tipDistribution.summary.unverifiedHold")}</p>
                  <p className="tip-distribution-kpi__value">{centsToEur(summary?.heldUnverifiedCents ?? 0)}</p>
                  <p className="tip-distribution-kpi__hint">
                    {t("business.tipDistribution.summary.unverifiedHoldHint", { count: summary?.unverifiedTipCount ?? 0 })}
                  </p>
                </div>
              ) : null}
              {heldPlatformCents != null && heldPlatformCents > 0 ? (
                <div className="tip-distribution-kpi" data-tip-distribution-kpi="held-platform">
                  <p className="tip-distribution-kpi__label">{t("business.tipDistribution.summary.heldByCareTip")}</p>
                  <p className="tip-distribution-kpi__value">{centsToEur(heldPlatformCents)}</p>
                  <p className="tip-distribution-kpi__hint">{t("business.tipDistribution.summary.heldByCareTipHint")}</p>
                </div>
              ) : null}
            </section>

            {summary?.sinceLastDistribution ? (
              <section className="tip-distribution-since-last" aria-labelledby="tip-dist-since-last">
                <h2 id="tip-dist-since-last" className="tip-distribution-since-last__title">
                  {t("business.tipDistribution.sinceLast.title")}
                </h2>
                <div className="tip-distribution-since-last__grid">
                  <div>
                    <p className="tip-distribution-since-last__cell-label">{t("business.tipDistribution.sinceLast.tipsLabel")}</p>
                    <p className="tip-distribution-since-last__cell-value">
                      {t("business.tipDistribution.sinceLast.newTips", {
                        count: summary.sinceLastDistribution.tipCount,
                      })}
                    </p>
                  </div>
                  <div>
                    <p className="tip-distribution-since-last__cell-label">{t("business.tipDistribution.sinceLast.grossLabel")}</p>
                    <p className="tip-distribution-since-last__cell-value">
                      {centsToEur(summary.sinceLastDistribution.grossCents)}
                    </p>
                  </div>
                  <div>
                    <p className="tip-distribution-since-last__cell-label">{t("business.tipDistribution.sinceLast.feesLabel")}</p>
                    <p className="tip-distribution-since-last__cell-value">
                      {centsToEur(summary.sinceLastDistribution.platformFeeCents)}
                    </p>
                  </div>
                  <div>
                    <p className="tip-distribution-since-last__cell-label">{t("business.tipDistribution.sinceLast.netLabel")}</p>
                    <p className="tip-distribution-since-last__cell-value">
                      {centsToEur(summary.sinceLastDistribution.netCents)}
                    </p>
                  </div>
                </div>
                <p className="sr-only">
                  {t("business.tipDistribution.sinceLast.body", {
                    count: summary.sinceLastDistribution.tipCount,
                    gross: centsToEur(summary.sinceLastDistribution.grossCents),
                    fees: centsToEur(summary.sinceLastDistribution.platformFeeCents),
                    net: centsToEur(summary.sinceLastDistribution.netCents),
                  })}
                </p>
              </section>
            ) : null}

            {/*
              Table vs. list follows the section's own width (container query), not the screen: beside
              the dashboard sidebar a 1024px iPad has 768px of content, too narrow for these tables.
            */}
            <section className="@container">
              <h2 className="tip-distribution-section-title">{t("business.tipDistribution.ready.title")}</h2>

              {awaitingEmployees.length === 0 ? (
                <TipDistributionReadyEmpty />
              ) : (
                <>
              <div className="tip-distribution-table-wrap hidden @3xl:block">
                <table className="tip-distribution-table">
                  <thead>
                    <tr>
                      <th>{t("business.tipDistribution.table.employee")}</th>
                      <th className="tip-distribution-table__num">{t("business.tipDistribution.table.gross")}</th>
                      <th className="tip-distribution-table__num">{t("business.tipDistribution.table.fees")}</th>
                      <th className="tip-distribution-table__num">{t("business.tipDistribution.table.netOwed")}</th>
                      <th className="tip-distribution-table__num">{t("business.tipDistribution.table.distributed")}</th>
                      <th className="tip-distribution-table__num">{t("business.tipDistribution.table.remaining")}</th>
                      <th className="tip-distribution-table__actions">{t("business.tipDistribution.table.actions")}</th>
                    </tr>
                  </thead>
                  <tbody>
                      {awaitingEmployees.map((row) => (
                        <tr key={row.employeeId ?? "unknown"}>
                          <td className="tip-distribution-table__employee">
                            {row.employeeName ?? t("business.tipDistribution.unassignedEmployee")}
                          </td>
                          <td className="tip-distribution-table__num">{centsToEur(row.grossCents)}</td>
                          <td className="tip-distribution-table__num">{centsToEur(row.platformFeeCents)}</td>
                          <td className="tip-distribution-table__num">{centsToEur(row.netEntitlementCents)}</td>
                          <td className="tip-distribution-table__num">{centsToEur(row.distributedCents)}</td>
                          <td className="tip-distribution-table__num tip-distribution-table__remaining">
                            {centsToEur(row.remainingCents)}
                          </td>
                          <td className="tip-distribution-table__actions">
                            <div className="flex flex-wrap items-center justify-end gap-2">
                              <Button variant="ghost" size="sm" className="h-8 px-2 text-xs" asChild>
                                <Link to={`/dashboard/tips/transactions?employeeId=${encodeURIComponent(row.employeeId ?? "")}`}>
                                  {t("business.tipDistribution.actions.viewTips")}
                                </Link>
                              </Button>
                              <Button size="sm" className="h-8" onClick={() => openDistribution(row)}>
                                {t("business.tipDistribution.actions.record")}
                              </Button>
                            </div>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>

              <div className={cn(businessUi.mobileList, "@3xl:hidden")}>
                  {awaitingEmployees.map((row) => (
                    <div key={row.employeeId ?? "unknown"} className={businessUi.mobileCard}>
                      <p className="font-medium">
                        {row.employeeName ?? t("business.tipDistribution.unassignedEmployee")}
                      </p>
                      <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
                        <div className="min-w-0">
                          <dt className="text-xs text-muted-foreground">{t("business.tipDistribution.table.gross")}</dt>
                          <dd className="mt-0.5 font-medium tabular-nums">{centsToEur(row.grossCents)}</dd>
                        </div>
                        <div className="min-w-0">
                          <dt className="text-xs text-muted-foreground">{t("business.tipDistribution.table.fees")}</dt>
                          <dd className="mt-0.5 font-medium tabular-nums">{centsToEur(row.platformFeeCents)}</dd>
                        </div>
                        <div className="min-w-0">
                          <dt className="text-xs text-muted-foreground">{t("business.tipDistribution.table.netOwed")}</dt>
                          <dd className="mt-0.5 font-medium tabular-nums">{centsToEur(row.netEntitlementCents)}</dd>
                        </div>
                        <div className="min-w-0">
                          <dt className="text-xs text-muted-foreground">{t("business.tipDistribution.table.distributed")}</dt>
                          <dd className="mt-0.5 font-medium tabular-nums">{centsToEur(row.distributedCents)}</dd>
                        </div>
                        <div className="col-span-2 min-w-0 border-t border-border/50 pt-2">
                          <dt className="text-xs font-medium text-muted-foreground">
                            {t("business.tipDistribution.table.remaining")}
                          </dt>
                          <dd className="mt-0.5 text-base font-semibold tabular-nums">{centsToEur(row.remainingCents)}</dd>
                        </div>
                      </dl>
                      <div className="mt-3 flex flex-col gap-2">
                        <Button size="sm" className="min-h-11 w-full" onClick={() => openDistribution(row)}>
                          {t("business.tipDistribution.actions.record")}
                        </Button>
                        <Button variant="ghost" size="sm" className="min-h-11 w-full" asChild>
                          <Link to={`/dashboard/tips/transactions?employeeId=${encodeURIComponent(row.employeeId ?? "")}`}>
                            {t("business.tipDistribution.actions.viewTips")}
                          </Link>
                        </Button>
                      </div>
                    </div>
                  ))}
              </div>
                </>
              )}
            </section>

            <section className="@container">
              <h2 className="tip-distribution-section-title">{t("business.tipDistribution.history.title")}</h2>
              <div className="@3xl:hidden">
                {history.length === 0 ? (
                  <p className="py-4 text-sm text-muted-foreground">{t("business.tipDistribution.history.empty")}</p>
                ) : (
                  history.map((row) => (
                    <button
                      key={row.id}
                      type="button"
                      className="tip-distribution-ledger-row"
                      onClick={() => void openBatchDetail(row.id)}
                    >
                      <div className="min-w-0">
                        <p className="font-medium">{formatDistributionDate(row.completedAt, locale)}</p>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {t("business.tipDistribution.history.employeeCount", { count: row.employeeCount })}
                          {row.actorName ? ` · ${row.actorName}` : ""}
                          {row.paymentReference ? ` · ${row.paymentReference}` : ""}
                        </p>
                      </div>
                      <span className="shrink-0 font-semibold tabular-nums">{centsToEur(row.totalAmountCents)}</span>
                    </button>
                  ))
                )}
              </div>
              <div className="tip-distribution-table-wrap hidden @3xl:block">
                <table className="tip-distribution-table">
                  <thead>
                    <tr>
                      <th>{t("business.tipDistribution.history.date")}</th>
                      <th className="tip-distribution-table__num">{t("business.tipDistribution.history.total")}</th>
                      <th>{t("business.tipDistribution.history.employees")}</th>
                      <th>{t("business.tipDistribution.history.recordedBy")}</th>
                      <th>{t("business.tipDistribution.history.reference")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {history.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-6 text-muted-foreground">
                          {t("business.tipDistribution.history.empty")}
                        </td>
                      </tr>
                    ) : (
                      history.map((row) => (
                        <tr
                          key={row.id}
                          className="cursor-pointer"
                          onClick={() => void openBatchDetail(row.id)}
                        >
                          <td>{formatDistributionDate(row.completedAt, locale)}</td>
                          <td className="tip-distribution-table__num">{centsToEur(row.totalAmountCents)}</td>
                          <td>{t("business.tipDistribution.history.employeeCount", { count: row.employeeCount })}</td>
                          <td>{row.actorName ?? "—"}</td>
                          <td>{row.paymentReference ?? "—"}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              {history.length < historyTotal ? (
                <div className="pt-3">
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 w-full sm:w-auto"
                    disabled={historyLoadingMore}
                    onClick={() => void loadMoreHistory()}
                  >
                    {historyLoadingMore
                      ? t("business.tipDistribution.history.loadingMore")
                      : t("business.tipDistribution.history.loadMore", {
                          shown: history.length,
                          total: historyTotal,
                        })}
                  </Button>
                </div>
              ) : null}
            </section>
          </div>
        )}
      </div>

      <Dialog open={selectedEmployee != null} onOpenChange={(open) => !open && closeDistribution()}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("business.tipDistribution.modal.title", { name: selectedEmployee?.employeeName ?? "" })}</DialogTitle>
            <DialogDescription>{t("business.tipDistribution.modal.description")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div>
              <p className="text-sm text-muted-foreground">{t("business.tipDistribution.modal.remainingOwed")}</p>
              <p className="text-lg font-semibold tabular-nums">{centsToEur(selectedEmployee?.remainingCents ?? 0)}</p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="distribution-amount">{t("business.tipDistribution.modal.amountLabel")}</Label>
              <Input
                id="distribution-amount"
                inputMode="decimal"
                value={amountInput}
                onChange={(event) => setAmountInput(event.target.value)}
                disabled={submitting}
              />
            </div>
            {remainingAfter != null ? (
              <div>
                <p className="text-sm text-muted-foreground">{t("business.tipDistribution.modal.remainingAfter")}</p>
                <p className="text-lg font-semibold tabular-nums">{centsToEur(remainingAfter)}</p>
              </div>
            ) : null}
            {submitError ? <p className="text-sm text-destructive">{submitError}</p> : null}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={closeDistribution} disabled={submitting}>
              {t("common.cancel")}
            </Button>
            <Button onClick={() => void submitDistribution()} disabled={confirmDisabled}>
              {submitting ? t("business.tipDistribution.saving") : t("business.tipDistribution.modal.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={detailBatch != null} onOpenChange={(open) => !open && setDetailBatch(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("business.tipDistribution.detail.title")}</DialogTitle>
            <DialogDescription>
              {detailBatch ? formatDistributionDate(detailBatch.completedAt, locale) : ""}
            </DialogDescription>
          </DialogHeader>
          {detailLoading ? (
            <p className="text-sm text-muted-foreground">{t("business.tipDistribution.loading")}</p>
          ) : detailBatch ? (
            <div className="space-y-3">
              <p className="text-sm">
                {t("business.tipDistribution.detail.total", { amount: centsToEur(detailBatch.totalAmountCents) })}
              </p>
              {detailBatch.items.map((item) => (
                <div key={item.id} className="rounded-lg border border-border/70 p-3">
                  <p className="font-medium">{item.employeeName ?? t("business.tipDistribution.unassignedEmployee")}</p>
                  <p className="text-sm tabular-nums text-muted-foreground">
                    {centsToEur(item.amountCents)}
                    {item.allocations.length > 0
                      ? ` · ${t("business.tipDistribution.detail.coversTips", { count: item.allocations.length })}`
                      : ""}
                  </p>
                </div>
              ))}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
