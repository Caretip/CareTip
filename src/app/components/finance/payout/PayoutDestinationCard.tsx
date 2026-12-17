import type { ReactNode } from "react";
import { CreditCard, Landmark } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Where payouts land, drawn as a small bank-card tile: method, masked number, default badge.
 * The change action sits under the tile, never on it.
 */
export function PayoutDestinationCard({
  sectionTitle,
  methodLabel,
  defaultBadgeLabel,
  maskedDisplay,
  ariaLabel,
  changeAction,
  kind = "bank_account",
  className,
}: {
  sectionTitle?: string;
  methodLabel: string;
  defaultBadgeLabel: string;
  maskedDisplay: string;
  ariaLabel: string;
  changeAction?: ReactNode;
  kind?: "card" | "bank_account" | null;
  className?: string;
}) {
  const Icon = kind === "card" ? CreditCard : Landmark;
  return (
    <div className={cn("min-w-0", className)}>
      {sectionTitle ? <p className="caretip-payout-label mb-2">{sectionTitle}</p> : null}
      <div className="caretip-payout-destination" aria-label={ariaLabel} role="group">
        <div className="caretip-payout-destination__top">
          <span className="caretip-payout-destination__icon" aria-hidden>
            <Icon className="size-4" strokeWidth={1.9} />
          </span>
          <span className="caretip-payout-destination__badge">{defaultBadgeLabel}</span>
        </div>
        <p className="caretip-payout-destination__method">{methodLabel}</p>
        <p className="caretip-payout-destination__masked">{maskedDisplay}</p>
      </div>
      {changeAction ? <div className="mt-3 min-w-0">{changeAction}</div> : null}
    </div>
  );
}
