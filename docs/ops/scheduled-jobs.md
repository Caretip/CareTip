# Scheduled jobs

`backend/src/config/internalJobs.manifest.ts` is the list of record. `npm run test:security-hardening-unit` fails if a route and the manifest disagree, if `render.yaml` declares anything beyond the eight approved jobs, or if the project rule against declaring destructive jobs there is removed.

A job missing from `render.yaml` may still run as a service created in the Render Dashboard. Identify a job by its `CARE_TIP_INTERNAL_JOB_PATH`, never by its service name, and check the dashboard before creating anything.

All jobs are `POST /api/internal/jobs/<name>` with `x-cron-secret`. Every call is recorded in the audit log as `internal_job.run` with its path, status and duration.

## Job inventory

There are three kinds of scheduled job, and every monitored job is exactly one of them (`test:security-hardening-unit` enforces this):

- **Blueprint jobs (8):** declared in `render.yaml` (`BLUEPRINT_JOBS`). Adding one creates a Render service on the next Blueprint sync, so it needs owner approval.
- **Dashboard-managed recovery jobs (5):** created by hand in the Render Dashboard (`DASHBOARD_MANAGED_JOBS`). They are **never** declared in `render.yaml`: a Blueprint entry for a service that already exists can create a duplicate.
- **In-process jobs (2):** the web service runs the work itself (`IN_PROCESS_JOBS`), so **no cron service is required**. Their routes stay as optional manual or backup triggers. See [In-process jobs](#in-process-jobs).

Every Dashboard-managed job uses the same settings:

| Setting | Value |
|---|---|
| Runtime | node |
| Root directory | `backend` |
| Build command | `true` |
| Start command | `node scripts/render-category-retention-http.mjs` |
| `CARE_TIP_API_ORIGIN` | `https://api.caretip.de` |
| `CRON_SECRET` | set; same value as the web service |
| `ORIGIN_PROTECTION_SECRET` | set; same value as the web service |
| `CARE_TIP_INTERNAL_JOB_PATH` | as listed below |

| `CARE_TIP_INTERNAL_JOB_PATH` | Suggested schedule (UTC) | What it does | Moves money? |
|---|---|---|---|
| `/api/internal/jobs/payment-refund-operations-tick` | `*/5 * * * *` | Retries refunds CareTip already decided on (ineligible tip, duplicate QR payment); replays deferred billing events | Only retries an already-decided refund, with the same Stripe idempotency key |
| `/api/internal/jobs/payment-reconciliation` | `20 * * * *` | Compares Stripe Checkout Sessions with tips/QR orders and records `payment_discrepancies` (detection; repair only with `PAYMENT_RECONCILIATION_REPAIR=true`). Also re-checks unverified refund allocations (up to 100; stops after 3 consecutive *transient* Stripe failures, while permanent failures do not stop it) and released platform-hold refund reversal requests (up to 200, least-recently-evaluated first, so every row is reached); it never reverses a transfer | No |
| `/api/internal/jobs/dispute-reconciliation-tick` | `40 * * * *` | Re-reads open disputes from Stripe, sends evidence-deadline reminders, resolves admin-approved recovery attempts | Only completes recoveries an admin approved |
| `/api/internal/jobs/connect-payout-reconciliation-tick` | `20 * * * *` | Attaches Stripe balance transactions to known business Connect payouts | No |
| `/api/internal/jobs/business-distribution-integrity-scan` | `45 4 * * *` | Reports off-platform distribution ledger gaps | No |

### In-process jobs

No Render cron service is required for these. Job health marks them **Web service** and judges them by their own signals, so a missing cron is never reported as "Not running":

| Job | Runs | Job health status comes from | Failures surface in |
|---|---|---|---|
| `notification-delivery-tick` | Every 60 s inside the web service (`notificationWorker.ts`; on by default in production, off with `NOTIFICATION_WORKER_ENABLED=false`) | Worker enabled on the web service, and the email queue: **Overdue** when a due email has waited more than 15 minutes, **Failing** when the worker is off or the queue table can't be read | Job health detail line (backlog, oldest due, sent / failed in 24 h); server logs |
| `scheduled-payout-incident-sync` | After every `scheduled-bank-payout-tick` (fire-and-forget, never blocks payouts) | The status of `scheduled-bank-payout-tick` | Sentry (`scheduled_payout_incident_sync_after_tick`); payout operations incidents |

Either route can still be called by hand (same `POST` and secret) or scheduled as an extra backup. Overlap is safe: emails are claimed with `SKIP LOCKED` and idempotency keys, and incident rows are upserted.

### How `connect-payout-reconciliation-tick` differs from the other reconciliations

| Job | Data it reconciles |
|---|---|
| `connect-payout-reconciliation-tick` | Business `stripe_connect_payouts` → `stripe_connect_payout_balance_lines` |
| `payment-reconciliation` | Guest checkout sessions → tips/QR orders |
| `employee-tip-release-reconciliation-tick` | Uncertain platform-hold transfers |

Properties of `connect-payout-reconciliation-tick`:

- **Bounded:** at most 20 payouts per run, up to 20 pages each.
- **Backoff:** per payout, up to 15 minutes. A run that stalls `in_progress` is retried after 5 minutes.
- **Idempotent:** balance lines are unique on the Stripe balance-transaction id (`createMany … skipDuplicates`), so an overlapping run on another instance cannot duplicate a line.
- **Read-only against Stripe.**
- **Does not discover missed payouts:** those come from payout webhooks and from the dashboard's `syncConnectPayoutsFromStripeForBusiness`.
- Safe to run hourly.

### Proving a job runs (read-only)

Each authorised run writes an audit row. Use this to check that every Dashboard-managed job is running, without Render access:

```sql
SELECT metadata::json->>'path' AS path,
       max(created_at) FILTER (WHERE (metadata::json->>'status')::int < 400) AS last_ok,
       max(created_at) FILTER (WHERE (metadata::json->>'status')::int >= 400) AS last_error,
       count(*) AS runs_7d
FROM audit_logs
WHERE action = 'internal_job.run' AND created_at > now() - interval '7 days'
GROUP BY 1 ORDER BY 1;
```

- A path that never appears has not run in 7 days.
- A 401 is never recorded, because unauthorised calls are not audited. If a job is missing here, check its `CRON_SECRET` in Render logs.
- The platform admin console shows the same data under **Job health** (`GET /api/platform/internal-jobs/health`).

## What is safe to schedule

Jobs marked `destructive` in the manifest change nothing until their flags are set on the web service. Without them they report what they would do.

| Flag | Allows |
|---|---|
| `DATA_LIFECYCLE_V1` | Lifecycle work at all |
| `DATA_LIFECYCLE_DRY_RUN` | Forces report-only mode |
| `DATA_LIFECYCLE_ANONYMIZATION_EXECUTE` | Account erasure |
| `DATA_LIFECYCLE_KYC_DESTROY_EXECUTE` | KYC document destruction |
| `DATA_LIFECYCLE_TOMBSTONE_EXECUTE` | Closing out businesses |
| `DATA_LIFECYCLE_*_EXECUTE` | Each retention category |

**Before turning on any `_EXECUTE` flag:** confirm the retention periods with a legal adviser, run the job in dry-run on production data, and review the output. Financial records are kept, and personal fields are anonymised instead.

## Concurrency

Lifecycle jobs claim a row with a conditional update, so two runs cannot process the same item. Running workers hold a lease, and a stale lease is reclaimed on a later tick. Payout jobs use processing claims and Stripe idempotency keys.

## When a job fails

| Symptom | Check | Recovery |
|---|---|---|
| 401 from a job | `CRON_SECRET` on the cron service matches the web service | Fix the secret, the next run catches up |
| Export request stuck | `DataLifecycleJob` rows with `running` past the lease | The next `dsar-export-tick` reclaims them |
| Erasure not happening | `DATA_LIFECYCLE_V1` and the `_EXECUTE` flag | Set flags after legal confirmation |
| Payout drift reported | Reconciliation output and the platform payout operations page | Use the reconcile action, do not edit rows |
| Job timing out | Render logs for `internal_job.run` with status 5xx | Ticks are batched and resume on the next run |

Jobs are idempotent, so running one again by hand is safe, using the same `POST` and secret.

## Operator actions

Compare the Render dashboard with `render.yaml` before applying the blueprint. Don't create a service for a job that already runs.
