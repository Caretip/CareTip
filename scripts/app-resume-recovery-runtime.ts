/**
 * Returning to CareTip after backgrounding / sleep / app switch — regressions (no backend, no network).
 * Run: npm run test:app-resume-recovery
 *
 * Root cause covered (reproduced in a real browser against an isolated API before the fix):
 *  L  The cross-tab refresh lock (Web Locks) was awaited without a limit. A CareTip tab suspended inside
 *     its refresh critical section (mobile app switch, background-tab freezing) cannot run its own
 *     deadline, so it holds the lock until woken. Every refresh in the other tab then stayed pending
 *     forever, and with it every protected request: dashboard skeletons that never ended, no error.
 *     → the wait is bounded (REFRESH_LOCK_WAIT_MAX_MS, longer than any live holder can hold), then the
 *       lock is taken over; a tab whose lock was taken over still reports its own refresh outcome.
 * Contributing factors covered:
 *  R  Reads sent before a pause rode connections the OS dropped, and waited out the 25s read timeout;
 *     the refetch on return joined the same dead read → reads cut off by a pause restart once on resume.
 *     Writes are never restarted.
 *  S  Resume detection: hidden→visible, bfcache/freeze, back online, and event-loop gaps (laptop sleep
 *     with the tab visible fires no visibility event).
 *  U  Degraded start-up (session unconfirmed) retries at once on resume / "Try again" and explains itself.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => {
  const abs = path.join(root, rel);
  if (!existsSync(abs)) throw new Error(`missing file: ${rel}`);
  return readFileSync(abs, "utf8");
};

type Check = { id: string; ok: boolean; detail: string };
const results: Check[] = [];
const check = (cond: unknown, id: string, detail: string) => results.push({ id, ok: Boolean(cond), detail });
const sleep = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));

// ── Browser shims ────────────────────────────────────────────────────────────────────────────────
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const storage = new Map<string, string>();
const storageApi = {
  getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
  setItem: (k: string, v: string) => void storage.set(k, String(v)),
  removeItem: (k: string) => void storage.delete(k),
  clear: () => storage.clear(),
  key: (i: number) => [...storage.keys()][i] ?? null,
  get length() {
    return storage.size;
  },
};
const sessionMap = new Map<string, string>();
const sessionApi = { ...storageApi, getItem: (k: string) => sessionMap.get(k) ?? null, setItem: (k: string, v: string) => void sessionMap.set(k, v), removeItem: (k: string) => void sessionMap.delete(k) };

let visibility: "visible" | "hidden" = "visible";
const doc = new EventTarget() as EventTarget & Record<string, unknown>;
Object.defineProperty(doc, "visibilityState", { get: () => visibility });
Object.defineProperty(doc, "hidden", { get: () => visibility === "hidden" });
const intervals: Array<() => void> = [];
const win = new EventTarget() as EventTarget & Record<string, unknown>;
Object.assign(win, {
  location: { origin: "http://localhost", pathname: "/dashboard", href: "http://localhost/dashboard", search: "", hash: "" },
  setTimeout: (...a: Parameters<typeof setTimeout>) => globalThis.setTimeout(...a),
  clearTimeout: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id),
  setInterval: (fn: () => void, ms: number) => {
    intervals.push(fn);
    return realSetInterval(() => undefined, 1 << 30) as unknown as number;
  },
  clearInterval: () => undefined,
  localStorage: storageApi,
  sessionStorage: sessionApi,
  dispatchEvent: EventTarget.prototype.dispatchEvent,
});
for (const [k, v] of Object.entries({ window: win, localStorage: storageApi, sessionStorage: sessionApi })) {
  Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
}
Object.defineProperty(globalThis, "navigator", { value: { onLine: true, userAgent: "node" }, configurable: true });
class PageTransition extends Event {
  persisted: boolean;
  constructor(type: string, init: { persisted?: boolean } = {}) {
    super(type);
    this.persisted = Boolean(init.persisted);
  }
}

// Shorten only the lock-wait limit so the suspended-holder tests run in milliseconds.
const { REFRESH_LOCK_WAIT_MAX_MS, REFRESH_COORD_TIMEOUT_MS, REFRESH_ABORT_SETTLE_MAX_MS } = await import(
  "../src/app/lib/authRefreshCoordination"
);
const SHORT_LOCK_WAIT = 60;
(globalThis as { setTimeout: unknown }).setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) =>
  realSetTimeout(fn, ms === REFRESH_LOCK_WAIT_MAX_MS ? SHORT_LOCK_WAIT : ms, ...rest)) as typeof setTimeout;

// ── Spec-faithful fake Web Locks (exclusive mode, signal, steal) ─────────────────────────────────
type Waiter = { grant: () => void; reject: (e: unknown) => void };
function createLockManager() {
  let holder: { reject: (e: unknown) => void } | null = null;
  const queue: Waiter[] = [];
  let concurrent = 0;
  let maxConcurrent = 0;
  const release = (h: object) => {
    if (holder !== h) return;
    holder = null;
    queue.shift()?.grant();
  };
  const request = (_name: string, a: unknown, b?: unknown): Promise<unknown> => {
    const opts = (typeof a === "function" ? {} : a) as { signal?: AbortSignal; steal?: boolean };
    const cb = (typeof a === "function" ? a : b) as (lock: unknown) => Promise<unknown>;
    return new Promise((resolve, reject) => {
      const run = () => {
        const me = { reject };
        holder = me;
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        Promise.resolve()
          .then(() => cb({}))
          .then(
            (v) => {
              concurrent -= 1;
              if (holder === me) release(me);
              resolve(v);
            },
            (e) => {
              concurrent -= 1;
              if (holder === me) release(me);
              reject(e);
            },
          );
      };
      if (opts.steal) {
        if (holder) {
          // Spec: the previous holder's request() rejects with AbortError; its callback keeps running.
          holder.reject(new DOMException("The lock request was aborted (stolen)", "AbortError"));
          holder = null;
        }
        run();
        return;
      }
      if (!holder) {
        run();
        return;
      }
      const waiter: Waiter = { grant: run, reject };
      queue.push(waiter);
      opts.signal?.addEventListener("abort", () => {
        const i = queue.indexOf(waiter);
        if (i >= 0) {
          queue.splice(i, 1);
          reject(new DOMException("The lock request was aborted", "AbortError"));
        }
      });
    });
  };
  return {
    locks: { request, query: async () => ({ held: holder ? [{}] : [], pending: queue.map(() => ({})) }) } as unknown as LockManager,
    /** A tab suspended inside its critical section: holds the lock and never returns. */
    holdForever: () => void request("caretip-auth-refresh-v1", () => new Promise(() => undefined)).catch(() => undefined),
    getMaxConcurrent: () => maxConcurrent,
    resetConcurrency: () => {
      maxConcurrent = 0;
    },
  };
}

const coord = await import("../src/app/lib/authRefreshCoordination");
const { coordinateCrossTabRefresh, authRefreshCoordinationTestHooks: hooks } = coord;

// ── L: bounded lock wait ─────────────────────────────────────────────────────────────────────────
check(
  REFRESH_LOCK_WAIT_MAX_MS > REFRESH_COORD_TIMEOUT_MS + REFRESH_ABORT_SETTLE_MAX_MS,
  "L1",
  `lock wait limit (${REFRESH_LOCK_WAIT_MAX_MS}ms) exceeds the longest a running holder can hold (${REFRESH_COORD_TIMEOUT_MS + REFRESH_ABORT_SETTLE_MAX_MS}ms), so a live tab is never overtaken`,
);
{
  const lm = createLockManager();
  hooks.setWebLocksOverride(lm.locks);
  hooks.reset();
  lm.holdForever();
  let runs = 0;
  const started = Date.now();
  const outcome = await Promise.race([
    coordinateCrossTabRefresh(async () => {
      runs += 1;
      return { ok: true as const, status: 200 };
    }),
    sleep(2_000).then(() => "still-pending" as const),
  ]);
  check(outcome !== "still-pending", "L2", `refresh settles while another tab is suspended holding the lock (was: pending forever) — ${Date.now() - started}ms`);
  check(runs === 1, "L3", `the refresh ran exactly once after taking the lock over (runs=${runs})`);
}
{
  // A live holder that releases normally is waited for, never overtaken.
  const lm = createLockManager();
  hooks.setWebLocksOverride(lm.locks);
  hooks.reset();
  const order: string[] = [];
  const first = coordinateCrossTabRefresh(async () => {
    order.push("A:start");
    await sleep(30); // well under the (shortened) 60ms limit
    order.push("A:end");
    return { ok: true as const, status: 200 };
  });
  const second = coordinateCrossTabRefresh(async () => {
    order.push("B:start");
    return { ok: true as const, status: 200 };
  });
  await Promise.all([first, second]);
  check(order.join(",") === "A:start,A:end,B:start", "L4", `a live holder is waited for: ${order.join(",")}`);
  check(lm.getMaxConcurrent() === 1, "L5", "never two refresh POSTs in this tab's critical sections at once");
}
{
  // The tab that was suspended wakes after its lock was taken over: it reports its own refresh result.
  const lm = createLockManager();
  hooks.setWebLocksOverride(lm.locks);
  hooks.reset();
  let wake!: () => void;
  const woken = new Promise<void>((r) => (wake = r));
  const suspended = coordinateCrossTabRefresh(async () => {
    await woken;
    return { ok: true as const, status: 200, tag: "own-result" };
  });
  await sleep(5);
  const other = coordinateCrossTabRefresh(async () => ({ ok: true as const, status: 200, tag: "other" }));
  const otherResult = await other;
  wake();
  let suspendedOutcome: unknown;
  try {
    suspendedOutcome = await suspended;
  } catch (e) {
    suspendedOutcome = `threw ${(e as Error).name}`;
  }
  check((otherResult as { tag: string }).tag === "other", "L6", "the waiting tab refreshed after the takeover");
  check(
    (suspendedOutcome as { tag?: string })?.tag === "own-result",
    "L7",
    `the overtaken tab gets its refresh result, not the takeover's AbortError (got ${JSON.stringify(suspendedOutcome)})`,
  );
}
{
  // An error inside the critical section still propagates unchanged.
  const lm = createLockManager();
  hooks.setWebLocksOverride(lm.locks);
  let msg = "";
  try {
    await coordinateCrossTabRefresh(async () => {
      throw new Error("runner failed");
    });
  } catch (e) {
    msg = (e as Error).message;
  }
  check(msg === "runner failed", "L8", "runner errors propagate unchanged");
}

// ── L (end to end through the API client): bootstrap refresh with a suspended peer ───────────────
const api = await import("../src/app/lib/api");
const sessionBootstrap = await import("../src/app/lib/authSessionBootstrap");
const tokenStore = await import("../src/app/lib/accessTokenStore");
const resume = await import("../src/app/lib/appResume");
// Lifecycle events only; installed after the app modules loaded (as in the other runtime suites).
Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });

type FetchCall = { path: string; method: string; signal?: AbortSignal | null };
const calls: FetchCall[] = [];
let fetchImpl: (call: FetchCall) => Promise<Response> = async () => new Response("{}", { status: 200 });
(globalThis as { fetch: unknown }).fetch = (input: string, init?: RequestInit) => {
  const url = new URL(String(input), "http://localhost");
  const call = { path: url.pathname, method: (init?.method ?? "GET").toUpperCase(), signal: init?.signal };
  calls.push(call);
  return fetchImpl(call);
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const authBody = {
  token: "header.payload.sig",
  user: { id: "u1", email: "resume@example.test", role: "MANAGER", emailVerified: true, hasCompletedOnboarding: true },
};
/** A request on a dead connection: never answers, rejects only when aborted. */
const hang = (call: FetchCall) =>
  new Promise<Response>((_, reject) => {
    call.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
  });

{
  const lm = createLockManager();
  hooks.setWebLocksOverride(lm.locks);
  hooks.reset();
  lm.holdForever();
  calls.length = 0;
  fetchImpl = async (c) => (c.path === "/api/auth/refresh" ? json(authBody) : json({}));
  const outcome = await Promise.race([api.bootstrapRefreshSession(), sleep(2_000).then(() => "pending" as const)]);
  check(outcome !== "pending" && (outcome as { kind: string }).kind === "authenticated", "L9",
    `start-up refresh completes with a suspended peer holding the lock (${outcome === "pending" ? "pending" : (outcome as { kind: string }).kind})`);
  check(calls.filter((c) => c.path === "/api/auth/refresh").length === 1, "L10", "exactly one refresh POST (no duplicate rotation)");
}

// ── S: resume detection ──────────────────────────────────────────────────────────────────────────
{
  const seen: Array<{ reason: string; pausedSince: number }> = [];
  const unsub = resume.subscribeAppResume((e) => seen.push(e));
  visibility = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  const hiddenAt = Date.now();
  await sleep(5);
  visibility = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  check(seen.length === 1 && seen[0].reason === "visible" && Math.abs(seen[0].pausedSince - hiddenAt) < 50, "S1",
    "hidden → visible reports a resume with the time the pause began");
  doc.dispatchEvent(new Event("visibilitychange"));
  check(seen.length === 1, "S2", "a visibilitychange without a preceding hide is not a resume");
  win.dispatchEvent(new Event("offline"));
  win.dispatchEvent(new Event("online"));
  check(seen.at(-1)?.reason === "online", "S3", "back online is a resume");
  win.dispatchEvent(new PageTransition("pageshow", { persisted: false }));
  const n = seen.length;
  win.dispatchEvent(new PageTransition("pageshow", { persisted: true }));
  check(seen.length === n + 1 && seen.at(-1)?.reason === "pageshow", "S4", "only a bfcache restore (persisted pageshow) is a resume");
  // Event-loop gap: the 10s heartbeat ran 40s late (device slept with the tab visible).
  const realNow = Date.now;
  const base = realNow();
  Date.now = () => base;
  for (const tick of intervals) tick();
  Date.now = () => base + 40_000;
  for (const tick of intervals) tick();
  Date.now = realNow;
  check(seen.at(-1)?.reason === "clock-gap" && seen.at(-1)?.pausedSince === base, "S5", "a long event-loop gap while visible (sleep/wake) is a resume");
  unsub();
}

// ── R: reads cut off by a pause restart once on resume; writes never ─────────────────────────────
sessionBootstrap.markSessionBootstrapSettled();
tokenStore.setMemoryAccessToken("header.payload.sig");
{
  calls.length = 0;
  let n = 0;
  fetchImpl = async (c) => {
    if (c.path !== "/api/me/settings") return json({});
    n += 1;
    return n === 1 ? hang(c) : json({ locale: "en" });
  };
  const pending = api.getMyAccountSettings();
  await sleep(10);
  resume.appResumeTestHooks.emit("visible", Date.now());
  const outcome = await Promise.race([pending, sleep(2_000).then(() => "pending" as const)]);
  check(outcome !== "pending", "R1", "a read sent before the pause completes right after resume (was: waited for the 25s timeout)");
  check(calls.filter((c) => c.path === "/api/me/settings").length === 2, "R2", "restarted exactly once on a fresh request");
}
{
  calls.length = 0;
  fetchImpl = async (c) => (c.path === "/api/me/settings" ? json({ locale: "en" }) : json({}));
  const pausedSince = Date.now();
  await sleep(5);
  await api.getMyAccountSettings();
  resume.appResumeTestHooks.emit("visible", pausedSince);
  check(calls.length === 1, "R3", "a read started after the pause began is left alone");
}
{
  calls.length = 0;
  fetchImpl = (c) => hang(c);
  const pending = api.getMyAccountSettings().catch(() => "settled");
  await sleep(10);
  resume.appResumeTestHooks.emit("visible", Date.now());
  await sleep(10);
  resume.appResumeTestHooks.emit("visible", Date.now());
  await sleep(10);
  check(calls.filter((c) => c.path === "/api/me/settings").length === 2, "R4", "a second resume does not restart the restarted read again (no loops)");
  void pending;
}
{
  calls.length = 0;
  fetchImpl = (c) => (c.method === "PATCH" ? hang(c) : Promise.resolve(json({})));
  const write = api.patchMyAccountSettings({ preferredLocale: "en" } as never).catch(() => undefined);
  await sleep(10);
  resume.appResumeTestHooks.emit("visible", Date.now());
  await sleep(20);
  check(calls.filter((c) => c.method === "PATCH").length === 1, "R5", "a write in flight is never restarted (its outcome is unknown)");
  void write;
}

// ── P: platform admin on the stored snapshot (degraded start-up after a background reload) ──────
{
  const { normalizeStoredUser } = await import("../src/app/lib/authUserNormalize");
  const { canAccessPlatformAdminWorkspace } = await import("../src/app/lib/authSession");
  const persisted = { id: "a1", email: "admin@example.test", role: "platform_admin", emailVerified: true, isPlatformAdmin: true };
  const restored = normalizeStoredUser(JSON.parse(JSON.stringify(persisted)));
  check(restored && canAccessPlatformAdminWorkspace(restored), "P1",
    "a persisted platform admin keeps workspace access on the stored snapshot (was: sent to /unauthorized)");
  const notFlagged = normalizeStoredUser({ ...persisted, isPlatformAdmin: undefined });
  check(notFlagged && !canAccessPlatformAdminWorkspace(notFlagged), "P2", "without the flag there is still no access");
  const forgedBusiness = normalizeStoredUser({ ...persisted, role: "business", isPlatformAdmin: true });
  check(forgedBusiness && !canAccessPlatformAdminWorkspace(forgedBusiness), "P3", "the flag alone never grants the workspace to another role");
}

// ── U: wiring (degraded start-up retries on resume; user-facing state) ──────────────────────────
const init = read("src/app/hooks/useAuthInitializer.ts");
check(/subscribeAppResume\(retryTransientNow\)/.test(init), "U1", "unconfirmed session retries the refresh at once on resume / back online");
check(/if \(transientEpoch == null \|\| transientRetryInFlight\) return;/.test(init), "U2", "never a second retry while one is in flight");
check(/export function requestSessionReconnect\(\)/.test(init), "U3", "Try again can start a retry now");
const banner = read("src/app/components/SessionConnectivityBanner.tsx");
check(/isAuthenticatedAppShellPath\(pathname\)/.test(banner) && /Boolean\(user\)/.test(banner), "U4", "banner only on signed-in app pages");
check(/requestSessionReconnect\(\)/.test(banner) && /role="status"/.test(banner), "U5", "banner explains the state and offers Try again");
check(/<SessionConnectivityBanner \/>/.test(read("src/app/routes.tsx")), "U6", "banner mounted in the root layout");
for (const lang of ["en", "de"]) {
  const c = (JSON.parse(read(`src/i18n/locales/${lang}.json`)) as { common: { connectivity?: Record<string, string> } }).common.connectivity;
  check(Boolean(c?.reconnectingTitle && c.offlineTitle && c.body && c.retry && c.restored), "U7", `${lang}: connectivity copy present`);
}
check(/subscribeAppResume\(/.test(read("src/app/hooks/useDashboardTabRefocus.ts")), "U8", "dashboard refetch also runs on reconnect and wake, not only on tab switch");

globalThis.setTimeout = realSetTimeout;
hooks.resetWebLocksOverride();
const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} [${r.id}] ${r.detail}`);
if (failed.length) {
  console.log(`\napp-resume-recovery-runtime: ${failed.length} failure(s)`);
  process.exit(1);
}
console.log(`\napp-resume-recovery-runtime: ok (${results.length} checks)`);
process.exit(0);
