/**
 * Request timing (performance telemetry, R0 of the 2026-12-31 performance audit).
 *
 * Opt-in per route: `requestTiming()` starts a per-request context; `timingMark()` records the time
 * since the previous mark (e.g. "auth" after the auth middleware); `timeStage()` times a block of
 * service work; Stripe calls are recorded automatically from the Stripe client's `response` event.
 *
 * Output, when the response finishes:
 *  - a `Server-Timing` header (stage names and durations only), and
 *  - one `[perf]` JSON log line.
 *
 * Privacy: only route templates, stage names, durations, counts, HTTP statuses and Stripe request ids
 * are recorded. Never bodies, query strings, headers, user ids, amounts or account ids; Stripe object
 * ids inside paths (acct_…, po_…, tr_…) are replaced with `{id}`.
 *
 * Switches: PERF_TIMING_LOG=0 disables the log line; PERF_SERVER_TIMING=0 disables the header.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import type { NextFunction, Request, RequestHandler, Response } from "express";

type StageTotal = { ms: number; count: number };

export type StripeCallTiming = {
  /** "GET /v1/accounts/{id}/external_accounts" — ids redacted, no query string. */
  op: string;
  ms: number;
  status: number;
  /** Stripe's request id (req_…): lets a slow call be looked up in the Stripe dashboard. */
  requestId?: string;
};

type TimingContext = {
  startedAt: number;
  lastMarkAt: number;
  stages: Map<string, StageTotal>;
  stripe: StripeCallTiming[];
};

const storage = new AsyncLocalStorage<TimingContext>();

/** Stage names become header tokens: keep them short and safe. */
const STAGE_NAME = /^[a-z][a-z0-9_]{0,39}$/;
/** Cap per request so a pathological loop cannot grow the log line without bound. */
const MAX_STRIPE_CALLS_LOGGED = 40;

function round(ms: number): number {
  return Math.round(ms * 10) / 10;
}

function addStage(ctx: TimingContext, name: string, ms: number): void {
  if (!STAGE_NAME.test(name)) return;
  const prev = ctx.stages.get(name);
  if (prev) {
    prev.ms += ms;
    prev.count += 1;
  } else {
    ctx.stages.set(name, { ms, count: 1 });
  }
}

/** A Stripe object id: lowercase prefix, underscore, id characters, and at least one digit
 *  (acct_1…, po_1…, acct_test_61…). Stripe path words (external_accounts, balance_transactions) have none. */
function isStripeObjectId(segment: string): boolean {
  return /^[a-z]{1,12}_[A-Za-z0-9_]{4,}$/.test(segment) && /\d/.test(segment);
}

/**
 * Replace every Stripe object id with `{id}` and drop the query string, so account, payout, transfer
 * and customer ids never reach the logs. Any other segment containing a digit is also replaced, so an
 * id in an unexpected shape errs towards redaction.
 */
export function redactStripePath(path: string | undefined | null): string {
  const raw = typeof path === "string" ? path : "";
  const noQuery = raw.split("?")[0] ?? "";
  return noQuery
    .split("/")
    .map((segment) => (isStripeObjectId(segment) || (/\d/.test(segment) && !/^v\d$/.test(segment)) ? "{id}" : segment))
    .join("/")
    .slice(0, 120);
}

/** Express route template for the log (no ids, no query string). */
function routeLabel(req: Request): string {
  const template = typeof req.route?.path === "string" ? req.route.path : "";
  const path = `${req.baseUrl ?? ""}${template || "(unmatched)"}`;
  return `${req.method} ${path}`.slice(0, 120);
}

function serverTimingHeader(ctx: TimingContext, totalMs: number): string {
  const parts: string[] = [`total;dur=${round(totalMs)}`];
  for (const [name, s] of ctx.stages) parts.push(`${name};dur=${round(s.ms)}`);
  if (ctx.stripe.length > 0) {
    const sum = ctx.stripe.reduce((a, c) => a + c.ms, 0);
    const max = ctx.stripe.reduce((a, c) => Math.max(a, c.ms), 0);
    parts.push(`stripe;dur=${round(sum)};desc="${ctx.stripe.length} calls"`);
    parts.push(`stripe_slowest;dur=${round(max)}`);
  }
  return parts.join(", ");
}

function flagOn(name: string): boolean {
  return process.env[name]?.trim() !== "0";
}

/**
 * Start timing this request. Put it first in the route's middleware chain.
 * Requests outside timed routes are untouched (no context, no header, no log).
 */
export function requestTiming(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const now = performance.now();
    const ctx: TimingContext = { startedAt: now, lastMarkAt: now, stages: new Map(), stripe: [] };

    if (flagOn("PERF_SERVER_TIMING")) {
      // Headers must be set before they are sent: hook writeHead once.
      const originalWriteHead = res.writeHead.bind(res) as (...args: unknown[]) => Response;
      (res as unknown as { writeHead: (...args: unknown[]) => Response }).writeHead = (...args: unknown[]) => {
        try {
          if (!res.headersSent) res.setHeader("Server-Timing", serverTimingHeader(ctx, performance.now() - ctx.startedAt));
        } catch {
          /* never break a response for telemetry */
        }
        return originalWriteHead(...args);
      };
    }

    res.once("finish", () => {
      if (!flagOn("PERF_TIMING_LOG")) return;
      try {
        const totalMs = performance.now() - ctx.startedAt;
        const stripeSum = ctx.stripe.reduce((a, c) => a + c.ms, 0);
        const stages: Record<string, number | { ms: number; count: number }> = {};
        for (const [name, s] of ctx.stages) stages[name] = s.count === 1 ? round(s.ms) : { ms: round(s.ms), count: s.count };
        console.info(
          "[perf]",
          JSON.stringify({
            route: routeLabel(req),
            status: res.statusCode,
            ms: round(totalMs),
            stages,
            stripe: {
              count: ctx.stripe.length,
              sumMs: round(stripeSum),
              maxMs: round(ctx.stripe.reduce((a, c) => Math.max(a, c.ms), 0)),
              calls: ctx.stripe.slice(0, MAX_STRIPE_CALLS_LOGGED).map((c) => ({ ...c, ms: round(c.ms) })),
            },
          }),
        );
      } catch {
        /* never throw from telemetry */
      }
    });

    storage.run(ctx, () => next());
  };
}

/** Middleware: record the time since the previous mark under `name` (e.g. "auth" after auth checks). */
export function timingMark(name: string): RequestHandler {
  return (_req: Request, _res: Response, next: NextFunction) => {
    const ctx = storage.getStore();
    if (ctx) {
      const now = performance.now();
      addStage(ctx, name, now - ctx.lastMarkAt);
      ctx.lastMarkAt = now;
    }
    next();
  };
}

/** Time a block of work under `name`. Outside a timed request it simply runs `fn`. */
export async function timeStage<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const ctx = storage.getStore();
  if (!ctx) return fn();
  const started = performance.now();
  try {
    return await fn();
  } finally {
    addStage(ctx, name, performance.now() - started);
  }
}

/** Shape of the Stripe SDK `response` event fields used here (see Stripe.ResponseEvent). */
type StripeResponseEventLike = {
  method?: string;
  path?: string;
  status?: number;
  elapsed?: number;
  request_id?: string;
};

/** Stripe client `response` listener: attach once per client with `stripe.on("response", recordStripeResponse)`. */
export function recordStripeResponse(event: StripeResponseEventLike): void {
  const ctx = storage.getStore();
  if (!ctx) return;
  const requestId = typeof event.request_id === "string" && /^req_[A-Za-z0-9]{4,64}$/.test(event.request_id) ? event.request_id : undefined;
  ctx.stripe.push({
    op: `${String(event.method ?? "?").toUpperCase().slice(0, 7)} ${redactStripePath(event.path)}`,
    ms: typeof event.elapsed === "number" && Number.isFinite(event.elapsed) ? event.elapsed : 0,
    status: typeof event.status === "number" ? event.status : 0,
    ...(requestId ? { requestId } : {}),
  });
}

/** Test-only: inspect the current context. */
export function __currentTimingContextForTests(): { stages: Record<string, StageTotal>; stripe: StripeCallTiming[] } | null {
  const ctx = storage.getStore();
  if (!ctx) return null;
  return { stages: Object.fromEntries(ctx.stages), stripe: [...ctx.stripe] };
}
