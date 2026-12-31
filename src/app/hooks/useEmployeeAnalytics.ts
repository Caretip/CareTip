import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getEmployeeAnalyticsCore,
  getEmployeeAnalyticsStripe,
  getEmployeePendingReleases,
  getEmployeeTransferStatus,
  type EmployeeAnalyticsBundle,
  type EmployeeAnalyticsCoreBundle,
  type EmployeeAnalyticsPeriod,
  type EmployeeAnalyticsStripeSections,
  type EmployeePendingReleases,
} from "../lib/api";
import { toUserFriendlyMessage } from "../lib/errorMessages";
import { createLatestRequestTracker, isAbortError, type LatestRequestTracker } from "../lib/latestRequest";
import { releasesForDisplay } from "../lib/pendingReleasesView";
import {
  deriveEmployeeTransferStatus,
  shouldPollEmployeeTransferStatus,
} from "../components/employee/employeeTransferStatusPresentation";
import { useDashboardTabRefocus } from "./useDashboardTabRefocus";

const TRANSFER_STATUS_POLL_MS = 45_000;
/** Returning to the tab refreshes only when the last full refresh is at least this old. */
export const ANALYTICS_REFOCUS_MIN_INTERVAL_MS = 30_000;

/** What the page renders: database figures, plus Stripe sections once they have loaded (null until then). */
export type EmployeeAnalyticsView = Omit<EmployeeAnalyticsBundle, "reconciliation" | "stripe"> & {
  reconciliation: EmployeeAnalyticsBundle["reconciliation"] | null;
  stripe: EmployeeAnalyticsBundle["stripe"] | null;
};

/** Stripe section with separately loaded release dates folded in (see releasesForDisplay). */
function mergeDeferredReleases(
  stripe: EmployeeAnalyticsBundle["stripe"],
  releases: EmployeePendingReleases | null,
): EmployeeAnalyticsBundle["stripe"] {
  if (!stripe.pendingReleasesDeferred) return stripe;
  const view = releasesForDisplay(stripe, releases);
  return { ...stripe, pendingReleases: view.releases, pendingReleasesComplete: view.complete };
}

function useTracker() {
  const ref = useRef<LatestRequestTracker | null>(null);
  if (!ref.current) ref.current = createLatestRequestTracker();
  return ref.current;
}

/**
 * Employee analytics, loaded in independent parts:
 *  - database figures (KPIs, chart, tip records) per period: fast, never wait for Stripe;
 *  - Stripe sections (reconciliation, balances, transfers, bank payouts): once on open and on refresh,
 *    never on a period switch (they do not depend on the period);
 *  - release dates: only when the Stripe sections report them deferred;
 *  - while a transfer is pending: a lightweight transfer-status poll, not the whole page.
 */
export function useEmployeeAnalytics(enabled: boolean, period: EmployeeAnalyticsPeriod) {
  const [core, setCore] = useState<EmployeeAnalyticsCoreBundle | null>(null);
  const [sections, setSections] = useState<EmployeeAnalyticsStripeSections | null>(null);
  const [releases, setReleases] = useState<EmployeePendingReleases | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [stripeLoading, setStripeLoading] = useState(enabled);
  const [releasesLoading, setReleasesLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stripeError, setStripeError] = useState<string | null>(null);
  /** When reconciliation (transfer status) was last read: full Stripe load or poll. */
  const [lastFetchedAt, setLastFetchedAt] = useState<number | null>(null);
  const lastFullRefreshAtRef = useRef(0);

  const coreTracker = useTracker();
  const stripeTracker = useTracker();
  const releasesTracker = useTracker();
  const pollTracker = useTracker();

  const loadCore = useCallback(
    async (opts?: { quiet?: boolean }) => {
      if (!enabled) return;
      const request = coreTracker.begin();
      if (opts?.quiet) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const bundle = await getEmployeeAnalyticsCore(period, { signal: request.signal });
        // A newer request started, or this response is for another period: never show it.
        if (!request.isCurrent() || (bundle?.period && bundle.period !== period)) return;
        setCore(bundle);
      } catch (err) {
        if (!request.isCurrent() || isAbortError(err)) return;
        setError(toUserFriendlyMessage(err, { audience: "employee" }));
      } finally {
        // Only the newest request may end the loading state.
        if (request.isCurrent()) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [enabled, period, coreTracker],
  );

  const loadReleases = useCallback(async () => {
    const request = releasesTracker.begin();
    setReleasesLoading(true);
    try {
      const next = await getEmployeePendingReleases({ signal: request.signal });
      if (!request.isCurrent()) return;
      setReleases(next);
    } catch (err) {
      if (!request.isCurrent() || isAbortError(err)) return;
      setReleases(null); // the list then says release dates are unavailable; balances are unaffected
    } finally {
      if (request.isCurrent()) setReleasesLoading(false);
    }
  }, [releasesTracker]);

  const loadStripe = useCallback(
    async (opts?: { quiet?: boolean }) => {
      if (!enabled) return;
      lastFullRefreshAtRef.current = Date.now();
      // A full read supersedes any transfer-status poll in flight (its result would be older).
      pollTracker.cancel();
      const request = stripeTracker.begin();
      if (!opts?.quiet) setStripeLoading(true);
      setStripeError(null);
      try {
        const next = await getEmployeeAnalyticsStripe({ deferReleases: true, signal: request.signal });
        if (!request.isCurrent()) return;
        setSections(next);
        setLastFetchedAt(Date.now());
        if (next.stripe?.pendingReleasesDeferred) {
          void loadReleases();
        } else {
          releasesTracker.cancel();
          setReleases(null);
          setReleasesLoading(false);
        }
      } catch (err) {
        if (!request.isCurrent() || isAbortError(err)) return;
        setStripeError(toUserFriendlyMessage(err, { audience: "employee" }));
      } finally {
        if (request.isCurrent()) setStripeLoading(false);
      }
    },
    [enabled, loadReleases, pollTracker, releasesTracker, stripeTracker],
  );

  /** Manual refresh: everything, quietly. */
  const reload = useCallback(async () => {
    await Promise.all([loadCore({ quiet: true }), loadStripe({ quiet: true })]);
  }, [loadCore, loadStripe]);

  // Period changes reload only the database figures.
  useEffect(() => {
    void loadCore();
  }, [loadCore]);

  // Stripe sections: once when the page opens (and if loading becomes enabled later).
  useEffect(() => {
    void loadStripe();
  }, [loadStripe]);

  useEffect(
    () => () => {
      coreTracker.cancel();
      stripeTracker.cancel();
      releasesTracker.cancel();
      pollTracker.cancel();
    },
    [coreTracker, stripeTracker, releasesTracker, pollTracker],
  );

  // Tab refocus: refresh, but not again within ANALYTICS_REFOCUS_MIN_INTERVAL_MS of the last full refresh.
  const onRefocus = useCallback(() => {
    if (Date.now() - lastFullRefreshAtRef.current < ANALYTICS_REFOCUS_MIN_INTERVAL_MS) return;
    void reload();
  }, [reload]);
  useDashboardTabRefocus(onRefocus, enabled);

  const transferStatusKind = useMemo(
    () => (sections?.reconciliation ? deriveEmployeeTransferStatus(sections.reconciliation).kind : null),
    [sections?.reconciliation],
  );

  const shouldPoll = Boolean(
    enabled && transferStatusKind && shouldPollEmployeeTransferStatus(transferStatusKind),
  );

  /** Pending transfer: read only the transfer reconciliation and merge it in. */
  const pollTransferStatus = useCallback(async () => {
    const request = pollTracker.begin();
    try {
      const next = await getEmployeeTransferStatus({ signal: request.signal });
      if (!request.isCurrent()) return;
      setSections((prev) => (prev ? { ...prev, reconciliation: next.reconciliation } : prev));
      setLastFetchedAt(Date.now());
    } catch {
      /* keep the last known status; the next tick retries */
    }
  }, [pollTracker]);

  const pollRef = useRef(pollTransferStatus);
  pollRef.current = pollTransferStatus;

  useEffect(() => {
    if (!shouldPoll) return;
    const id = window.setInterval(() => {
      void pollRef.current();
    }, TRANSFER_STATUS_POLL_MS);
    return () => window.clearInterval(id);
  }, [shouldPoll]);

  const data = useMemo<EmployeeAnalyticsView | null>(() => {
    if (!core) return null;
    const { stripeSections: _separate, ...rest } = core;
    return {
      ...rest,
      reconciliation: sections?.reconciliation ?? null,
      stripe: sections?.stripe ? mergeDeferredReleases(sections.stripe, releases) : null,
    };
  }, [core, sections, releases]);

  return {
    data,
    loading,
    stripeLoading,
    releasesLoading,
    refreshing,
    error,
    stripeError,
    lastFetchedAt,
    reload,
    transferStatusKind,
  };
}
