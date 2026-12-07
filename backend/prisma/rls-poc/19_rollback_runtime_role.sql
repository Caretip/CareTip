-- CareTip — rollback of 10_runtime_role.sql.  Run as postgres, ONLY AFTER the API's DATABASE_URL points
-- back at the previous role (postgres) and every caretip_app connection has ended.
--
-- The primary rollback is not this script: it is switching DATABASE_URL back (one Render env change +
-- restart). The postgres role keeps BYPASSRLS throughout, so the application works again immediately.
-- This script only removes the now-unused role and its policies. It NEVER disables RLS or removes FORCE:
-- doing that would not restore service (postgres bypasses RLS anyway) and would weaken the database for
-- every other role.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $rb$
DECLARE t record;
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'precondition: run as postgres';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename = 'caretip_app') THEN
    RAISE EXCEPTION 'precondition: caretip_app still has open connections — switch DATABASE_URL back first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'caretip_app') THEN
    RAISE NOTICE 'caretip_app does not exist; nothing to roll back';
    RETURN;
  END IF;
  ALTER ROLE caretip_app NOLOGIN;
  FOR t IN
    SELECT p.polname, c.relname FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND p.polname LIKE 'caretip_app_%'
  LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', t.polname, t.relname);
  END LOOP;
  ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM caretip_app;
  REVOKE ALL ON ALL TABLES IN SCHEMA public FROM caretip_app;
  REVOKE ALL ON SCHEMA public FROM caretip_app;
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM caretip_app', current_database());
  -- Phase 2 objects, if present.
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'caretip_ctx') THEN
    REVOKE ALL ON SCHEMA caretip_ctx FROM caretip_app;
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA caretip_ctx FROM caretip_app;
  END IF;
  DROP ROLE caretip_app;
  RAISE NOTICE 'caretip_app removed; RLS/FORCE flags and all other policies unchanged';
END
$rb$;

COMMIT;
