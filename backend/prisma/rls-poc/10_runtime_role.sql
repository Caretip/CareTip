-- CareTip — Phase 1: restricted application runtime role `caretip_app`.  PROOF OF CONCEPT / DESIGN.
-- NOT a Prisma migration (this folder is not under prisma/migrations). Never run in production without
-- the owner's explicit approval and the rollout in docs/security/production-database-rls-architecture-review.md.
--
-- Run as the table owner (`postgres` on Supabase), as ONE script. It does not set a password: the owner
-- sets it separately (ALTER ROLE caretip_app PASSWORD …) from a secret store, so no secret is ever in a file.
--
-- What it does:
--   1. Creates caretip_app: NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT,
--      member of no role, not the owner of anything. Created NOLOGIN; LOGIN is switched on at cut-over.
--   2. Table privileges: SELECT, INSERT, UPDATE on every public table (none on _prisma_migrations except
--      SELECT). DELETE only on the tables the application code deletes from (list derived from backend/src,
--      2026-12-07). No TRUNCATE, REFERENCES, TRIGGER, MAINTAIN; no GRANT OPTION.
--   3. audit_logs: SELECT, INSERT, and UPDATE on (user_id, metadata) only — the two columns the
--      append-only trigger allows to change (author detach, retention scrub). No DELETE.
--   4. One permissive policy per table, scoped TO caretip_app only (anon/authenticated/service_role get
--      nothing from it). Phase 1 keeps today's authorisation model — Express decides which rows — but takes
--      away everything the runtime never needs: DDL, ownership, BYPASSRLS, TRUNCATE, trigger control,
--      policy control, GRANT, deleting financial and audit history.
--   5. Default privileges so tables created later by postgres are readable/writable by caretip_app
--      (policies for new tables still have to be added: see 30_runtime_coverage_check.sql).
-- It never touches: RLS ENABLE/FORCE flags, existing policies, anon/authenticated/service_role, Supabase
-- schemas, ownership, data.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

DO $phase1$
DECLARE
  -- Tables the application deletes rows from (backend/src: prisma *.delete/deleteMany + raw DELETE).
  delete_tables CONSTANT text[] := ARRAY[
    'account_recovery_requests', 'businesses', 'email_verification_tokens', 'employee_activation_tokens',
    'employee_goals', '_EmployeeTableAssignments', 'locations', 'mobile_web_handoff_tokens', 'notifications',
    'oauth_accounts', 'password_reset_tokens', 'payment_operation_leases', 'push_device_tokens',
    'refresh_tokens', 'stripe_webhook_events', 'subscriptions', 'subscription_billing_reconciliation_cursors',
    'subscription_events', 'User', 'user_settings', 'consumed_mfa_challenges', 'notification_email_deliveries'
  ];
  t record;
  n_missing int;
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'precondition: run as postgres (table owner); current_user=%', current_user;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'public' AND c.relname = '_prisma_migrations') THEN
    RAISE EXCEPTION 'precondition: public._prisma_migrations not found — not the CareTip database';
  END IF;
  SELECT count(*) INTO n_missing FROM unnest(delete_tables) d
   WHERE NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                     WHERE n.nspname = 'public' AND c.relname = d);
  IF n_missing > 0 THEN
    RAISE EXCEPTION 'precondition: % table(s) in the DELETE list do not exist — schema drift, re-derive the list', n_missing;
  END IF;

  -- 1. role
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'caretip_app') THEN
    CREATE ROLE caretip_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT
      CONNECTION LIMIT 60;
  END IF;
  -- No ALTER ROLE … NOSUPERUSER/NOREPLICATION here: on Supabase `postgres` is not a superuser, and since
  -- PostgreSQL 16 a CREATEROLE role may not even re-state those attributes ("permission denied to alter
  -- role"). An existing caretip_app with any privileged attribute is refused by the postconditions below.
  -- Role-level timeouts are deliberately NOT set here: they would change runtime behaviour (long
  -- retention sweeps, reports). Treat them as a separate, measured change.

  EXECUTE format('GRANT CONNECT ON DATABASE %I TO caretip_app', current_database());
  GRANT USAGE ON SCHEMA public TO caretip_app;

  -- 2–4. privileges and runtime policies, table by table
  FOR t IN
    SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM caretip_app', t.relname);
    IF t.relname = '_prisma_migrations' THEN
      -- Read by the notification worker to check its migration is applied; never written at runtime.
      EXECUTE 'GRANT SELECT ON TABLE public._prisma_migrations TO caretip_app';
    ELSIF t.relname = 'audit_logs' THEN
      EXECUTE 'GRANT SELECT, INSERT ON TABLE public.audit_logs TO caretip_app';
      EXECUTE 'GRANT UPDATE (user_id, metadata) ON TABLE public.audit_logs TO caretip_app';
    ELSE
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO caretip_app', t.relname);
      IF t.relname = ANY (delete_tables) THEN
        EXECUTE format('GRANT DELETE ON TABLE public.%I TO caretip_app', t.relname);
      END IF;
    END IF;

    -- Policies only matter while RLS is enabled (production: every table). Scoped to caretip_app only.
    EXECUTE format('DROP POLICY IF EXISTS caretip_app_runtime ON public.%I', t.relname);
    EXECUTE format('DROP POLICY IF EXISTS caretip_app_runtime_select ON public.%I', t.relname);
    EXECUTE format('DROP POLICY IF EXISTS caretip_app_runtime_insert ON public.%I', t.relname);
    EXECUTE format('DROP POLICY IF EXISTS caretip_app_runtime_update ON public.%I', t.relname);
    IF t.relname = '_prisma_migrations' THEN
      EXECUTE 'CREATE POLICY caretip_app_runtime_select ON public._prisma_migrations FOR SELECT TO caretip_app USING (true)';
    ELSIF t.relname = 'audit_logs' THEN
      EXECUTE 'CREATE POLICY caretip_app_runtime_select ON public.audit_logs FOR SELECT TO caretip_app USING (true)';
      EXECUTE 'CREATE POLICY caretip_app_runtime_insert ON public.audit_logs FOR INSERT TO caretip_app WITH CHECK (true)';
      EXECUTE 'CREATE POLICY caretip_app_runtime_update ON public.audit_logs FOR UPDATE TO caretip_app USING (true) WITH CHECK (true)';
    ELSE
      EXECUTE format('CREATE POLICY caretip_app_runtime ON public.%I FOR ALL TO caretip_app USING (true) WITH CHECK (true)', t.relname);
    END IF;
  END LOOP;

  -- 5. future tables created by postgres (migrations): readable/writable, never deletable by default.
  ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES TO caretip_app;

  -- ── postconditions ────────────────────────────────────────────────────────────────────────────────
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'caretip_app'
             AND (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication OR rolinherit)) THEN
    RAISE EXCEPTION 'postcondition: caretip_app has a privileged attribute';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member = 'caretip_app'::regrole) THEN
    RAISE EXCEPTION 'postcondition: caretip_app is a member of another role';
  END IF;
  IF has_schema_privilege('caretip_app', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'postcondition: caretip_app can CREATE in schema public (PUBLIC or a direct grant) — revoke first';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relowner = 'caretip_app'::regrole) THEN
    RAISE EXCEPTION 'postcondition: caretip_app owns a public table';
  END IF;
  IF has_table_privilege('caretip_app', 'public.audit_logs', 'DELETE')
     OR has_table_privilege('caretip_app', 'public.audit_logs', 'TRUNCATE') THEN
    RAISE EXCEPTION 'postcondition: caretip_app can delete or truncate audit_logs';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
               AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid
                               AND 'caretip_app'::regrole = ANY (p.polroles))) THEN
    RAISE EXCEPTION 'postcondition: a public table has no caretip_app policy';
  END IF;
  RAISE NOTICE 'caretip_app phase 1 OK';
END
$phase1$;

COMMIT;
