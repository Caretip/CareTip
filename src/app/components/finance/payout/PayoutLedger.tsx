import type { ReactNode } from "react";
import { ArrowDownLeft, Landmark, Zap } from "lucide-react";
import { cn } from "@/lib/utils";

export type PayoutLedgerGroup<T> = { key: string; label: string; items: T[] };

/** Groups rows by calendar month ("Dezember 2026"), keeping the incoming order. */
export function groupPayoutRowsByMonth<T>(
  items: T[],
  getIso: (item: T) => string | null | undefined,
  locale: string,
): PayoutLedgerGroup<T>[] {
  const groups: PayoutLedgerGroup<T>[] = [];
  const byKey = new Map<string, PayoutLedgerGroup<T>>();
  for (const item of items) {
    const iso = getIso(item);
    const date = iso ? new Date(iso) : null;
    const valid = date != null && !Number.isNaN(date.getTime());
    const key = valid ? `${date.getFullYear()}-${date.getMonth()}` : "unknown";
    let group = byKey.get(key);
    if (!group) {
      let label = "—";
      if (valid) {
        try {
          label = date.toLocaleDateString(locale, { month: "long", year: "numeric" });
        } catch {
          label = `${date.getMonth() + 1}/${date.getFullYear()}`;
        }
      }
      group = { key, label, items: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.items.push(item);
  }
  return groups;
}

export type PayoutLedgerKind = "standard" | "instant" | "transfer";

/** Round glyph that tells a standard bank payout, an Instant payout and a tip transfer apart at a glance. */
export function PayoutLedgerIcon({ kind, tone = "default" }: { kind: PayoutLedgerKind; tone?: "default" | "danger" | "muted" }) {
  const Icon = kind === "instant" ? Zap : kind === "transfer" ? ArrowDownLeft : Landmark;
  return (
    <span
      className={cn(
        "caretip-payout-ledger-icon",
        kind === "instant" && "caretip-payout-ledger-icon--instant",
        tone === "danger" && "caretip-payout-ledger-icon--danger",
        tone === "muted" && "caretip-payout-ledger-icon--muted",
      )}
      aria-hidden
    >
      <Icon className="size-4" strokeWidth={2} />
    </span>
  );
}

/**
 * One ledger line: icon, title + meta on the left, amount + status on the right.
 * Used for every mobile list and for the employee tip-transfer list at all widths.
 */
export function PayoutLedgerRow({
  icon,
  title,
  meta,
  amount,
  amountTone = "default",
  status,
  issue,
  onOpen,
  openLabel,
}: {
  icon: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  amount: string;
  amountTone?: "default" | "muted" | "struck";
  status?: ReactNode;
  issue?: string | null;
  onOpen?: () => void;
  openLabel?: string;
}) {
  const body = (
    <>
      {icon}
      <span className="caretip-payout-ledger-row__text">
        <span className="caretip-payout-ledger-row__title">{title}</span>
        {meta ? <span className="caretip-payout-ledger-row__meta">{meta}</span> : null}
        {issue ? <span className="caretip-payout-ledger-row__issue">{issue}</span> : null}
      </span>
      <span className="caretip-payout-ledger-row__end">
        <span
          className={cn(
            "caretip-payout-ledger-row__amount",
            amountTone === "muted" && "caretip-payout-ledger-row__amount--muted",
            amountTone === "struck" && "caretip-payout-ledger-row__amount--struck",
          )}
        >
          {amount}
        </span>
        {status ? <span className="caretip-payout-ledger-row__status">{status}</span> : null}
      </span>
    </>
  );
  if (onOpen) {
    return (
      <button type="button" onClick={onOpen} className="caretip-payout-ledger-row caretip-payout-ledger-row--button">
        {body}
        {openLabel ? <span className="sr-only">, {openLabel}</span> : null}
      </button>
    );
  }
  return <div className="caretip-payout-ledger-row">{body}</div>;
}

/** Month heading inside a ledger list. */
export function PayoutLedgerMonth({ label }: { label: string }) {
  return <p className="caretip-payout-ledger-month">{label}</p>;
}

/** Ledger card header: title, optional count, and a quiet action on the right. */
export function PayoutLedgerHeader({
  id,
  title,
  description,
  action,
}: {
  id: string;
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="caretip-payout-ledger-header">
      <div className="min-w-0">
        <h2 id={id} className="caretip-payout-section-title">
          {title}
        </h2>
        {description ? <p className="caretip-payout-section-lead">{description}</p> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

/** Calm empty state for a ledger. */
export function PayoutLedgerEmpty({ title, body, icon }: { title?: string; body: string; icon?: ReactNode }) {
  return (
    <div className="caretip-payout-ledger-empty">
      <span className="caretip-payout-ledger-empty__icon" aria-hidden>
        {icon ?? <Landmark className="size-5" strokeWidth={1.8} />}
      </span>
      {title ? <p className="caretip-payout-ledger-empty__title">{title}</p> : null}
      <p className="caretip-payout-ledger-empty__body">{body}</p>
    </div>
  );
}
