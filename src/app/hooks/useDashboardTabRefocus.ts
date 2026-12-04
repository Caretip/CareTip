import { useEffect, useRef } from "react";
import { subscribeAppResume } from "../lib/appResume";

const REFOCUS_DEBOUNCE_MS = 450;
const subscribers = new Set<() => void>();
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let listenerInstalled = false;

function flushTabRefocus() {
  debounceTimer = null;
  for (const fn of subscribers) {
    try {
      fn();
    } catch {
      // Subscriber errors must not break other dashboard refetches.
    }
  }
}

function scheduleTabRefocus() {
  if (debounceTimer != null) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(flushTabRefocus, REFOCUS_DEBOUNCE_MS);
}

function installTabRefocusListener() {
  if (listenerInstalled || typeof document === "undefined") return;
  listenerInstalled = true;
  // Back to the tab, back from the bfcache / a freeze / device sleep, or back online.
  subscribeAppResume(() => {
    if (subscribers.size > 0) scheduleTabRefocus();
  });
}

/**
 * Refetch live dashboard data when the user returns to the tab (or the device wakes / reconnects).
 * Multiple subscribers share one debounced visibility listener (no refocus storms).
 */
export function useDashboardTabRefocus(onRefocus: () => void, enabled: boolean) {
  const onRefocusRef = useRef(onRefocus);
  onRefocusRef.current = onRefocus;

  useEffect(() => {
    if (!enabled) return;
    installTabRefocusListener();
    const handler = () => onRefocusRef.current();
    subscribers.add(handler);
    return () => {
      subscribers.delete(handler);
    };
  }, [enabled]);
}
