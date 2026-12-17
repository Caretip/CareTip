import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Receipt } from "lucide-react";
import {
  listEmployeePayableActivity,
  type EmployeePayableActivityItem,
} from "../../lib/api";
import { formatEur } from "../../lib/formatEur";
import { formatBerlinDateTime } from "../../lib/physicalQrOrderUi";
import { logClientError } from "../../lib/clientLog";
import { toUserFriendlyMessage } from "../../lib/errorMessages";
import {
  groupPayoutRowsByMonth,
  PayoutLedgerEmpty,
  PayoutLedgerIcon,
  PayoutLedgerMonth,
  PayoutLedgerRow,
} from "../finance/payout/PayoutLedger";
import { FinanceStatusPill } from "../finance/FinanceStatusPill";
import {
  employeePayoutActivityDisplayAt,
  employeePayoutActivityKind,
  employeePayoutActivityKindKey,
  employeePayoutActivityShowsStatusPill,
  employeePayoutActivityStatusKey,
  employeePayoutActivityTone,
} from "./employeePayoutActivityPresentation";
import { Button } from "../ui/button";
import { cn } from "@/lib/utils";

const PAGE_SIZE = 10;

export function EmployeePayoutActivityList() {
  const { t, i18n } = useTranslation();
  const [items, setItems] = useState<EmployeePayableActivityItem[] | null>(null);
  const [total, setTotal] = useState(0);
  const [skip, setSkip] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    (nextSkip: number) => {
      setLoading(true);
      setError(null);
      void listEmployeePayableActivity({ take: PAGE_SIZE, skip: nextSkip })
        .then((res) => {
          setItems(res.items);
          setTotal(res.total);
          setSkip(nextSkip);
        })
        .catch((err) => {
          logClientError("EmployeePayoutActivityList", err);
          setItems([]);
          setError(toUserFriendlyMessage(err) || t("employee.payouts.activityLoadError"));
        })
        .finally(() => {
          setLoading(false);
        });
    },
    [t],
  );

  useEffect(() => {
    load(0);
  }, [load]);

  const hasMore = skip + PAGE_SIZE < total;
  const pageIndex = total === 0 ? 0 : Math.floor(skip / PAGE_SIZE) + 1;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <section className="space-y-3" aria-labelledby="employee-payout-activity-heading">
      <h2 id="employee-payout-activity-heading" className="sr-only">
        {t("employee.payouts.history.caretipTab")}
      </h2>
      {loading && items == null ? (
        <p className="text-sm text-muted-foreground">{t("employee.payouts.activityLoading")}</p>
      ) : error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : (items?.length ?? 0) === 0 ? (
        <PayoutLedgerEmpty
          icon={<Receipt className="size-5" strokeWidth={1.8} />}
          title={t("payouts.ledger.transfersEmptyTitle")}
          body={t("employee.payouts.emptyActivityBody")}
        />
      ) : (
        <>
          <div
            className={cn("caretip-payout-ledger-list", loading && "pointer-events-none opacity-60")}
            aria-busy={loading || undefined}
          >
            {groupPayoutRowsByMonth(items ?? [], employeePayoutActivityDisplayAt, i18n.language).map((group) => (
              <div key={group.key} className="caretip-payout-ledger-group">
                <PayoutLedgerMonth label={group.label} />
                {group.items.map((row) => (
                  <ActivityLedgerRow key={row.id} row={row} locale={i18n.language} />
                ))}
              </div>
            ))}
          </div>
          {total > PAGE_SIZE ? (
            <div className="caretip-payout-ledger-pager">
              <p className="tabular-nums">
                {t("employee.payouts.history.page", { page: pageIndex, pages: pageCount })}
              </p>
              <div className="flex flex-wrap gap-2">
                {skip > 0 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={loading}
                    onClick={() => load(Math.max(0, skip - PAGE_SIZE))}
                  >
                    {t("employee.payouts.history.prev")}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!hasMore || loading}
                  onClick={() => load(skip + PAGE_SIZE)}
                >
                  {t("employee.payouts.history.next")}
                </Button>
              </div>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function activityRowMeta(row: EmployeePayableActivityItem, locale: string): string {
  const place = [row.locationName, row.tableName].filter(Boolean).join(" · ");
  return [formatBerlinDateTime(employeePayoutActivityDisplayAt(row), locale), place || null].filter(Boolean).join(" · ");
}

function ActivityLedgerRow({
  row,
  locale,
}: {
  row: EmployeePayableActivityItem;
  locale: string;
}) {
  const { t } = useTranslation();
  const kind = employeePayoutActivityKind(row);
  const tone = employeePayoutActivityTone(kind);
  return (
    <PayoutLedgerRow
      icon={<PayoutLedgerIcon kind="transfer" tone={tone === "danger" ? "danger" : kind === "refunded" ? "muted" : "default"} />}
      title={t(employeePayoutActivityKindKey(kind))}
      meta={activityRowMeta(row, locale)}
      amount={formatEur(row.activityCents / 100)}
      amountTone={kind === "refunded" ? "struck" : kind === "failed" ? "muted" : "default"}
      status={
        employeePayoutActivityShowsStatusPill(kind) ? (
          <FinanceStatusPill
            className="max-w-full whitespace-normal"
            tone={tone}
            label={t(employeePayoutActivityStatusKey(kind))}
          />
        ) : (
          <span
            className="text-xs text-muted-foreground"
            aria-label={t("employee.payouts.activityStatus.held_venueAria")}
          >
            {t(employeePayoutActivityStatusKey(kind))}
          </span>
        )
      }
    />
  );
}
