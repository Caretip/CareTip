/**
 * Latest-request tracker (R3): older loads are aborted and can never win, whatever order the
 * responses arrive in.   npm run test:latest-request
 */
import assert from "node:assert/strict";
import { createLatestRequestTracker, isAbortError } from "./latestRequest";

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

/** Simulates the hook: each load resolves after `ms`, and only the current request may apply. */
function makeScreen() {
  const tracker = createLatestRequestTracker();
  const state = { shown: null as string | null, loading: false, aborted: [] as string[] };
  const load = (period: string, ms: number) => {
    const req = tracker.begin();
    state.loading = true;
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (req.isCurrent()) {
          state.shown = period;
          state.loading = false;
        }
        resolve();
      }, ms);
      req.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        state.aborted.push(period);
        resolve();
      });
    });
  };
  return { tracker, state, load };
}

console.log("latest request tracker (R3)");

await check("slow older response never overwrites the newer period", async () => {
  const s = makeScreen();
  const year = s.load("year", 80); // slow
  const week = s.load("week", 10); // fast, newer
  await Promise.all([year, week]);
  assert.equal(s.state.shown, "week");
  assert.equal(s.state.loading, false);
  assert.deepEqual(s.state.aborted, ["year"]);
});

await check("older response arriving first is also ignored", async () => {
  const s = makeScreen();
  const a = s.load("month", 5);
  const b = s.load("year", 40);
  await Promise.all([a, b]);
  assert.equal(s.state.shown, "year");
});

await check("rapid switching: only the last of many wins and loading ends once", async () => {
  const s = makeScreen();
  const periods = ["week", "month", "year", "all", "month"];
  await Promise.all(periods.map((p, i) => s.load(p, 60 - i * 10)));
  assert.equal(s.state.shown, "month");
  assert.equal(s.state.aborted.length, 4);
});

await check("an older request cannot end the newer request's loading state", async () => {
  const tracker = createLatestRequestTracker();
  const older = tracker.begin();
  const newer = tracker.begin();
  assert.equal(older.isCurrent(), false);
  assert.equal(older.signal.aborted, true);
  assert.equal(newer.isCurrent(), true);
});

await check("cancel() (unmount) invalidates and aborts the in-flight request", () => {
  const tracker = createLatestRequestTracker();
  const req = tracker.begin();
  tracker.cancel();
  assert.equal(req.isCurrent(), false);
  assert.equal(req.signal.aborted, true);
  const next = tracker.begin();
  assert.equal(next.isCurrent(), true);
});

await check("isAbortError recognises fetch aborts and nothing else", () => {
  assert.equal(isAbortError(new DOMException("Aborted", "AbortError")), true);
  const e = new Error("x");
  e.name = "AbortError";
  assert.equal(isAbortError(e), true);
  assert.equal(isAbortError(new Error("Network failed")), false);
  assert.equal(isAbortError("AbortError"), false);
});

console.log(`\n${passed} passed`);
