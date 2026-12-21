import { useTranslation } from "react-i18next";
import type { EmployeePayoutConnectionState } from "../../../lib/api";
import { cn } from "@/lib/utils";

type IndicatorKey = "connected" | "not_connected" | "action_required";

function indicatorKey(state: EmployeePayoutConnectionState | undefined): IndicatorKey {
  if (state === "connected") return "connected";
  if (state === "not_connected" || state == null) return "not_connected";
  return "action_required";
}

/**
 * Pill per tone. "Not connected" stays neutral: in business-distribution mode staff do not need
 * Stripe, so it must not read as a warning. Only an account that has started and stalled is amber.
 */
const PILL: Record<IndicatorKey, string> = {
  connected:
    "border-emerald-600/20 bg-emerald-50 text-emerald-800 dark:border-emerald-400/25 dark:bg-emerald-950/40 dark:text-emerald-200",
  not_connected: "border-border bg-muted/60 text-muted-foreground",
  action_required:
    "border-amber-500/30 bg-amber-50 text-amber-900 dark:border-amber-400/30 dark:bg-amber-950/40 dark:text-amber-100",
};

const DOT: Record<IndicatorKey, string> = {
  connected: "bg-emerald-500",
  not_connected: "bg-neutral-400 dark:bg-neutral-500",
  action_required: "bg-amber-500",
};

export function StaffPayoutConnectBadge({
  state,
}: {
  state: EmployeePayoutConnectionState | undefined;
}) {
  const { t } = useTranslation();
  const key = indicatorKey(state);
  return (
    <p
      className={cn(
        "staff-payout-badge mt-0.5 inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 text-[0.6875rem] font-medium leading-tight",
        PILL[key],
      )}
    >
      <span className={cn("inline-block size-1.5 shrink-0 rounded-full", DOT[key])} aria-hidden />
      <span className="truncate">{t(`business.staffPage.payoutIndicator.${key}`)}</span>
    </p>
  );
}
