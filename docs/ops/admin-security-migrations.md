# Admin security migrations — deploy, rollback and recovery

Covers `20261203120000_admin_security_phase1` and `20261203130000_admin_security_phase2` (December 2026).
Both are applied by `npm start` (`node scripts/runMigrateDeploy.mjs && node dist/index.js`), in name order, phase 1 first.

## What they change

| Migration | Change | Existing data |
|---|---|---|
| phase 1 | `User.password_change_required BOOLEAN NOT NULL DEFAULT false` | Every existing user gets `false`: nobody is forced into the password-change flow. Metadata-only change on Postgres 11+ (no table rewrite); takes a brief exclusive lock on `"User"`. |
| phase 1 | New table `admin_mfa_reset_requests` (+ indexes, FK to `"User"` ON DELETE CASCADE) | None. |
| phase 2 | `refresh_tokens`: `session_kind`, `user_agent`, `ip_prefix`, `last_used_at`, `session_started_at` (all nullable) | Existing sessions keep working. Rows without `session_kind` are classified at their next refresh: platform admins get the admin limits (1 h idle / 12 h max) from then on, so admins signed in for more than 12 h sign in again. |
| phase 2 | New table `admin_lifecycle_requests` (+ indexes, FK to `"User"` ON DELETE SET NULL) | None. |
| phase 2 | Trigger `audit_logs_append_only_row` (BEFORE UPDATE OR DELETE) and `audit_logs_append_only_truncate` (BEFORE TRUNCATE) using function `caretip_audit_logs_append_only()` | Existing rows untouched. From now on `UPDATE`/`DELETE`/`TRUNCATE` are refused except author detach (`user_id` → NULL only) and the declared metadata scrub of the retention runner. |

Phase 2 depends on phase 1 only through the code (the auth middleware reads `password_change_required`), not through SQL.

## Startup safeguard

`runMigrateDeploy.mjs` exits non-zero when `prisma migrate deploy` fails, so the API, its in-process workers and its schedulers never start on a half-migrated schema. On Render a deploy whose start command fails is marked failed and the previous successful deploy keeps serving ("Your service continues running its most recent successful deploy (if any), with zero downtime" — render.com/docs/deploys). Exception: services with a persistent disk do not get zero-downtime deploys. The default health check is a TCP check on the service port; an HTTP `/health` path can be set under Settings → Health Checks.

What to watch in the deploy log:

- success: `All migrations have been successfully applied.` then `[migrate] prisma migrate deploy succeeded; starting the API.`
- failure: `[migrate] FATAL: prisma migrate deploy failed. The API will NOT start (fail-fast).` — the previous version keeps running.

## If a migration fails during deploy

1. Nothing to do for traffic: the previous deploy keeps serving.
2. Read the Prisma error in the deploy log (lock timeout, an object that already exists, …).
3. Fix the cause. If Prisma recorded the migration as failed (later deploys then stop with `P3009`), and the failed migration left nothing behind or you removed its partial objects with the rollback SQL below, mark it rolled back from a trusted machine:
   `npx prisma migrate resolve --rolled-back <migration_name>` (with `DATABASE_URL` set to the session-pooler URL).
4. Redeploy. The migration runs again from the start.

## Rolling back

**Code rollback (preferred):** redeploy the previous commit. The old code ignores the new columns and tables, so it runs on a migrated database. The audit trigger stays: the old code never updates or deletes audit rows outside the two allowed paths (GDPR author detach, retention scrub — but the old retention runner does not declare its scrub, so with old code the metadata scrub would be refused and logged; tolerable for a short rollback, or drop the trigger as below).

**Schema rollback (only together with the code rollback, never with the new code running):** run in a transaction, phase 2 first. It permanently deletes open admin lifecycle / MFA-reset requests and the session metadata; audit history is kept.

```sql
BEGIN;
-- phase 2
DROP TRIGGER IF EXISTS "audit_logs_append_only_row" ON "audit_logs";
DROP TRIGGER IF EXISTS "audit_logs_append_only_truncate" ON "audit_logs";
DROP FUNCTION IF EXISTS "caretip_audit_logs_append_only"();
DROP TABLE IF EXISTS "admin_lifecycle_requests";
ALTER TABLE "refresh_tokens"
  DROP COLUMN IF EXISTS "session_kind",
  DROP COLUMN IF EXISTS "user_agent",
  DROP COLUMN IF EXISTS "ip_prefix",
  DROP COLUMN IF EXISTS "last_used_at",
  DROP COLUMN IF EXISTS "session_started_at";
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261203130000_admin_security_phase2';
-- phase 1
DROP TABLE IF EXISTS "admin_mfa_reset_requests";
ALTER TABLE "User" DROP COLUMN IF EXISTS "password_change_required";
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261203120000_admin_security_phase1';
COMMIT;
```

To roll back only phase 2, run the phase 2 block alone (phase 1 code and schema keep working).

Re-applying after a rollback is a normal deploy: `prisma migrate deploy` re-runs the removed migrations. This sequence (apply → roll back → add legacy data → re-apply) is exercised on disposable databases in the pre-release verification.
