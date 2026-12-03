/**
 * Job health from the audit trail (audit P1-1 follow-up). Every authorised internal job run already
 * writes `audit_logs` action `internal_job.run` with {path, status, durationMs}
 * (routes/internalJobs.routes.ts). This reads it — no new table, no Render access needed.
 *
 * A job is
 *   ok           last successful run within 3x its expected interval
 *   stale        last successful run older than that (or none in the lookback while it ran before)
 *   failing      the latest run returned >= 500 (or 4xx) after the last success
 *   never_seen   no authorised run in the lookback window (not scheduled, or its CRON_SECRET is wrong:
 *                unauthorised calls are deliberately not audited)
 *   unmonitored  no expected interval declared in the manifest
 *
 * In-process jobs (manifest IN_PROCESS_JOBS) need no external cron, so a missing cron run is not a
 * fault for them. They are judged by their own signals instead (see inProcessHealth below); runs of
 * their optional backup routes still count in `runs` / `lastOkAt`.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma.js";
import {
  INTERNAL_JOBS,
  DASHBOARD_MANAGED_JOBS,
  BLUEPRINT_JOBS,
  IN_PROCESS_JOBS,
  INCIDENT_SYNC_DRIVER_JOB,
} from "../config/internalJobs.manifest.js";
import { tryAcquirePaymentOperationLease } from "../lib/payments/operationLease.js";
import { captureServerException } from "../instrument/sentry.js";

export type JobHealthStatus = "ok" | "stale" | "failing" | "never_seen" | "unmonitored";

export type JobHealthRow = {
  path: string;
  managedBy: "blueprint" | "dashboard" | "in_process" | "manual";
  financial: boolean;
  expectedIntervalMinutes: number | null;
  lastOkAt: string | null;
  lastErrorAt: string | null;
  lastErrorStatus: number | null;
  runs: number;
  status: JobHealthStatus;
  /** In-process jobs only: the counts behind their status (no addresses or message content). */
  detail?: InProcessJobDetail;
};

export type InProcessJobDetail =
  | {
      kind: "notification_worker";
      workerEnabled: boolean;
      queueReadable: boolean;
      dueBacklog: number | null;
      oldestDueAgeSeconds: number | null;
      failedLast24h: number | null;
      deliveredLast24h: number | null;
    }
  | { kind: "follows_job"; job: string };

/** A due email older than this means the in-process worker is not draining the queue. */
export const NOTIFICATION_QUEUE_STALE_SECONDS = 15 * 60;

const LOOKBACK_DAYS = 8;

async function notificationWorkerHealth(env: NodeJS.ProcessEnv): Promise<{ status: JobHealthStatus; detail: InProcessJobDetail }> {
  const { notificationWorkerEnabled } = await import("./notifications/notificationWorker.js");
  const workerEnabled = notificationWorkerEnabled(env);
  let queue: Awaited<ReturnType<typeof import("./notifications/notificationEmailQueue.service.js").getNotificationEmailQueueHealth>> | null = null;
  try {
    const { getNotificationEmailQueueHealth } = await import("./notifications/notificationEmailQueue.service.js");
    queue = await getNotificationEmailQueueHealth();
  } catch {
    queue = null; // e.g. outbox table missing: reported as failing below
  }
  const detail: InProcessJobDetail = {
    kind: "notification_worker",
    workerEnabled,
    queueReadable: queue != null,
    dueBacklog: queue ? queue.pending + queue.retryScheduled : null,
    oldestDueAgeSeconds: queue?.oldestDueAgeSeconds ?? null,
    failedLast24h: queue?.failedLast24h ?? null,
    deliveredLast24h: queue?.deliveredLast24h ?? null,
  };
  let status: JobHealthStatus;
  if (!workerEnabled || !queue) status = "failing";
  else if ((queue.oldestDueAgeSeconds ?? 0) > NOTIFICATION_QUEUE_STALE_SECONDS) status = "stale";
  else status = "ok";
  return { status, detail };
}

export async function getInternalJobHealth(
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ generatedAt: string; lookbackDays: number; jobs: JobHealthRow[] }> {
  const since = new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000);
  const rows = await prisma.$queryRaw<Array<{ path: string; last_ok: Date | null; last_err: Date | null; last_err_status: number | null; runs: number }>>(Prisma.sql`
    WITH runs AS (
      SELECT regexp_replace(metadata::json->>'path', '^/', '') AS path,
             (metadata::json->>'status')::int AS status,
             created_at
      FROM audit_logs
      WHERE action = 'internal_job.run' AND created_at >= ${since}
        AND metadata IS NOT NULL AND metadata LIKE '{%'
    )
    SELECT path,
           max(created_at) FILTER (WHERE status < 400) AS last_ok,
           max(created_at) FILTER (WHERE status >= 400) AS last_err,
           (array_agg(status ORDER BY created_at DESC) FILTER (WHERE status >= 400))[1] AS last_err_status,
           count(*)::int AS runs
    FROM runs GROUP BY path
  `);
  const byPath = new Map(rows.map((r) => [r.path, r]));
  const jobs: JobHealthRow[] = INTERNAL_JOBS.map((job) => {
    const r = byPath.get(job.path);
    const lastOk = r?.last_ok ? new Date(r.last_ok) : null;
    const lastErr = r?.last_err ? new Date(r.last_err) : null;
    const interval = job.expectedIntervalMinutes ?? null;
    let status: JobHealthStatus;
    if (interval == null) status = "unmonitored";
    else if (!r) status = "never_seen";
    else if (lastErr && (!lastOk || lastErr > lastOk)) status = "failing";
    else if (!lastOk || now.getTime() - lastOk.getTime() > interval * 3 * 60_000) status = "stale";
    else status = "ok";
    return {
      path: job.path,
      managedBy: BLUEPRINT_JOBS.includes(job.path)
        ? "blueprint"
        : DASHBOARD_MANAGED_JOBS.includes(job.path)
          ? "dashboard"
          : IN_PROCESS_JOBS.includes(job.path)
            ? "in_process"
            : "manual",
      financial: job.financial === true,
      expectedIntervalMinutes: interval,
      lastOkAt: lastOk?.toISOString() ?? null,
      lastErrorAt: lastErr?.toISOString() ?? null,
      lastErrorStatus: r?.last_err_status ?? null,
      runs: r?.runs ?? 0,
      status,
    };
  });

  // In-process jobs: their own signals replace the cron audit verdict.
  for (const row of jobs) {
    if (row.managedBy !== "in_process") continue;
    if (row.path === "notification-delivery-tick") {
      const { status, detail } = await notificationWorkerHealth(env);
      row.status = status;
      row.detail = detail;
    } else if (row.path === "scheduled-payout-incident-sync") {
      const driver = jobs.find((j) => j.path === INCIDENT_SYNC_DRIVER_JOB);
      row.status = driver?.status ?? "never_seen";
      row.detail = { kind: "follows_job", job: INCIDENT_SYNC_DRIVER_JOB };
    }
  }
  return { generatedAt: now.toISOString(), lookbackDays: LOOKBACK_DAYS, jobs };
}

/**
 * Alerts (Sentry) once per job per UTC day for financial jobs that are stale, failing or never seen.
 * Safe on any number of instances: a database lease decides which instance sends the alert.
 */
export async function alertOnUnhealthyFinancialJobs(now: Date = new Date()): Promise<string[]> {
  const { jobs } = await getInternalJobHealth(now);
  const alerted: string[] = [];
  const day = now.toISOString().slice(0, 10);
  for (const job of jobs) {
    if (!job.financial) continue;
    if (job.status !== "stale" && job.status !== "failing" && job.status !== "never_seen") continue;
    const lease = await tryAcquirePaymentOperationLease(`job_health_alert:${job.path}:${day}`, 26 * 3_600_000);
    if (!lease) continue; // already alerted today (here or on another instance)
    console.error("[job-health] financial job unhealthy", {
      path: job.path,
      status: job.status,
      lastOkAt: job.lastOkAt,
      lastErrorStatus: job.lastErrorStatus,
    });
    captureServerException(new Error(`Financial job ${job.status}: ${job.path}`), {
      path: job.path,
      status: job.status,
      lastOkAt: job.lastOkAt,
      managedBy: job.managedBy,
    });
    alerted.push(job.path);
  }
  return alerted;
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Production only by default (local dev often points at a shared database). */
export function jobHealthWatchdogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.JOB_HEALTH_WATCHDOG_ENABLED?.trim().toLowerCase();
  if (flag === "true") return true;
  if (flag === "false") return false;
  return env.NODE_ENV === "production";
}

export function startJobHealthWatchdog(env: NodeJS.ProcessEnv = process.env): boolean {
  if (timer || !jobHealthWatchdogEnabled(env)) return false;
  timer = setInterval(() => {
    void alertOnUnhealthyFinancialJobs().catch((err) => console.error("[job-health] watchdog failed", err));
  }, 30 * 60_000);
  timer.unref?.();
  console.info("[job-health] watchdog started", { intervalMs: 30 * 60_000 });
  return true;
}

export function stopJobHealthWatchdog(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
