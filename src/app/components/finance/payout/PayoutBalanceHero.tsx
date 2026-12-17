import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type PayoutHeroStat = {
  label: string;
  value: string;
  hint?: string;
};

/**
 * The top of a payout page: one dominant balance, quieter supporting figures beneath it,
 * and an optional action zone (Instant payout) beside it. One clear reading order:
 * what you have → what is on the way → what you can do now.
 */
export function PayoutBalanceHero({
  eyebrow,
  amount,
  hint,
  stats,
  action,
  footer,
  className,
  "aria-labelledby": ariaLabelledby,
  headingId,
}: {
  eyebrow: string;
  amount: string;
  hint?: string;
  stats?: PayoutHeroStat[];
  action?: ReactNode;
  footer?: ReactNode;
  className?: string;
  "aria-labelledby"?: string;
  headingId?: string;
}) {
  return (
    <section
      className={cn("caretip-payout-hero", action ? "caretip-payout-hero--with-action" : null, className)}
      aria-labelledby={ariaLabelledby ?? headingId}
    >
      <div className="caretip-payout-hero__main">
        <h2 id={headingId} className="caretip-payout-hero__eyebrow">
          {eyebrow}
        </h2>
        <p className="caretip-payout-hero__amount">{amount}</p>
        {hint ? <p className="caretip-payout-hero__hint">{hint}</p> : null}
        {stats && stats.length > 0 ? (
          <dl className="caretip-payout-hero__stats">
            {stats.map((stat) => (
              <div key={stat.label} className="caretip-payout-hero__stat">
                <dt>{stat.label}</dt>
                <dd>{stat.value}</dd>
                {stat.hint ? <p className="caretip-payout-hero__stat-hint">{stat.hint}</p> : null}
              </div>
            ))}
          </dl>
        ) : null}
        {footer ? <div className="caretip-payout-hero__footer">{footer}</div> : null}
      </div>
      {action ? <div className="caretip-payout-hero__action">{action}</div> : null}
    </section>
  );
}

/** Loading shape of the hero, so the page does not jump when balances arrive. */
export function PayoutBalanceHeroSkeleton({ withAction = true }: { withAction?: boolean }) {
  return (
    <section
      className={cn("caretip-payout-hero", withAction ? "caretip-payout-hero--with-action" : null)}
      aria-busy={true}
    >
      <div className="caretip-payout-hero__main" aria-hidden>
        <div className="h-3 w-28 animate-pulse rounded bg-muted" />
        <div className="mt-4 h-11 w-48 animate-pulse rounded-md bg-muted" />
        <div className="mt-3 h-3 w-56 animate-pulse rounded bg-muted" />
        <div className="caretip-payout-hero__stats">
          <div className="caretip-payout-hero__stat">
            <div className="h-3 w-20 animate-pulse rounded bg-muted" />
            <div className="mt-2 h-5 w-24 animate-pulse rounded bg-muted" />
          </div>
          <div className="caretip-payout-hero__stat">
            <div className="h-3 w-20 animate-pulse rounded bg-muted" />
            <div className="mt-2 h-5 w-24 animate-pulse rounded bg-muted" />
          </div>
        </div>
      </div>
      {withAction ? (
        <div className="caretip-payout-hero__action" aria-hidden>
          <div className="h-3 w-24 animate-pulse rounded bg-muted" />
          <div className="mt-3 h-8 w-32 animate-pulse rounded-md bg-muted" />
          <div className="mt-6 h-11 w-full animate-pulse rounded-lg bg-muted" />
        </div>
      ) : null}
    </section>
  );
}

/**
 * The action zone inside the hero: a short title, the amount the person actually receives,
 * a few label/value lines (fee, destination), a status note and the button(s).
 */
export function PayoutHeroAction({
  icon,
  title,
  amount,
  amountCaption,
  rows,
  note,
  noteTone = "muted",
  children,
  headingId,
}: {
  icon?: ReactNode;
  title: string;
  amount?: string;
  amountCaption?: string;
  rows?: { label: string; value: ReactNode; tone?: "default" | "negative" }[];
  note?: ReactNode;
  noteTone?: "muted" | "positive";
  children?: ReactNode;
  headingId?: string;
}) {
  return (
    <div className="caretip-payout-action" aria-labelledby={headingId} role="group">
      <p id={headingId} className="caretip-payout-action__title">
        {icon ? <span className="caretip-payout-action__icon" aria-hidden>{icon}</span> : null}
        {title}
      </p>
      {amount ? (
        <div className="caretip-payout-action__amount-block">
          <p className="caretip-payout-action__amount">{amount}</p>
          {amountCaption ? <p className="caretip-payout-action__caption">{amountCaption}</p> : null}
        </div>
      ) : null}
      {rows && rows.length > 0 ? (
        <dl className="caretip-payout-action__rows">
          {rows.map((row) => (
            <div key={row.label} className="caretip-payout-action__row">
              <dt>{row.label}</dt>
              <dd className={row.tone === "negative" ? "caretip-payout-action__row-negative" : undefined}>{row.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {note ? (
        <p className={cn("caretip-payout-action__note", noteTone === "positive" && "caretip-payout-action__note--positive")}>
          {note}
        </p>
      ) : null}
      {children ? <div className="caretip-payout-action__buttons">{children}</div> : null}
    </div>
  );
}
