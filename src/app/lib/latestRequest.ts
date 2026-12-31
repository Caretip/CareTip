/**
 * Latest-request-wins tracking for screens whose inputs change while a load is in flight (for example
 * switching the analytics period). Each `begin()` aborts the previous request and returns a handle
 * whose `isCurrent()` is true only while no newer request has started, so a slow older response can
 * never overwrite newer data or clear the newer request's loading state.
 */
export type LatestRequestHandle = {
  signal: AbortSignal;
  /** True while this is still the newest request and it has not been cancelled. */
  isCurrent: () => boolean;
};

export type LatestRequestTracker = {
  begin: () => LatestRequestHandle;
  /** Abort the in-flight request (unmount, or inputs that disable loading). */
  cancel: () => void;
};

export function createLatestRequestTracker(): LatestRequestTracker {
  let sequence = 0;
  let controller: AbortController | null = null;

  return {
    begin() {
      controller?.abort();
      const own = new AbortController();
      controller = own;
      const id = ++sequence;
      return {
        signal: own.signal,
        isCurrent: () => id === sequence && !own.signal.aborted,
      };
    },
    cancel() {
      sequence += 1;
      controller?.abort();
      controller = null;
    },
  };
}

/** True for the error a fetch throws when its signal was aborted. */
export function isAbortError(err: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" && err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}
