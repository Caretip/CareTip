import { useTranslation } from "react-i18next";
import type { PendingRelease } from "../../../lib/api";
import { formatConnectPayoutAmount } from "../../../lib/connectPayoutDisplay";

const MAX_ROWS = 4;

function formatReleaseDate(iso: string, locale: string): string {
  try {
    return new Date(iso).toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short" });
  } catch {
    return iso.slice(0, 10);
  }
}

/**
 * When pending Stripe funds become available (Stripe `available_on`), drawn as a short timeline.
 * Renders nothing while there is no pending balance.
 */
export function PendingReleaseList({
  releases,
  complete,
  pendingCents,
  currency,
  showTitle = true,
  loading = false,
}: {
  releases: PendingRelease[] | null | undefined;
  complete: boolean | undefined;
  pendingCents: number;
  currency: string;
  /** False when the surrounding panel already names the list. */
  showTitle?: boolean;
  /** Release dates are still being read (they load separately from the balances). */
  loading?: boolean;
}) {
  const { t, i18n } = useTranslation();
  if (pendingCents <= 0) return null;

  if (loading && (!releases || releases.length === 0)) {
    return (
      <p className="caretip-payout-fineprint" role="status" aria-live="polite">
        {t("payouts.pendingReleases.loading")}
      </p>
    );
  }

  if (!releases || releases.length === 0) {
    return <p className="caretip-payout-fineprint">{t("payouts.pendingReleases.unavailable")}</p>;
  }

  const shown = releases.slice(0, MAX_ROWS);
  const hidden = releases.length - shown.length;

  return (
    <div className="caretip-payout-releases">
      {showTitle ? <p className="caretip-payout-label">{t("payouts.pendingReleases.title")}</p> : null}
      <ol className="caretip-payout-releases__list">
        {shown.map((r, index) => (
          <li
            key={r.availableOn}
            className={index === 0 ? "caretip-payout-releases__row caretip-payout-releases__row--next" : "caretip-payout-releases__row"}
          >
            <span className="caretip-payout-releases__dot" aria-hidden />
            <time dateTime={r.availableOn}>{formatReleaseDate(r.availableOn, i18n.language)}</time>
            <span className="caretip-payout-releases__amount">
              {formatConnectPayoutAmount(r.amountCents, currency, i18n.language)}
            </span>
          </li>
        ))}
      </ol>
      {hidden > 0 ? (
        <p className="caretip-payout-fineprint">{t("payouts.pendingReleases.more", { count: hidden })}</p>
      ) : null}
      {!complete ? <p className="caretip-payout-fineprint">{t("payouts.pendingReleases.partial")}</p> : null}
      <p className="caretip-payout-fineprint">{t("payouts.pendingReleases.note")}</p>
    </div>
  );
}
