import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { ArrowRight, ChevronRight } from "lucide-react";
import {
  listEmployeeStripeBankPayouts,
  type EmployeeStripeBankPayoutItem,
} from "../../lib/api";
import { formatEur } from "../../lib/formatEur";
import { formatBerlinDateTime } from "../../lib/physicalQrOrderUi";
import { logClientError } from "../../lib/clientLog";
import { toUserFriendlyMessage } from "../../lib/errorMessages";
import { FinanceStatusPill } from "../finance/FinanceStatusPill";
import type { FinanceStatusTone } from "../finance/FinanceStatusDot";
import { EMPLOYEE_PAYMENTS_HISTORY_HREF } from "./employeeDashboardNav";
import { cn } from "@/lib/utils";
import { PayoutWorkspacePanel } from "../finance/payout/PayoutWorkspacePanel";
import {
  groupPayoutRowsByMonth,
  PayoutLedgerEmpty,
  PayoutLedgerHeader,
  PayoutLedgerIcon,
  PayoutLedgerMonth,
  PayoutLedgerRow,
} from "../finance/payout/PayoutLedger";
import { EmployeeBankPayoutDetailDialog } from "./EmployeeBankPayoutDetailDialog";

function bankStatusTone(status: string): FinanceStatusTone {
  const s = status.toLowerCase();
  if (s === "paid") return "success";
  if (s === "failed" || s === "canceled") return "danger";
  if (s === "pending" || s === "in_transit") return "warning";
  return "neutral";
}

function bankStatusPillClass(status: string): string | undefined {
  if (status.toLowerCase() === "in_transit") {
    return "bg-sky-500/12 text-sky-900 dark:text-sky-200";
  }
  return undefined;
}

function bankStatusLabel(status: string, t: (key: string, opts?: { defaultValue: string }) => string): string {
  const key = `employee.payouts.bankHistory.status.${status}`;
  return t(key, { defaultValue: status });
}

function payoutRef(row: EmployeeStripeBankPayoutItem): string {
  const id = row.stripePayoutId?.trim() ?? "";
  if (id.startsWith("po_") && id.length > 7) return `po_…${id.slice(-4)}`;
  return "—";
}

function bankDisplayDateIso(row: EmployeeStripeBankPayoutItem): string {
  const arrival = row.arrivalDate?.trim();
  if (arrival) return arrival;
  return row.createdAt;
}

function formatPayoutDate(iso: string, locale: string): string {
  try {
    return new Date(iso).toLocaleDateString(locale, { dateStyle: "medium" });
  } catch {
    return formatBerlinDateTime(iso, locale);
  }
}

function kindLabel(row: EmployeeStripeBankPayoutItem, t: (key: string) => string): string {
  if (row.method === "instant") return t("payouts.ledger.instant");
  if (row.method === "standard") return t("payouts.ledger.standard");
  return t("payouts.ledger.payout");
}

function iconTone(row: EmployeeStripeBankPayoutItem): "default" | "danger" | "muted" {
  const s = row.status.toLowerCase();
  if (s === "failed") return "danger";
  if (s === "canceled") return "muted";
  return "default";
}

/**
 * Stripe → bank payouts for the employee, as a month-grouped ledger.
 * variant "panel": its own card on Payments → Connect (first rows + link to the full history).
 * variant "page": the full list inside the Payout history tab.
 */
export function EmployeeStripeBankPayoutList({
  variant = "page",
  take = 50,
}: {
  variant?: "page" | "panel";
  take?: number;
}) {
  const { t, i18n } = useTranslation();
  const [items, setItems] = useState<EmployeeStripeBankPayoutItem[] | null>(null);
  const [readable, setReadable] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [bankPayoutSchedule, setBankPayoutSchedule] = useState<string | null>(null);
  const [detailPayout, setDetailPayout] = useState<EmployeeStripeBankPayoutItem | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const panel = variant === "panel";
  const locale = i18n.language;

  useEffect(() => {
    let cancelled = false;
    void listEmployeeStripeBankPayouts({ take })
      .then((res) => {
        if (!cancelled) {
          setItems(res.items);
          setReadable(res.stripeReadable);
          setBankPayoutSchedule(res.bankPayoutSchedule ?? null);
          setError(null);
        }
      })
      .catch((err) => {
        logClientError("EmployeeStripeBankPayoutList", err);
        if (!cancelled) {
          setItems([]);
          setError(toUserFriendlyMessage(err) || t("employee.payouts.bankHistory.loadError"));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [t, take]);

  const openDetail = (row: EmployeeStripeBankPayoutItem) => {
    setDetailPayout(row);
    setDetailOpen(true);
  };

  const groups = items ? groupPayoutRowsByMonth(items, bankDisplayDateIso, locale) : [];
  const status = (row: EmployeeStripeBankPayoutItem) => (
    <FinanceStatusPill
      tone={bankStatusTone(row.status)}
      label={bankStatusLabel(row.status, t)}
      className={cn("max-w-full whitespace-normal", bankStatusPillClass(row.status))}
    />
  );

  const body = error ? (
    <p className="text-sm text-destructive" role="alert">
      {error}
    </p>
  ) : items == null ? (
    <div className="space-y-3 pt-2" aria-busy="true">
      <span className="sr-only">{t("employee.payouts.bankHistory.loading")}</span>
      {[0, 1, 2].map((i) => (
        <div key={i} className="flex items-center gap-3" aria-hidden>
          <div className="size-9 animate-pulse rounded-full bg-muted" />
          <div className="h-4 flex-1 animate-pulse rounded bg-muted" />
          <div className="h-4 w-16 animate-pulse rounded bg-muted" />
        </div>
      ))}
    </div>
  ) : !readable ? (
    <PayoutLedgerEmpty body={t("employee.payouts.bankHistory.useDashboard")} />
  ) : items.length === 0 ? (
    <PayoutLedgerEmpty title={t("payouts.ledger.emptyTitle")} body={t("employee.payouts.bankHistory.empty")} />
  ) : (
    <>
      <div className="caretip-payout-ledger-list lg:hidden">
        {groups.map((group) => (
          <div key={group.key} className="caretip-payout-ledger-group">
            <PayoutLedgerMonth label={group.label} />
            {group.items.map((row, index) => (
              <PayoutLedgerRow
                key={`${row.createdAt}-${row.amountCents}-${index}`}
                icon={<PayoutLedgerIcon kind={row.method === "instant" ? "instant" : "standard"} tone={iconTone(row)} />}
                title={kindLabel(row, t)}
                meta={[
                  formatPayoutDate(bankDisplayDateIso(row), locale),
                  row.destinationLast4 ? `••••\u00a0${row.destinationLast4}` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
                amount={formatEur(row.amountCents / 100)}
                amountTone={iconTone(row) === "default" ? "default" : "muted"}
                status={status(row)}
                onOpen={() => openDetail(row)}
                openLabel={t("employee.payouts.bankHistory.openDetail")}
              />
            ))}
          </div>
        ))}
      </div>
      <div className="caretip-payout-ledger hidden overflow-x-auto lg:block">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">{t("employee.payouts.history.bankTab")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("employee.payouts.dashboard.colPayoutId")}</th>
              <th scope="col">{t("employee.payouts.colDate")}</th>
              <th scope="col">{t("employee.payouts.colStatus")}</th>
              <th scope="col" className="text-right">{t("employee.payouts.colAmount")}</th>
              <th scope="col" className="w-10">
                <span className="sr-only">{t("employee.payouts.dashboard.openRow")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {groups.map((group) => (
              <BankLedgerGroup key={group.key} label={group.label}>
                {group.items.map((row, index) => (
                  <tr
                    key={`${row.createdAt}-${row.amountCents}-${index}`}
                    className="caretip-payout-ledger__data-row"
                    onClick={() => openDetail(row)}
                  >
                    <td>
                      <div className="flex min-w-0 items-center gap-3">
                        <PayoutLedgerIcon kind={row.method === "instant" ? "instant" : "standard"} tone={iconTone(row)} />
                        <div className="min-w-0">
                          <span className="block text-sm font-semibold text-foreground">{kindLabel(row, t)}</span>
                          <span className="caretip-payout-ledger__ref" title={row.stripePayoutId ?? undefined}>
                            {payoutRef(row)}
                            {row.destinationLast4 ? ` · •••• ${row.destinationLast4}` : ""}
                          </span>
                        </div>
                      </div>
                    </td>
                    <td className="whitespace-nowrap tabular-nums text-muted-foreground">
                      {formatPayoutDate(bankDisplayDateIso(row), locale)}
                    </td>
                    <td>{status(row)}</td>
                    <td className={cn("caretip-payout-ledger__amount-cell", iconTone(row) !== "default" && "text-muted-foreground")}>
                      {formatEur(row.amountCents / 100)}
                    </td>
                    <td className="text-right">
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          openDetail(row);
                        }}
                        className="inline-flex min-h-9 min-w-9 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                        aria-label={t("employee.payouts.bankHistory.openDetail")}
                      >
                        <ChevronRight className="size-4" aria-hidden />
                      </button>
                    </td>
                  </tr>
                ))}
              </BankLedgerGroup>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );

  const detailDialog = (
    <EmployeeBankPayoutDetailDialog
      open={detailOpen}
      onOpenChange={setDetailOpen}
      payout={detailPayout}
      bankPayoutSchedule={bankPayoutSchedule}
    />
  );

  if (!panel) {
    return (
      <section className="space-y-3" aria-labelledby="employee-bank-payouts-heading">
        <h2 id="employee-bank-payouts-heading" className="sr-only">
          {t("employee.payouts.history.bankTab")}
        </h2>
        {body}
        {detailDialog}
      </section>
    );
  }

  return (
    <PayoutWorkspacePanel paddingClassName="p-5 sm:p-6" aria-labelledby="employee-bank-payouts-heading">
      <PayoutLedgerHeader
        id="employee-bank-payouts-heading"
        title={t("employee.payouts.history.bankTab")}
        description={t("employee.payouts.history.bankHint")}
        action={
          <Link to={EMPLOYEE_PAYMENTS_HISTORY_HREF} className="caretip-payout-link">
            {t("employee.payouts.dashboard.viewHistory")}
            <ArrowRight className="size-3.5" aria-hidden />
          </Link>
        }
      />
      {body}
      {detailDialog}
    </PayoutWorkspacePanel>
  );
}

function BankLedgerGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <tr className="caretip-payout-ledger__month-row">
        <td colSpan={5}>{label}</td>
      </tr>
      {children}
    </>
  );
}
