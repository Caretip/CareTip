-- CareTip — Phase 2 PROOF OF CONCEPT: tenant-context RLS for caretip_app on a representative set of tables.
-- Requires 10_runtime_role.sql first. Isolated test databases only — NOT for production as-is (the
-- application does not set the context yet; applying this would hide rows from the current code).
--
-- Context: the API (never the client) builds a claim set from the verified session —
--   {"k": kind, "u": user_id, "b": business_id, "e": employee_id, "exp": unix_seconds}
--   kind: 'manager' | 'employee' | 'public' | 'system'   ('system' = webhooks, jobs, platform admin)
-- signs it with HMAC-SHA256 (key known to the API and to this database, never to caretip_app's SQL), and
-- sets it transaction-locally at the start of the transaction:
--   SELECT set_config('caretip.ctx', '<base64(json)>.<hex hmac>', true);
-- `true` = local to the transaction, so the Supabase transaction pooler cannot carry it to the next client.
-- Policies read the context only through caretip_ctx.claims(), which verifies the signature and expiry with
-- the key in caretip_private (no access for caretip_app). A context set by any SQL that does not hold the
-- key — e.g. an injected statement — is ignored: no rows. Missing context: no rows, no writes.

BEGIN;

CREATE SCHEMA IF NOT EXISTS caretip_private AUTHORIZATION postgres;
REVOKE ALL ON SCHEMA caretip_private FROM PUBLIC;
CREATE TABLE IF NOT EXISTS caretip_private.context_key (
  id  int PRIMARY KEY CHECK (id = 1),
  key bytea NOT NULL CHECK (octet_length(key) >= 32)
);
REVOKE ALL ON caretip_private.context_key FROM PUBLIC;

CREATE SCHEMA IF NOT EXISTS caretip_ctx AUTHORIZATION postgres;
REVOKE ALL ON SCHEMA caretip_ctx FROM PUBLIC;
GRANT USAGE ON SCHEMA caretip_ctx TO caretip_app;

-- Verified claims, or NULL. SECURITY DEFINER (owner postgres) so it can read the key; fixed search_path so
-- a caller cannot shadow functions; STABLE so each statement evaluates it once when wrapped in (SELECT …).
CREATE OR REPLACE FUNCTION caretip_ctx.claims() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $f$
DECLARE
  raw text := current_setting('caretip.ctx', true);
  payload text;
  sig text;
  k bytea;
  c jsonb;
BEGIN
  IF raw IS NULL OR raw = '' OR position('.' IN raw) = 0 THEN
    RETURN NULL;
  END IF;
  payload := split_part(raw, '.', 1);
  sig := split_part(raw, '.', 2);
  SELECT ck.key INTO k FROM caretip_private.context_key ck WHERE ck.id = 1;
  IF k IS NULL THEN
    RETURN NULL;
  END IF;
  IF encode(extensions.hmac(convert_to(payload, 'UTF8'), k, 'sha256'), 'hex') <> sig THEN
    RETURN NULL;
  END IF;
  BEGIN
    c := convert_from(decode(payload, 'base64'), 'UTF8')::jsonb;
  EXCEPTION WHEN others THEN
    RETURN NULL;
  END;
  IF jsonb_typeof(c -> 'exp') <> 'number' OR (c ->> 'exp')::numeric < extract(epoch FROM clock_timestamp()) THEN
    RETURN NULL;
  END IF;
  IF NOT (c ->> 'k') = ANY (ARRAY['manager', 'employee', 'public', 'system']) THEN
    RETURN NULL;
  END IF;
  RETURN c;
END
$f$;

CREATE OR REPLACE FUNCTION caretip_ctx.kind() RETURNS text LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp AS $$ SELECT caretip_ctx.claims() ->> 'k' $$;
CREATE OR REPLACE FUNCTION caretip_ctx.user_id() RETURNS text LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp AS $$ SELECT caretip_ctx.claims() ->> 'u' $$;
CREATE OR REPLACE FUNCTION caretip_ctx.business_id() RETURNS text LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp AS $$ SELECT caretip_ctx.claims() ->> 'b' $$;
CREATE OR REPLACE FUNCTION caretip_ctx.employee_id() RETURNS text LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp AS $$ SELECT caretip_ctx.claims() ->> 'e' $$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA caretip_ctx FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA caretip_ctx TO caretip_app;

-- ── policies (replace the phase-1 allow policy on these tables only) ───────────────────────────────────
-- Shorthands used below (each wrapped in SELECT so it is computed once per statement):
--   K = (SELECT caretip_ctx.kind()), B = business, U = user, E = employee.

DROP POLICY IF EXISTS caretip_app_runtime ON public.businesses;
CREATE POLICY caretip_app_t_select ON public.businesses FOR SELECT TO caretip_app USING (
  (SELECT caretip_ctx.kind()) = 'system'
  OR id = (SELECT caretip_ctx.business_id())
  OR ((SELECT caretip_ctx.kind()) = 'public' AND lifecycle_status = 'active'));
CREATE POLICY caretip_app_t_insert ON public.businesses FOR INSERT TO caretip_app WITH CHECK (
  (SELECT caretip_ctx.kind()) = 'system'
  OR ((SELECT caretip_ctx.kind()) = 'manager' AND user_id = (SELECT caretip_ctx.user_id())));
CREATE POLICY caretip_app_t_update ON public.businesses FOR UPDATE TO caretip_app
  USING ((SELECT caretip_ctx.kind()) = 'system'
         OR ((SELECT caretip_ctx.kind()) = 'manager' AND id = (SELECT caretip_ctx.business_id())))
  WITH CHECK ((SELECT caretip_ctx.kind()) = 'system'
         OR ((SELECT caretip_ctx.kind()) = 'manager' AND id = (SELECT caretip_ctx.business_id())
             AND user_id = (SELECT caretip_ctx.user_id())));
CREATE POLICY caretip_app_t_delete ON public.businesses FOR DELETE TO caretip_app USING (
  (SELECT caretip_ctx.kind()) = 'system');

DROP POLICY IF EXISTS caretip_app_runtime ON public.employees;
CREATE POLICY caretip_app_t_select ON public.employees FOR SELECT TO caretip_app USING (
  (SELECT caretip_ctx.kind()) = 'system'
  OR ((SELECT caretip_ctx.kind()) IN ('manager', 'employee') AND business_id = (SELECT caretip_ctx.business_id()))
  OR ((SELECT caretip_ctx.kind()) = 'public' AND is_active AND NOT is_deleted));
CREATE POLICY caretip_app_t_insert ON public.employees FOR INSERT TO caretip_app WITH CHECK (
  (SELECT caretip_ctx.kind()) = 'system'
  OR ((SELECT caretip_ctx.kind()) = 'manager' AND business_id = (SELECT caretip_ctx.business_id())));
CREATE POLICY caretip_app_t_update ON public.employees FOR UPDATE TO caretip_app
  USING ((SELECT caretip_ctx.kind()) = 'system'
         OR ((SELECT caretip_ctx.kind()) = 'manager' AND business_id = (SELECT caretip_ctx.business_id()))
         OR ((SELECT caretip_ctx.kind()) = 'employee' AND id = (SELECT caretip_ctx.employee_id())))
  WITH CHECK ((SELECT caretip_ctx.kind()) = 'system'
         OR ((SELECT caretip_ctx.kind()) = 'manager' AND business_id = (SELECT caretip_ctx.business_id()))
         OR ((SELECT caretip_ctx.kind()) = 'employee' AND id = (SELECT caretip_ctx.employee_id())
             AND business_id = (SELECT caretip_ctx.business_id())));

-- Tips are financial records: only webhooks/jobs (system) write them; tenants read their own slice.
DROP POLICY IF EXISTS caretip_app_runtime ON public.tips;
CREATE POLICY caretip_app_t_select ON public.tips FOR SELECT TO caretip_app USING (
  (SELECT caretip_ctx.kind()) = 'system'
  OR ((SELECT caretip_ctx.kind()) = 'manager' AND business_id = (SELECT caretip_ctx.business_id()))
  OR ((SELECT caretip_ctx.kind()) = 'employee' AND employee_id = (SELECT caretip_ctx.employee_id())));
CREATE POLICY caretip_app_t_insert ON public.tips FOR INSERT TO caretip_app WITH CHECK (
  (SELECT caretip_ctx.kind()) = 'system');
CREATE POLICY caretip_app_t_update ON public.tips FOR UPDATE TO caretip_app
  USING ((SELECT caretip_ctx.kind()) = 'system') WITH CHECK ((SELECT caretip_ctx.kind()) = 'system');

DROP POLICY IF EXISTS caretip_app_runtime ON public.support_tickets;
CREATE POLICY caretip_app_t_all ON public.support_tickets FOR ALL TO caretip_app
  USING ((SELECT caretip_ctx.kind()) = 'system'
         OR ((SELECT caretip_ctx.kind()) = 'manager' AND business_id = (SELECT caretip_ctx.business_id())))
  WITH CHECK ((SELECT caretip_ctx.kind()) = 'system'
         OR ((SELECT caretip_ctx.kind()) = 'manager' AND business_id = (SELECT caretip_ctx.business_id())));

DROP POLICY IF EXISTS caretip_app_runtime ON public.support_ticket_messages;
CREATE POLICY caretip_app_t_all ON public.support_ticket_messages FOR ALL TO caretip_app
  USING ((SELECT caretip_ctx.kind()) = 'system'
         OR ((SELECT caretip_ctx.kind()) = 'manager' AND EXISTS (
               SELECT 1 FROM public.support_tickets t
               WHERE t.id = ticket_id AND t.business_id = (SELECT caretip_ctx.business_id()))))
  WITH CHECK ((SELECT caretip_ctx.kind()) = 'system'
         OR ((SELECT caretip_ctx.kind()) = 'manager' AND author_user_id = (SELECT caretip_ctx.user_id()) AND EXISTS (
               SELECT 1 FROM public.support_tickets t
               WHERE t.id = ticket_id AND t.business_id = (SELECT caretip_ctx.business_id()))));

-- Sessions belong to a user, not a business.
DROP POLICY IF EXISTS caretip_app_runtime ON public.refresh_tokens;
CREATE POLICY caretip_app_t_all ON public.refresh_tokens FOR ALL TO caretip_app
  USING ((SELECT caretip_ctx.kind()) = 'system'
         OR ((SELECT caretip_ctx.kind()) IN ('manager', 'employee') AND user_id = (SELECT caretip_ctx.user_id())))
  WITH CHECK ((SELECT caretip_ctx.kind()) = 'system'
         OR ((SELECT caretip_ctx.kind()) IN ('manager', 'employee') AND user_id = (SELECT caretip_ctx.user_id())));

-- Audit: anyone with a valid context may append (as themselves); only system reads or changes it.
DROP POLICY IF EXISTS caretip_app_runtime_select ON public.audit_logs;
DROP POLICY IF EXISTS caretip_app_runtime_insert ON public.audit_logs;
DROP POLICY IF EXISTS caretip_app_runtime_update ON public.audit_logs;
CREATE POLICY caretip_app_t_select ON public.audit_logs FOR SELECT TO caretip_app USING (
  (SELECT caretip_ctx.kind()) = 'system');
CREATE POLICY caretip_app_t_insert ON public.audit_logs FOR INSERT TO caretip_app WITH CHECK (
  (SELECT caretip_ctx.kind()) = 'system'
  OR ((SELECT caretip_ctx.kind()) IS NOT NULL AND (user_id IS NULL OR user_id = (SELECT caretip_ctx.user_id()))));
CREATE POLICY caretip_app_t_update ON public.audit_logs FOR UPDATE TO caretip_app
  USING ((SELECT caretip_ctx.kind()) = 'system') WITH CHECK ((SELECT caretip_ctx.kind()) = 'system');

COMMIT;
