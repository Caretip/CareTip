-- CareTip — runtime-role coverage check (READ-ONLY). One SELECT; changes nothing.
-- Every row returned is a problem that would break or weaken the application under caretip_app:
--   no_policy        public table with RLS on and no caretip_app policy  → caretip_app sees 0 rows (outage)
--   no_select        public table caretip_app cannot read
--   role_attribute   caretip_app gained SUPERUSER / BYPASSRLS / CREATEROLE / CREATEDB / REPLICATION
--   role_membership  caretip_app is a member of another role (inherited or SET ROLE privileges)
--   schema_create    caretip_app can create objects in public
--   audit_delete     caretip_app can DELETE or TRUNCATE audit_logs
--   owns_table       caretip_app owns a public table (could ALTER/DISABLE TRIGGER/DROP it)
-- Intended use: after every migration (deploy step) and at API start-up (refuse to start on no_policy).
SELECT problem, detail FROM (
  SELECT 'no_policy' AS problem, c.relname::text AS detail
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relrowsecurity
    AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND 'caretip_app'::regrole = ANY (p.polroles))
  UNION ALL
  SELECT 'no_select', c.relname::text
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
    AND NOT has_table_privilege('caretip_app', c.oid, 'SELECT')
  UNION ALL
  SELECT 'role_attribute', rolname::text FROM pg_roles
  WHERE rolname = 'caretip_app' AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
  UNION ALL
  SELECT 'role_membership', pg_get_userbyid(roleid)::text FROM pg_auth_members WHERE member = 'caretip_app'::regrole
  UNION ALL
  SELECT 'schema_create', 'public' WHERE has_schema_privilege('caretip_app', 'public', 'CREATE')
  UNION ALL
  SELECT 'audit_delete', 'audit_logs'
  WHERE has_table_privilege('caretip_app', 'public.audit_logs', 'DELETE')
     OR has_table_privilege('caretip_app', 'public.audit_logs', 'TRUNCATE')
  UNION ALL
  SELECT 'owns_table', c.relname::text
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relowner = 'caretip_app'::regrole
) problems
ORDER BY problem, detail;
