import type { EmployeePendingReleases, PendingRelease } from "./api";

/**
 * Release dates to show next to a live pending balance.
 *
 * When the balance response deferred them, they come from the separate pending-releases read. They are
 * only shown as complete when that read computed them for the same pending total the balance shows; if
 * the balance moved in between (a new tip, a payout), the list is shown as partial rather than wrong.
 * Display only: release dates never change the balances themselves.
 */
export function releasesForDisplay(
  balance: {
    pendingReleasesDeferred?: boolean;
    pendingCents: number | null | undefined;
    pendingReleases?: PendingRelease[] | null;
    pendingReleasesComplete?: boolean;
  },
  separate: EmployeePendingReleases | null,
): { releases: PendingRelease[] | null; complete: boolean } {
  if (!balance.pendingReleasesDeferred) {
    return { releases: balance.pendingReleases ?? null, complete: balance.pendingReleasesComplete === true };
  }
  if (!separate?.balancesRetrieved) return { releases: null, complete: false };
  return {
    releases: separate.pendingReleases,
    complete: separate.pendingReleasesComplete && separate.pendingCents === (balance.pendingCents ?? 0),
  };
}
