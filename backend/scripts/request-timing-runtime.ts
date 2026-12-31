/**
 * R0 request timing: Server-Timing header + [perf] log line, Stripe call capture via the real Stripe SDK
 * `response` event (against a fake local Stripe server), privacy redaction, per-request isolation under
 * concurrency, opt-in scope and the off switches. No database, no network beyond 127.0.0.1.
 *
 *   npm run test:request-timing   (from backend/)
 */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import Stripe from "stripe";
import {
  recordStripeResponse,
  redactStripePath,
  requestTiming,
  timeStage,
  timingMark,
} from "../src/lib/requestTiming.js";

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const SECRET_ACCOUNT = "acct_1SecretAcc0unt9";
const SECRET_AMOUNT = 987654;
const BEARER = "Bearer eyJhbGciOiJIUzI1NiJ9.secret-session-token";

/* Fake Stripe: answers balance and account reads, with a Stripe request id and a small delay. */
const fakeStripe = http.createServer((req, res) => {
  const delay = req.url?.includes("/v1/balance") ? 40 : 15;
  setTimeout(() => {
    res.setHeader("content-type", "application/json");
    res.setHeader("request-id", `req_fake${Math.random().toString(36).slice(2, 10)}`);
    if (req.url?.startsWith("/v1/balance")) {
      res.end(JSON.stringify({ object: "balance", available: [{ amount: SECRET_AMOUNT, currency: "eur" }], pending: [] }));
    } else if (req.url?.startsWith("/v1/accounts/")) {
      res.end(JSON.stringify({ id: SECRET_ACCOUNT, object: "account", payouts_enabled: true }));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { message: "not found" } }));
    }
  }, delay);
});

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

async function main() {
  const stripePort = await listen(fakeStripe);
  const stripe = new Stripe("sk_test_timing_runtime", {
    host: "127.0.0.1",
    port: stripePort,
    protocol: "http",
    maxNetworkRetries: 0,
  });
  stripe.on("response", recordStripeResponse);

  const app = express();
  const timed = [requestTiming(), (_req: express.Request, _res: express.Response, next: express.NextFunction) => setTimeout(next, 5), timingMark("auth")];
  app.get("/timed/one", ...timed, async (_req, res) => {
    const b = await timeStage("balance_stage", () => stripe.balance.retrieve({}, { stripeAccount: SECRET_ACCOUNT }));
    res.json({ ok: true, amount: b.available[0]?.amount });
  });
  app.get("/timed/three", ...timed, async (_req, res) => {
    await Promise.all([
      stripe.accounts.retrieve(SECRET_ACCOUNT),
      stripe.balance.retrieve({}, { stripeAccount: SECRET_ACCOUNT }),
      stripe.accounts.retrieve(SECRET_ACCOUNT),
    ]);
    res.json({ ok: true });
  });
  app.get("/timed/throws", ...timed, async (_req, res) => {
    try {
      await timeStage("failing_stage", async () => {
        await new Promise((r) => setTimeout(r, 10));
        throw new Error("boom");
      });
    } catch (err) {
      return res.status(500).json({ message: (err as Error).message });
    }
    res.json({ ok: true });
  });
  app.get("/timed/bad-stage", ...timed, async (_req, res) => {
    await timeStage("Bad Stage;dur=1", async () => undefined);
    res.json({ ok: true });
  });
  app.get("/untimed", async (_req, res) => {
    await timeStage("ignored", () => stripe.accounts.retrieve(SECRET_ACCOUNT));
    res.json({ ok: true });
  });
  const server = http.createServer(app);
  const apiPort = await listen(server);
  const base = `http://127.0.0.1:${apiPort}`;

  // Capture [perf] lines.
  const logs: string[] = [];
  const realInfo = console.info;
  console.info = (...args: unknown[]) => {
    if (args[0] === "[perf]") logs.push(String(args[1]));
    else realInfo(...args);
  };
  const get = (path: string) => fetch(`${base}${path}`, { headers: { authorization: BEARER } });
  const waitLog = async (n: number) => {
    for (let i = 0; i < 50 && logs.length < n; i++) await new Promise((r) => setTimeout(r, 10));
  };

  console.log("request timing (R0)");

  await check("redacts Stripe ids and drops query strings", () => {
    assert.equal(redactStripePath("/v1/accounts/acct_1ABCdef123/external_accounts"), "/v1/accounts/{id}/external_accounts");
    assert.equal(redactStripePath("/v1/transfers?destination=acct_1ABCdef123&limit=100"), "/v1/transfers");
    assert.equal(redactStripePath("/v1/payouts/po_1Xyz7890abc"), "/v1/payouts/{id}");
    assert.equal(redactStripePath("/v2/core/accounts/acct_test_61Abc123xyz"), "/v2/core/accounts/{id}");
    assert.equal(redactStripePath("/v1/balance"), "/v1/balance");
    assert.equal(redactStripePath(undefined), "");
  });

  await check("timed route: Server-Timing header with total, auth, stage and Stripe summary", async () => {
    logs.length = 0;
    const res = await get("/timed/one");
    assert.equal(res.status, 200);
    const header = res.headers.get("server-timing") ?? "";
    assert.match(header, /^total;dur=[\d.]+/);
    assert.match(header, /auth;dur=[\d.]+/);
    assert.match(header, /balance_stage;dur=[\d.]+/);
    assert.match(header, /stripe;dur=[\d.]+;desc="1 calls"/);
    assert.match(header, /stripe_slowest;dur=[\d.]+/);
    assert.ok(Number(/auth;dur=([\d.]+)/.exec(header)?.[1]) >= 4, "auth mark covers the 5 ms middleware");
    assert.ok(Number(/balance_stage;dur=([\d.]+)/.exec(header)?.[1]) >= 35, "stage covers the 40 ms Stripe call");
  });

  await check("[perf] log line: route template, status, stages and redacted Stripe calls with request ids", async () => {
    await waitLog(1);
    assert.equal(logs.length, 1);
    const entry = JSON.parse(logs[0]!);
    assert.equal(entry.route, "GET /timed/one");
    assert.equal(entry.status, 200);
    assert.equal(typeof entry.ms, "number");
    assert.equal(typeof entry.stages.auth, "number");
    assert.equal(entry.stripe.count, 1);
    assert.equal(entry.stripe.calls[0].op, "GET /v1/balance");
    assert.equal(entry.stripe.calls[0].status, 200);
    assert.match(entry.stripe.calls[0].requestId, /^req_fake/);
    assert.ok(entry.stripe.calls[0].ms >= 35);
  });

  await check("privacy: no account id, amount, token or query string in header or log", async () => {
    logs.length = 0;
    const res = await fetch(`${base}/timed/three?token=abc123secret&email=a@b.de`, { headers: { authorization: BEARER } });
    await res.text();
    await waitLog(1);
    const blob = `${res.headers.get("server-timing")}\n${logs.join("\n")}`;
    assert.ok(!blob.includes(SECRET_ACCOUNT), "account id leaked");
    assert.ok(!blob.includes("acct_"), "account prefix leaked");
    assert.ok(!blob.includes(String(SECRET_AMOUNT)), "amount leaked");
    assert.ok(!blob.includes("eyJ"), "token leaked");
    assert.ok(!blob.includes("abc123secret") && !blob.includes("a@b.de"), "query string leaked");
    const entry = JSON.parse(logs[0]!);
    assert.equal(entry.route, "GET /timed/three");
    assert.equal(entry.stripe.count, 3);
    assert.deepEqual(entry.stripe.calls.map((c: { op: string }) => c.op).sort(), ["GET /v1/accounts/{id}", "GET /v1/accounts/{id}", "GET /v1/balance"]);
  });

  await check("concurrent requests keep their own Stripe calls and stages", async () => {
    logs.length = 0;
    const responses = await Promise.all([get("/timed/one"), get("/timed/three"), get("/timed/one"), get("/timed/three"), get("/timed/one")]);
    await Promise.all(responses.map((r) => r.text()));
    await waitLog(5);
    assert.equal(logs.length, 5);
    for (const line of logs) {
      const e = JSON.parse(line);
      if (e.route === "GET /timed/one") {
        assert.equal(e.stripe.count, 1);
        assert.ok("balance_stage" in e.stages);
      } else {
        assert.equal(e.route, "GET /timed/three");
        assert.equal(e.stripe.count, 3);
        assert.ok(!("balance_stage" in e.stages));
      }
    }
    for (const r of responses) {
      const header = r.headers.get("server-timing") ?? "";
      const calls = Number(/stripe;dur=[\d.]+;desc="(\d+) calls"/.exec(header)?.[1]);
      assert.ok(calls === 1 || calls === 3, `unexpected ${header}`);
    }
  });

  await check("failing stage is still timed and the error still propagates", async () => {
    logs.length = 0;
    const res = await get("/timed/throws");
    assert.equal(res.status, 500);
    assert.equal((await res.json()).message, "boom");
    assert.match(res.headers.get("server-timing") ?? "", /failing_stage;dur=[\d.]+/);
    await waitLog(1);
    assert.equal(JSON.parse(logs[0]!).status, 500);
  });

  await check("unsafe stage names are ignored (no header injection)", async () => {
    const res = await get("/timed/bad-stage");
    const header = res.headers.get("server-timing") ?? "";
    assert.ok(!header.includes("Bad") && !header.includes(";dur=1,") , header);
  });

  await check("untimed routes: no header, no log, no Stripe capture", async () => {
    logs.length = 0;
    const res = await get("/untimed");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("server-timing"), null);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(logs.length, 0);
  });

  await check("PERF_SERVER_TIMING=0 and PERF_TIMING_LOG=0 switch each output off", async () => {
    process.env.PERF_SERVER_TIMING = "0";
    logs.length = 0;
    let res = await get("/timed/one");
    await res.text();
    assert.equal(res.headers.get("server-timing"), null);
    await waitLog(1);
    assert.equal(logs.length, 1, "log still on");
    delete process.env.PERF_SERVER_TIMING;

    process.env.PERF_TIMING_LOG = "0";
    logs.length = 0;
    res = await get("/timed/one");
    await res.text();
    assert.match(res.headers.get("server-timing") ?? "", /total;dur=/);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(logs.length, 0, "log should be off");
    delete process.env.PERF_TIMING_LOG;
  });

  await check("outside a request, timeStage just runs the work", async () => {
    assert.equal(await timeStage("x", async () => 42), 42);
    recordStripeResponse({ method: "get", path: "/v1/balance", status: 200, elapsed: 5 }); // no context: no throw
  });

  console.info = realInfo;
  server.close();
  fakeStripe.close();
  console.log(`\n${passed} passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
