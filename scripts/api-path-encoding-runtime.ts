/**
 * Client-side path traversal (CSPT) guard for the API client.
 *
 * React Router decodes route params, so `/platform/support/..%2F..%2Fdisputes%2Fx` gives the page
 * `ticketId = "../../disputes/x"`. An id put into an API path unencoded would then send the signed-in
 * user's request (GET on load, reply POST, status PATCH) to another CareTip endpoint. Every id is
 * therefore encoded as one path segment.
 *
 * 1. Runtime: the real `api.ts` functions fed traversal ids must stay on their own endpoint.
 * 2. Static: every `${…}` in the path part of an `/api/…` template in `api.ts` is `encodeURIComponent(…)`.
 *
 * Run: npm run test:api-path-encoding
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const storage = new Map<string, string>();
const memoryStorage = {
  getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
  setItem: (k: string, v: string) => void storage.set(k, v),
  removeItem: (k: string) => void storage.delete(k),
};
Object.defineProperty(globalThis, "localStorage", { value: memoryStorage, configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: memoryStorage, configurable: true });
Object.defineProperty(globalThis, "window", {
  value: {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    location: {
      hostname: "caretip.de",
      host: "caretip.de",
      origin: "https://caretip.de",
      protocol: "https:",
      href: "https://caretip.de/platform/support/x",
      pathname: "/platform/support/x",
    },
  },
  configurable: true,
});
class MockBroadcastChannel {
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(public name: string) {}
  postMessage(): void {}
  close(): void {}
}
Object.defineProperty(globalThis, "BroadcastChannel", { value: MockBroadcastChannel, configurable: true });

const realConsole = { ...console };
for (const level of ["info", "debug", "warn", "error"] as const) console[level] = () => undefined;

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
// Shape only (never verified client-side): lets the client hold a session without a backend.
const FAKE_ACCESS = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "u1", role: "SUPER_ADMIN", exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
const requests: Array<{ url: string; method: string }> = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (/\/api\/auth\//.test(url)) {
    return new Response(JSON.stringify({ token: FAKE_ACCESS, user: { id: "u1", role: "SUPER_ADMIN", email: "a@x.invalid" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  requests.push({ url, method: (init?.method ?? "GET").toUpperCase() });
  return new Response(JSON.stringify({ ticket: {}, feedback: {} }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

const { markSessionBootstrapSettled } = await import("../src/app/lib/authSessionBootstrap");
const { setMemoryAccessToken } = await import("../src/app/lib/accessTokenStore");
const api = await import("../src/app/lib/api");
// A signed-in admin whose session has finished loading (the page the crafted link opens).
markSessionBootstrapSettled();
setMemoryAccessToken(FAKE_ACCESS);

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed += 1;
  realConsole.log(`  ✓ ${name}`);
}

/** The path the browser would actually request (after `..` normalisation), query excluded. */
function resolvedPath(url: string): string {
  return new URL(url, "https://caretip.de").pathname;
}

const TRAVERSALS = [
  "../../disputes/dp_1/internal?x=",
  "../../../admin/admins",
  "..%2F..%2Fadmins",
  "a/../../b",
  "x?y=1#z",
];
const LEGIT = "cmxcw14nk0001u78wjfdnnljz";

type Call = { name: string; run: (id: string) => Promise<unknown>; method: string; expect: (id: string) => string };
const calls: Call[] = [
  { name: "fetchBusinessSupportTicket", method: "GET", run: (id) => api.fetchBusinessSupportTicket(id), expect: (id) => `/api/business/support/tickets/${id}` },
  { name: "replyBusinessSupportTicket", method: "POST", run: (id) => api.replyBusinessSupportTicket(id, "hello"), expect: (id) => `/api/business/support/tickets/${id}/messages` },
  { name: "fetchPlatformSupportTicket", method: "GET", run: (id) => api.fetchPlatformSupportTicket(id), expect: (id) => `/api/platform/support/tickets/${id}` },
  { name: "replyPlatformSupportTicket", method: "POST", run: (id) => api.replyPlatformSupportTicket(id, "hello"), expect: (id) => `/api/platform/support/tickets/${id}/messages` },
  { name: "updatePlatformSupportTicketStatus", method: "PATCH", run: (id) => api.updatePlatformSupportTicketStatus(id, "closed" as never), expect: (id) => `/api/platform/support/tickets/${id}/status` },
  { name: "fetchPlatformProductReviewById", method: "GET", run: (id) => api.fetchPlatformProductReviewById(id), expect: (id) => `/api/platform/product-reviews/${id}` },
  { name: "patchPlatformProductReviewStatus", method: "PATCH", run: (id) => api.patchPlatformProductReviewStatus(id, "reviewed" as never), expect: (id) => `/api/platform/product-reviews/${id}` },
  { name: "getBusinessById", method: "GET", run: (id) => api.getBusinessById(id), expect: (id) => `/api/business/${id}` },
];

realConsole.log("api-path-encoding.runtime");

async function lastRequestFor(run: () => Promise<unknown>) {
  requests.length = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    run().catch(() => undefined),
    new Promise((resolve) => {
      timer = setTimeout(resolve, 5_000);
    }),
  ]);
  clearTimeout(timer);
  assert.ok(requests.length >= 1, "a request was sent");
  return requests[requests.length - 1];
}

try {
  for (const c of calls) {
    await check(`${c.name}: a normal id reaches its endpoint unchanged`, async () => {
      const r = await lastRequestFor(() => c.run(LEGIT));
      assert.equal(r.method, c.method);
      assert.equal(resolvedPath(r.url), c.expect(LEGIT));
    });
    await check(`${c.name}: traversal ids stay inside one path segment of its own endpoint`, async () => {
      for (const evil of TRAVERSALS) {
        const r = await lastRequestFor(() => c.run(evil));
        assert.equal(r.method, c.method);
        const p = resolvedPath(r.url);
        assert.equal(p, c.expect(encodeURIComponent(evil)), `${c.name}(${JSON.stringify(evil)}) requested ${p}`);
        assert.equal(new URL(r.url, "https://caretip.de").search, "", `query smuggled by ${JSON.stringify(evil)}`);
      }
    });
  }

  await check("static: every ${…} in an /api/ path in api.ts is encodeURIComponent(…)", () => {
    const src = readFileSync(path.join(root, "src/app/lib/api.ts"), "utf8");
    // Allowed unencoded: a trailing query-string variable (`${qs}` = "?a=1" built by URLSearchParams),
    // and postRecoveryReview's `action`, which only ever receives string literals.
    const QUERY_TAIL = /\$\{(qs|q|suffix|query)\}$/;
    const LITERAL_ONLY = new Set(["`/api/platform/account-recovery/${encodeURIComponent(id)}/${action}`"]);
    const offenders: string[] = [];
    for (const m of src.matchAll(/`(\/api\/[^`]*)`/g)) {
      if (LITERAL_ONLY.has(m[0])) continue;
      const pathPart = m[1].split("?")[0].replace(QUERY_TAIL, "");
      for (const expr of pathPart.matchAll(/\$\{([^}]*)\}/g)) {
        if (!/^\s*encodeURIComponent\(/.test(expr[1])) {
          const line = src.slice(0, m.index).split("\n").length;
          offenders.push(`api.ts:${line} \`${m[1]}\``);
        }
      }
    }
    assert.deepEqual(offenders, [], `unencoded path interpolation:\n${offenders.join("\n")}`);
  });

  realConsole.log(`api-path-encoding.runtime: ok (${passed} checks)`);
} catch (err) {
  realConsole.error(`api-path-encoding.runtime: FAILED — ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
process.exit(0);
