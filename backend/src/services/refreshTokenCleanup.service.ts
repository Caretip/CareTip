/**
 * Refresh-token housekeeping: deletes rows that can never be accepted again.
 *
 * A row is deleted only when BOTH hold:
 *   1. it expired more than a day ago (`expires_at < now − 1 day`), and
 *   2. its login started longer ago than the absolute session lifetime plus a day
 *      (`COALESCE(session_started_at, created_at) < now − (REFRESH_ABSOLUTE_LIFETIME_DAYS + 1 day)`).
 *
 * Why this is behaviour-neutral: `refreshToken.service` rejects any token whose login is older than
 * the absolute lifetime as "expired" BEFORE it looks at revocation or reuse, and rejects any
 * unrevoked token past `expires_at`. Such a token is answered 401 (refresh cookie cleared) whether its
 * row exists or not; after deletion the logged reason is `not_found` instead of `expired`. Reuse
 * detection is unaffected: it can only fire for logins inside the absolute lifetime, and those rows
 * are kept. Session lists and admin views only read active (unrevoked, unexpired) rows.
 *
 * Safety: batched (`LIMIT` + `FOR UPDATE SKIP LOCKED`), bounded per run, safe on any number of
 * instances. Each delete clears `replaced_by_token_id` links (FK SET NULL) via
 * `refresh_tokens_replaced_by_token_id_fk_idx`, so it stays cheap as the table grows.
 *
 * Runs in-process every 6 hours. On by default only in production (local development often points
 * at a shared database); REFRESH_TOKEN_CLEANUP_ENABLED=true|false overrides.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma.js";
import { sqlUtcTimestamp } from "../utils/sqlUtcTimestamp.js";
import { refreshAbsoluteLifetimeMs } from "./refreshToken.service.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_MAX_BATCHES = 40; // ≤ 20,000 rows per run; the next run continues.
const INTERVAL_MS = 6 * 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 10 * 60 * 1000;

export type RefreshTokenCleanupResult = {
  deleted: number;
  batches: number;
  expiredBefore: string;
  sessionStartedBefore: string;
  /** true when the per-run cap was reached (more rows are left for the next run). */
  capped: boolean;
};

export function refreshTokenCleanupCutoffs(now: Date = new Date()): {
  expiredBefore: Date;
  sessionStartedBefore: Date;
} {
  return {
    expiredBefore: new Date(now.getTime() - DAY_MS),
    sessionStartedBefore: new Date(now.getTime() - refreshAbsoluteLifetimeMs() - DAY_MS),
  };
}

export async function purgeExpiredRefreshTokens(opts?: {
  now?: Date;
  batchSize?: number;
  maxBatches?: number;
}): Promise<RefreshTokenCleanupResult> {
  const now = opts?.now ?? new Date();
  const batchSize = Math.min(Math.max(opts?.batchSize ?? DEFAULT_BATCH_SIZE, 1), 5_000);
  const maxBatches = Math.min(Math.max(opts?.maxBatches ?? DEFAULT_MAX_BATCHES, 1), 1_000);
  const { expiredBefore, sessionStartedBefore } = refreshTokenCleanupCutoffs(now);

  let deleted = 0;
  let batches = 0;
  let capped = false;
  for (;;) {
    if (batches >= maxBatches) {
      capped = true;
      break;
    }
    const n = await prisma.$executeRaw(Prisma.sql`
      DELETE FROM refresh_tokens
      WHERE id IN (
        SELECT id FROM refresh_tokens
        WHERE expires_at < ${sqlUtcTimestamp(expiredBefore)}
          AND COALESCE(session_started_at, created_at) < ${sqlUtcTimestamp(sessionStartedBefore)}
        ORDER BY expires_at
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      )
    `);
    batches += 1;
    deleted += n;
    if (n < batchSize) break;
  }

  return {
    deleted,
    batches,
    expiredBefore: expiredBefore.toISOString(),
    sessionStartedBefore: sessionStartedBefore.toISOString(),
    capped,
  };
}

export function refreshTokenCleanupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.REFRESH_TOKEN_CLEANUP_ENABLED?.trim().toLowerCase();
  if (flag === "false" || flag === "0") return false;
  if (flag === "true" || flag === "1") return true;
  return env.NODE_ENV === "production";
}

let timer: ReturnType<typeof setInterval> | null = null;
let firstRun: ReturnType<typeof setTimeout> | null = null;
let running = false;

/** One run. Never throws (logs instead). */
export async function runRefreshTokenCleanupPass(): Promise<RefreshTokenCleanupResult | null> {
  if (running) return null;
  running = true;
  try {
    const result = await purgeExpiredRefreshTokens();
    if (result.deleted > 0 || result.capped) {
      console.info("[refreshTokenCleanup] pass", result);
    }
    return result;
  } catch (err) {
    console.error("[refreshTokenCleanup] pass failed", {
      reason: err instanceof Error ? err.message.slice(0, 200) : "unknown",
    });
    return null;
  } finally {
    running = false;
  }
}

export function startRefreshTokenCleanup(env: NodeJS.ProcessEnv = process.env): boolean {
  if (timer || !refreshTokenCleanupEnabled(env)) return false;
  firstRun = setTimeout(() => void runRefreshTokenCleanupPass(), FIRST_RUN_DELAY_MS);
  firstRun.unref();
  timer = setInterval(() => void runRefreshTokenCleanupPass(), INTERVAL_MS);
  timer.unref();
  console.info("[refreshTokenCleanup] started", { intervalMs: INTERVAL_MS });
  return true;
}

export function stopRefreshTokenCleanup(): void {
  if (timer) clearInterval(timer);
  if (firstRun) clearTimeout(firstRun);
  timer = null;
  firstRun = null;
}
