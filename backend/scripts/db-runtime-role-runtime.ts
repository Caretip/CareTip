/**
 * Runtime role separation + tenant-context RLS — proof of concept against a real, disposable PostgreSQL in a
 * Supabase-shaped role model (never production).
 *
 *   CARETIP_ISOLATED_POSTGRES_URL=postgresql://<superuser>@127.0.0.1:<port>/<db> npm run test:db-runtime-role
 *   (the bootstrap superuser must NOT be named `postgres`: the model demotes `postgres` to NOSUPERUSER)
 *
 * Model (2026-12-07 production evidence): `postgres` NOSUPERUSER + BYPASSRLS + CREATEROLE owns every table,
 * runs migrations and (today) the API; anon/authenticated/service_role with Supabase default privileges;
 * ensure_rls event trigger; RLS on every public table; FORCE on the 23 original tables; no policies.
 *
 * Database 1 — phase 1 (prisma/rls-poc/10_runtime_role.sql): what caretip_app can and cannot do.
 *   With CARETIP_RUNTIME_ROLE_KEEP=1 it is kept and its caretip_app URL written to
 *   CARETIP_RUNTIME_ROLE_URL_FILE, so backend suites can run AS caretip_app (synthetic local password).
 * Database 2 — phase 2 (prisma/rls-poc/20_tenant_context_poc.sql): signed, transaction-local tenant context.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pocDir = path.join(backendRoot, "prisma/rls-poc");
const superUrl = process.env.CARETIP_ISOLATED_POSTGRES_URL?.trim();
if (!superUrl || !/@(127\.0\.0\.1|localhost)[:/]/.test(superUrl)) {
  console.error("db-runtime-role: CARETIP_ISOLATED_POSTGRES_URL (loopback superuser) required");
  process.exit(1);
}
if (new URL(superUrl).username === "postgres") {
  console.error("db-runtime-role: the bootstrap superuser must not be `postgres` (it is demoted in the model)");
  process.exit(1);
}
const KEEP = process.env.CARETIP_RUNTIME_ROLE_KEEP === "1";
const PG_PW = "runtime-role-postgres-local-only";
const APP_PW = "runtime-role-app-local-only";
const stamp = Date.now().toString(36);
const urlFor = (user: string, pw: string | null, db: string) => {
  const u = new URL(superUrl);
  u.username = user;
  u.password = pw ?? "";
  u.pathname = `/${db}`;
  return u.toString();
};
const SUPER_USER = new URL(superUrl).username;

const PHASE1 = readFileSync(path.join(pocDir, "10_runtime_role.sql"), "utf8");
const PHASE2 = readFileSync(path.join(pocDir, "20_tenant_context_poc.sql"), "utf8");
const ROLLBACK = readFileSync(path.join(pocDir, "19_rollback_runtime_role.sql"), "utf8");
const COVERAGE = readFileSync(path.join(pocDir, "30_runtime_coverage_check.sql"), "utf8");
const FORCED = [
  "User", "_EmployeeTableAssignments", "announcements", "audit_logs", "businesses", "email_verification_tokens",
  "employee_activation_tokens", "employee_goals", "employee_invite_redemptions", "employee_invites", "employees",
  "locations", "notifications", "password_reset_tokens", "push_device_tokens", "refresh_tokens",
  "stripe_webhook_events", "support_ticket_messages", "support_tickets", "tip_feedback", "tips", "user_settings",
  "venue_tables",
];

let passed = 0;
const failed: string[] = [];
async function check(name: string, fn: () => Promise<unknown> | unknown) {
  try {
    await fn();
    passed++;
    console.log(`PASS ${name}`);
  } catch (err) {
    failed.push(name);
    console.log(`FAIL ${name}: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
  }
}
async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}
/** Runs `sql` in its own transaction and always rolls back; returns the error message or null. */
async function attempt(c: pg.Client, sql: string, params: unknown[] = []): Promise<string | null> {
  await c.query("BEGIN");
  try {
    await c.query(sql, params);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  } finally {
    await c.query("ROLLBACK");
  }
}
async function mustFail(c: pg.Client, sql: string, re: RegExp = /permission denied|must be owner|not allowed|violates row-level security|insufficient_privilege|append-only|must be (superuser|member)/i) {
  const err = await attempt(c, sql);
  assert.ok(err, `expected failure: ${sql}`);
  assert.match(err!, re, `${sql} → ${err}`);
}
async function mustSucceed(c: pg.Client, sql: string, params: unknown[] = []) {
  const err = await attempt(c, sql, params);
  assert.equal(err, null, `${sql} → ${err}`);
}

// ─────────────────────────────────────────────── production-shaped database
await withClient(superUrl, async (c) => {
  const ensure = async (role: string, attrs: string) =>
    c.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${role}') THEN CREATE ROLE "${role}" ${attrs}; END IF; END $$`);
  await ensure("anon", "NOLOGIN");
  await ensure("authenticated", "NOLOGIN");
  await ensure("service_role", "NOLOGIN BYPASSRLS");
  await ensure("supabase_admin", "NOLOGIN");
  await ensure("postgres", `LOGIN NOSUPERUSER BYPASSRLS CREATEROLE PASSWORD '${PG_PW}'`);
  await c.query(`ALTER ROLE postgres LOGIN NOSUPERUSER BYPASSRLS CREATEROLE PASSWORD '${PG_PW}'`);
  // A leftover caretip_app from an earlier run would make the role-creation path untested.
  const left = await c.query(`SELECT 1 FROM pg_roles WHERE rolname='caretip_app'`);
  if (left.rowCount) {
    const dbs = await c.query(`SELECT datname FROM pg_database WHERE datname LIKE 'rtrole_%'`);
    for (const r of dbs.rows) await c.query(`DROP DATABASE IF EXISTS ${r.datname} WITH (FORCE)`);
    await c.query(`DROP OWNED BY caretip_app`).catch(() => undefined);
    await c.query(`DROP ROLE caretip_app`);
  }
});

async function buildDatabase(db: string) {
  await withClient(superUrl!, (c) => c.query(`CREATE DATABASE ${db} OWNER postgres`));
  const superDb = urlFor(SUPER_USER, new URL(superUrl!).password || null, db);
  await withClient(superDb, async (c) => {
    await c.query(`GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role`);
    await c.query(`ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON TABLES TO anon, authenticated, service_role`);
    await c.query(`CREATE SCHEMA extensions`);
    await c.query(`GRANT USAGE ON SCHEMA extensions TO postgres, anon, authenticated, service_role`);
    await c.query(`CREATE EXTENSION pgcrypto WITH SCHEMA extensions`);
    await c.query(`CREATE FUNCTION public.rls_auto_enable() RETURNS event_trigger LANGUAGE plpgsql AS $f$
      DECLARE obj record;
      BEGIN
        FOR obj IN SELECT * FROM pg_event_trigger_ddl_commands()
                   WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO') AND object_type = 'table'
                     AND schema_name = 'public'
        LOOP
          EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', obj.object_identity);
        END LOOP;
      END $f$`);
    await c.query(`CREATE EVENT TRIGGER ensure_rls ON ddl_command_end EXECUTE FUNCTION public.rls_auto_enable()`);
  });
  const pgUrl = urlFor("postgres", PG_PW, db);
  const mig = spawnSync(process.execPath, [path.join(backendRoot, "node_modules/prisma/build/index.js"), "migrate", "deploy"], {
    cwd: backendRoot,
    env: { ...process.env, DATABASE_URL: pgUrl, DIRECT_URL: pgUrl },
    encoding: "utf8",
  });
  if (mig.status !== 0) throw new Error(`migrate deploy failed: ${(mig.stderr || mig.stdout).slice(-600)}`);
  await withClient(pgUrl, async (c) => {
    for (const t of FORCED) await c.query(`ALTER TABLE public."${t}" FORCE ROW LEVEL SECURITY`);
  });
  return { pgUrl, superDb };
}

/** Synthetic tenants A and B, written by the owner (as migrations/seed would). */
async function seed(pgUrl: string) {
  return withClient(pgUrl, async (c) => {
    const id = (p: string) => `${p}${randomBytes(8).toString("hex")}`;
    const out: Record<string, Record<string, string>> = {};
    for (const T of ["A", "B"]) {
      const mgr = id("u"), emp1u = id("u"), emp2u = id("u"), biz = id("b"), e1 = id("e"), e2 = id("e"), tip1 = id("t"), tip2 = id("t"), tk = id("k"), msg = id("m"), rt = id("r");
      for (const [u, role] of [[mgr, "MANAGER"], [emp1u, "EMPLOYEE"], [emp2u, "EMPLOYEE"]] as const) {
        await c.query(`INSERT INTO "User"(id, email, role, email_verified, updated_at) VALUES ($1, $2, $3, true, now())`, [u, `${u}@rt.invalid`, role]);
      }
      await c.query(`INSERT INTO businesses(id, name, slug, user_id) VALUES ($1, $2, $3, $4)`, [biz, `Tenant ${T}`, `t-${biz}`, mgr]);
      for (const [e, u] of [[e1, emp1u], [e2, emp2u]]) {
        await c.query(`INSERT INTO employees(id, name, job_title, business_id, user_id, slug) VALUES ($1, $2, 'Server', $3, $4, $5)`, [e, `Emp ${e}`, biz, u, `s-${e}`]);
      }
      await c.query(`INSERT INTO tips(id, amount, status, business_id, employee_id) VALUES ($1, 10, 'success', $2, $3), ($4, 20, 'success', $2, $5)`, [tip1, biz, e1, tip2, e2]);
      await c.query(`INSERT INTO support_tickets(id, ticket_number, business_id, subject, category, updated_at) VALUES ($1, $2, $3, 's', 'general', now())`, [tk, `T-${tk}`, biz]);
      await c.query(`INSERT INTO support_ticket_messages(id, ticket_id, author_user_id, author_role, body) VALUES ($1, $2, $3, 'business', 'hello')`, [msg, tk, mgr]);
      await c.query(`INSERT INTO refresh_tokens(id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`, [rt, mgr, id("h")]);
      await c.query(`INSERT INTO audit_logs(id, user_id, action, metadata) VALUES ($1, $2, 'seed', '{}')`, [id("a"), mgr]);
      out[T] = { mgr, emp1u, emp2u, biz, e1, e2, tip1, tip2, tk, msg, rt };
    }
    return out;
  });
}

async function applyPhase1(pgUrl: string, superDb: string) {
  const r = await withClient(pgUrl, async (c) => {
    try {
      await c.query(PHASE1);
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  });
  if (r) throw new Error(`phase 1 failed: ${r}`);
  // Cut-over step (owner, from a secret store): enable login with a password.
  await withClient(pgUrl, (c) => c.query(`ALTER ROLE caretip_app LOGIN PASSWORD '${APP_PW}'`));
  return superDb;
}

// ═════════════════════════════════════════ DATABASE 1 — phase 1
const DB1 = `rtrole_p1_${stamp}`;
const db1 = await buildDatabase(DB1);
const t1 = await seed(db1.pgUrl);
await applyPhase1(db1.pgUrl, db1.superDb);
const app1 = urlFor("caretip_app", APP_PW, DB1);

console.log("— phase 1: role shape");
await check("caretip_app: not superuser, no BYPASSRLS/CREATEROLE/CREATEDB/REPLICATION, member of no role, owns nothing", () =>
  withClient(db1.superDb, async (c) => {
    const r = (await c.query(`SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolinherit FROM pg_roles WHERE rolname='caretip_app'`)).rows[0];
    assert.deepEqual(r, { rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolinherit: false });
    assert.equal((await c.query(`SELECT 1 FROM pg_auth_members WHERE member='caretip_app'::regrole`)).rowCount, 0);
    assert.equal((await c.query(`SELECT 1 FROM pg_class WHERE relowner='caretip_app'::regrole`)).rowCount, 0);
  }));
await check("coverage check is clean: every table has a caretip_app policy and SELECT; no escalation paths", () =>
  withClient(db1.pgUrl, async (c) => assert.deepEqual((await c.query(COVERAGE)).rows, [])));
await check("phase 1 is idempotent (second run passes, same state)", () =>
  withClient(db1.pgUrl, async (c) => {
    await c.query(PHASE1);
    assert.deepEqual((await c.query(COVERAGE)).rows, []);
  }));

console.log("— phase 1: the application's legitimate operations still work as caretip_app");
await withClient(app1, async (c) => {
  await check("reads across tenants (phase 1 keeps today's model: Express decides which rows)", async () => {
    assert.equal((await c.query(`SELECT count(*)::int n FROM tips WHERE business_id = ANY($1)`, [[t1.A.biz, t1.B.biz]])).rows[0].n, 4);
  });
  await check("insert/update/delete where the code does (refresh token rotation, notifications)", async () => {
    await mustSucceed(c, `UPDATE refresh_tokens SET revoked_at = now() WHERE id = $1`, [t1.A.rt]);
    await mustSucceed(c, `DELETE FROM refresh_tokens WHERE id = $1`, [t1.A.rt]);
    await mustSucceed(c, `INSERT INTO notifications(id, user_id, type, title, message) VALUES ('n1', $1, 'x', 't', 'm')`, [t1.A.mgr]);
  });
  await check("webhook/job primitives: advisory xact lock, SELECT … FOR UPDATE, FOR UPDATE SKIP LOCKED, SET TRANSACTION READ ONLY", async () => {
    await mustSucceed(c, `SELECT pg_advisory_xact_lock(hashtext('stripe_webhook:evt_1'))`);
    await mustSucceed(c, `SELECT id FROM tips WHERE id = $1 FOR UPDATE`, [t1.A.tip1]);
    await mustSucceed(c, `SELECT id FROM notification_email_deliveries LIMIT 5 FOR UPDATE SKIP LOCKED`);
    const err = await (async () => {
      await c.query("BEGIN");
      try {
        await c.query("SET TRANSACTION READ ONLY");
        await c.query("SELECT count(*) FROM tips");
        return null;
      } catch (e) {
        return String(e);
      } finally {
        await c.query("ROLLBACK");
      }
    })();
    assert.equal(err, null);
  });
  await check("reads _prisma_migrations (notification worker check), cannot write it", async () => {
    await mustSucceed(c, `SELECT finished_at FROM _prisma_migrations LIMIT 1`);
    await mustFail(c, `DELETE FROM _prisma_migrations`);
    await mustFail(c, `UPDATE _prisma_migrations SET finished_at = now()`);
  });
  await check("audit: append works; author detach (GDPR) and metadata scrub (retention, with caretip.audit_maintenance) work", async () => {
    await mustSucceed(c, `INSERT INTO audit_logs(id, user_id, action, metadata) VALUES ('al1', $1, 'x', '{"a":1}')`, [t1.A.mgr]);
    await mustSucceed(c, `UPDATE audit_logs SET user_id = NULL WHERE user_id = $1`, [t1.B.mgr]);
    await c.query("BEGIN");
    try {
      await c.query(`SELECT set_config('caretip.audit_maintenance', 'scrub', true)`);
      await c.query(`UPDATE audit_logs SET metadata = '{}' WHERE user_id = $1`, [t1.A.mgr]);
    } finally {
      await c.query("ROLLBACK");
    }
  });
  await check("deleting a parent cascades to child tables the role itself cannot delete from (FK actions run as owner)", async () => {
    // User → employees.user_id is SET NULL / refresh_tokens CASCADE etc.: delete a fresh user with a session row.
    await c.query("BEGIN");
    try {
      await c.query(`INSERT INTO "User"(id, email, role, updated_at) VALUES ('ux', 'ux@rt.invalid', 'MANAGER', now())`);
      await c.query(`INSERT INTO audit_logs(id, user_id, action) VALUES ('alx', 'ux', 'x')`);
      await c.query(`DELETE FROM "User" WHERE id = 'ux'`);
      const r = await c.query(`SELECT user_id FROM audit_logs WHERE id = 'alx'`);
      assert.equal(r.rows[0].user_id, null, "audit author detached by FK SET NULL");
    } finally {
      await c.query("ROLLBACK");
    }
  });
});

console.log("— phase 1: what the runtime role can no longer do (each was possible as postgres)");
await withClient(app1, async (c) => {
  await check("cannot delete financial / ledger / dispute / payout rows", async () => {
    for (const t of ["tips", "tip_refunds", "stripe_disputes", "stripe_dispute_recovery_attempts", "employee_tip_payables", "stripe_connect_payouts", "employee_stripe_payouts", "payment_discrepancies", "physical_qr_orders"]) {
      await mustFail(c, `DELETE FROM ${t}`);
    }
  });
  await check("cannot delete, rewrite or truncate audit history", async () => {
    await mustFail(c, `DELETE FROM audit_logs`);
    await mustFail(c, `UPDATE audit_logs SET action = 'forged'`);
    await mustFail(c, `UPDATE audit_logs SET created_at = now()`);
    await mustFail(c, `TRUNCATE audit_logs`);
  });
  await check("cannot disable or drop the audit trigger, or use session_replication_role", async () => {
    await mustFail(c, `ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_append_only_row`);
    await mustFail(c, `DROP TRIGGER audit_logs_append_only_row ON audit_logs`);
    await mustFail(c, `DROP FUNCTION caretip_audit_logs_append_only() CASCADE`);
    await mustFail(c, `SET session_replication_role = replica`);
  });
  await check("cannot change RLS, policies, ownership or grants", async () => {
    await mustFail(c, `ALTER TABLE tips DISABLE ROW LEVEL SECURITY`);
    await mustFail(c, `ALTER TABLE tips NO FORCE ROW LEVEL SECURITY`);
    await mustFail(c, `DROP POLICY caretip_app_runtime ON tips`);
    await mustFail(c, `CREATE POLICY x ON tips FOR SELECT TO anon USING (true)`);
    await mustFail(c, `ALTER TABLE tips OWNER TO caretip_app`);
    // Without GRANT OPTION, PostgreSQL answers GRANT with a WARNING ("no privileges were granted"), not an
    // error — so check the effect: nothing was granted.
    await c.query("BEGIN");
    try {
      await c.query(`GRANT SELECT, DELETE ON tips TO anon`);
      await c.query(`GRANT ALL ON audit_logs TO anon`);
      const r = await c.query(`SELECT has_table_privilege('anon', 'public.tips', 'SELECT') s, has_table_privilege('anon', 'public.tips', 'DELETE') d,
                                      has_table_privilege('anon', 'public.audit_logs', 'DELETE') a`);
      assert.deepEqual(r.rows[0], { s: false, d: false, a: false });
    } finally {
      await c.query("ROLLBACK");
    }
  });
  await check("cannot run DDL: create/alter/drop tables, create functions in public", async () => {
    await mustFail(c, `CREATE TABLE public.x (id int)`);
    await mustFail(c, `ALTER TABLE tips ADD COLUMN x int`);
    await mustFail(c, `DROP TABLE support_ticket_messages`);
    await mustFail(c, `CREATE FUNCTION public.f() RETURNS int LANGUAGE sql AS 'SELECT 1'`);
    await mustFail(c, `TRUNCATE tips`);
  });
  await check("cannot become or create a privileged role", async () => {
    await mustFail(c, `SET ROLE postgres`);
    await mustFail(c, `SET SESSION AUTHORIZATION postgres`);
    await mustFail(c, `ALTER ROLE caretip_app BYPASSRLS`);
    await mustFail(c, `CREATE ROLE x LOGIN`);
  });
});

console.log("— phase 1: migrations add tables → the coverage guard catches a table without a runtime policy");
await check("a new table from a migration gets DML grants (default privileges) but no policy: caretip_app sees nothing and the guard reports it", async () => {
  await withClient(db1.pgUrl, (c) => c.query(`CREATE TABLE public.new_feature (id text PRIMARY KEY)`));
  await withClient(db1.pgUrl, (c) => c.query(`INSERT INTO public.new_feature VALUES ('x')`));
  await withClient(app1, async (c) => {
    assert.equal((await c.query(`SELECT count(*)::int n FROM new_feature`)).rows[0].n, 0, "RLS on (ensure_rls), no policy → 0 rows");
    await mustFail(c, `INSERT INTO new_feature VALUES ('y')`);
    await mustFail(c, `DELETE FROM new_feature`);
  });
  const rows = await withClient(db1.pgUrl, async (c) => (await c.query(COVERAGE)).rows);
  assert.deepEqual(rows, [{ problem: "no_policy", detail: "new_feature" }]);
  // The migration convention: every CREATE TABLE ships its runtime policy in the same migration.
  await withClient(db1.pgUrl, async (c) => {
    await c.query(`CREATE POLICY caretip_app_runtime ON public.new_feature FOR ALL TO caretip_app USING (true) WITH CHECK (true)`);
    assert.deepEqual((await c.query(COVERAGE)).rows, []);
    await c.query(`DROP TABLE public.new_feature`);
  });
});

console.log("— phase 1: rollback");
await check("rollback refuses while caretip_app is connected; the owner (postgres) keeps working throughout", async () => {
  const held = new pg.Client({ connectionString: app1 });
  await held.connect();
  try {
    const err = await withClient(db1.pgUrl, async (c) => attempt(c, ROLLBACK));
    assert.match(err ?? "", /still has open connections/);
    // postgres (BYPASSRLS) is unaffected by caretip_app's policies: today's configuration still works.
    await withClient(db1.pgUrl, async (c) => assert.equal((await c.query(`SELECT count(*)::int n FROM tips`)).rows[0].n, 4));
  } finally {
    await held.end();
  }
});

// ═════════════════════════════════════════ DATABASE 2 — phase 2 (tenant context)
const DB2 = `rtrole_p2_${stamp}`;
const db2 = await buildDatabase(DB2);
const t2 = await seed(db2.pgUrl);
await applyPhase1(db2.pgUrl, db2.superDb);
await withClient(db2.pgUrl, async (c) => {
  await c.query(PHASE2);
});
const KEY = randomBytes(32);
await withClient(db2.pgUrl, (c) => c.query(`INSERT INTO caretip_private.context_key(id, key) VALUES (1, $1)`, [KEY]));
const app2 = urlFor("caretip_app", APP_PW, DB2);

type Claims = { k: string; u?: string; b?: string; e?: string; exp?: number };
const sign = (claims: Claims, key: Buffer = KEY) => {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 60, ...claims })).toString("base64");
  return `${payload}.${createHmac("sha256", key).update(payload, "utf8").digest("hex")}`;
};
/** Runs fn inside one transaction with the context set transaction-locally, then rolls back. */
async function inCtx<T>(c: pg.Client, token: string | null, fn: () => Promise<T>): Promise<T> {
  await c.query("BEGIN");
  try {
    if (token !== null) await c.query(`SELECT set_config('caretip.ctx', $1, true)`, [token]);
    return await fn();
  } finally {
    await c.query("ROLLBACK");
  }
}
const ids = async (c: pg.Client, sql: string, params: unknown[] = []) => (await c.query(sql, params)).rows.map((r) => String(r.id)).sort();
const count = async (c: pg.Client, sql: string, params: unknown[] = []) => (await c.query(sql, params)).rowCount ?? 0;
const errOf = async (c: pg.Client, sql: string, params: unknown[] = []) => {
  await c.query("SAVEPOINT s");
  try {
    await c.query(sql, params);
    await c.query("RELEASE SAVEPOINT s");
    return null;
  } catch (e) {
    await c.query("ROLLBACK TO SAVEPOINT s");
    return e instanceof Error ? e.message : String(e);
  }
};
const { A, B } = t2;
const mgrA = () => sign({ k: "manager", u: A.mgr, b: A.biz });
const empA1 = () => sign({ k: "employee", u: A.emp1u, b: A.biz, e: A.e1 });
const sys = () => sign({ k: "system" });
const pub = () => sign({ k: "public" });

console.log("— phase 2: tenant isolation (Business A vs Business B)");
await withClient(app2, async (c) => {
  await check("manager A reads only A: business, employees, tips, tickets, messages, own sessions", () =>
    inCtx(c, mgrA(), async () => {
      assert.deepEqual(await ids(c, `SELECT id FROM businesses`), [A.biz]);
      assert.deepEqual(await ids(c, `SELECT id FROM employees`), [A.e1, A.e2].sort());
      assert.deepEqual(await ids(c, `SELECT id FROM tips`), [A.tip1, A.tip2].sort());
      assert.deepEqual(await ids(c, `SELECT id FROM support_tickets`), [A.tk]);
      assert.deepEqual(await ids(c, `SELECT id FROM support_ticket_messages`), [A.msg]);
      assert.deepEqual(await ids(c, `SELECT id FROM refresh_tokens`), [A.rt]);
    }));
  await check("manager A addressing B by id (IDOR) gets nothing", () =>
    inCtx(c, mgrA(), async () => {
      assert.equal(await count(c, `SELECT 1 FROM businesses WHERE id = $1`, [B.biz]), 0);
      assert.equal(await count(c, `SELECT 1 FROM tips WHERE business_id = $1`, [B.biz]), 0);
      assert.equal(await count(c, `SELECT 1 FROM support_ticket_messages WHERE ticket_id = $1`, [B.tk]), 0);
    }));
  await check("manager A cannot modify B: updates hit 0 rows", () =>
    inCtx(c, mgrA(), async () => {
      assert.equal(await count(c, `UPDATE businesses SET name = 'pwned' WHERE id = $1`, [B.biz]), 0);
      assert.equal(await count(c, `UPDATE employees SET name = 'pwned' WHERE id = $1`, [B.e1]), 0);
      assert.equal(await count(c, `UPDATE support_tickets SET subject = 'pwned' WHERE id = $1`, [B.tk]), 0);
    }));
  await check("manager A cannot delete B (or any business): 0 rows", () =>
    inCtx(c, mgrA(), async () => {
      assert.equal(await count(c, `DELETE FROM businesses WHERE id = $1`, [B.biz]), 0);
      assert.equal(await count(c, `DELETE FROM refresh_tokens WHERE id = $1`, [B.rt]), 0);
    }));
  await check("manager A cannot plant rows in B or move A's rows into B (WITH CHECK)", () =>
    inCtx(c, mgrA(), async () => {
      assert.match((await errOf(c, `INSERT INTO employees(id, name, job_title, business_id, slug) VALUES ('ex', 'x', 'x', $1, 'sx')`, [B.biz])) ?? "", /row-level security/);
      assert.match((await errOf(c, `UPDATE employees SET business_id = $1 WHERE id = $2`, [B.biz, A.e1])) ?? "", /row-level security/);
      assert.match((await errOf(c, `INSERT INTO support_ticket_messages(id, ticket_id, author_user_id, author_role, body) VALUES ('mx', $1, $2, 'business', 'x')`, [B.tk, A.mgr])) ?? "", /row-level security/);
    }));
  await check("tips are written only by system context (webhooks/jobs); managers and employees cannot insert or change them", () =>
    inCtx(c, mgrA(), async () => {
      assert.match((await errOf(c, `INSERT INTO tips(id, amount, status, business_id) VALUES ('tx', 1, 'success', $1)`, [A.biz])) ?? "", /row-level security/);
      assert.equal(await count(c, `UPDATE tips SET amount = 999 WHERE id = $1`, [A.tip1]), 0);
    }));
});

console.log("— phase 2: employees");
await withClient(app2, async (c) => {
  await check("employee A1 sees only their own tips, not colleague A2's", () =>
    inCtx(c, empA1(), async () => assert.deepEqual(await ids(c, `SELECT id FROM tips`), [A.tip1])));
  await check("employee A1 can update their own profile only, never a colleague's, never move business", () =>
    inCtx(c, empA1(), async () => {
      assert.equal(await count(c, `UPDATE employees SET bio = 'me' WHERE id = $1`, [A.e1]), 1);
      assert.equal(await count(c, `UPDATE employees SET bio = 'x' WHERE id = $1`, [A.e2]), 0);
      assert.match((await errOf(c, `UPDATE employees SET business_id = $1 WHERE id = $2`, [B.biz, A.e1])) ?? "", /row-level security/);
    }));
  await check("employee A1 cannot read support tickets, audit history or another user's sessions", () =>
    inCtx(c, empA1(), async () => {
      assert.equal(await count(c, `SELECT 1 FROM support_tickets`), 0);
      assert.equal(await count(c, `SELECT 1 FROM audit_logs`), 0);
      assert.equal(await count(c, `SELECT 1 FROM refresh_tokens`), 0);
    }));
});

console.log("— phase 2: public QR, system paths, audit");
await withClient(app2, async (c) => {
  await check("public (QR) context: active businesses and active staff only; no tips, tickets, sessions, audit", () =>
    inCtx(c, pub(), async () => {
      assert.deepEqual(await ids(c, `SELECT id FROM businesses`), [A.biz, B.biz].sort());
      assert.equal(await count(c, `SELECT 1 FROM employees`), 4);
      for (const t of ["tips", "support_tickets", "refresh_tokens", "audit_logs"]) assert.equal(await count(c, `SELECT 1 FROM ${t}`), 0, t);
      assert.equal(await count(c, `UPDATE businesses SET name = 'x'`), 0);
    }));
  await check("public context hides a deactivated employee", () =>
    withClient(db2.pgUrl, async (o) => {
      await o.query(`UPDATE employees SET is_active = false WHERE id = $1`, [A.e2]);
      try {
        await inCtx(c, pub(), async () => assert.equal(await count(c, `SELECT 1 FROM employees WHERE id = $1`, [A.e2]), 0));
      } finally {
        await o.query(`UPDATE employees SET is_active = true WHERE id = $1`, [A.e2]);
      }
    }));
  await check("system context (Stripe webhook / job / platform admin) reads all tenants and writes tips", () =>
    inCtx(c, sys(), async () => {
      assert.equal(await count(c, `SELECT 1 FROM tips`), 4);
      assert.equal(await errOf(c, `INSERT INTO tips(id, amount, status, business_id) VALUES ('tw', 5, 'success', $1)`, [B.biz]), null);
      assert.equal(await count(c, `SELECT 1 FROM audit_logs`), 2);
    }));
  await check("audit: a tenant can append as itself, not as someone else; cannot read, rewrite or delete", () =>
    inCtx(c, mgrA(), async () => {
      assert.equal(await errOf(c, `INSERT INTO audit_logs(id, user_id, action) VALUES ('a1', $1, 'x')`, [A.mgr]), null);
      assert.match((await errOf(c, `INSERT INTO audit_logs(id, user_id, action) VALUES ('a2', $1, 'x')`, [B.mgr])) ?? "", /row-level security/);
      assert.equal(await count(c, `SELECT 1 FROM audit_logs`), 0);
      assert.match((await errOf(c, `DELETE FROM audit_logs`)) ?? "", /permission denied/);
    }));
});

console.log("— phase 2: missing, forged and leaked context");
await withClient(app2, async (c) => {
  await check("missing context fails safe: no rows, no writes", () =>
    inCtx(c, null, async () => {
      for (const t of ["businesses", "employees", "tips", "support_tickets", "refresh_tokens", "audit_logs"]) assert.equal(await count(c, `SELECT 1 FROM ${t}`), 0, t);
      assert.match((await errOf(c, `INSERT INTO audit_logs(id, action) VALUES ('a3', 'x')`)) ?? "", /row-level security/);
    }));
  await check("forged context is ignored: unsigned, wrong key, tampered claims, expired, unknown kind", async () => {
    const good = sys();
    const [payload, sig] = good.split(".");
    const tampered = Buffer.from(JSON.stringify({ k: "system", exp: Math.floor(Date.now() / 1000) + 60, x: 1 })).toString("base64");
    const forged = [
      Buffer.from(JSON.stringify({ k: "system", exp: 9e9 })).toString("base64"),
      `${payload}.${"0".repeat(64)}`,
      sign({ k: "system" }, randomBytes(32)),
      `${tampered}.${sig}`,
      sign({ k: "system", exp: Math.floor(Date.now() / 1000) - 1 }),
      sign({ k: "admin" }),
      `{"k":"system"}`,
    ];
    for (const token of forged) {
      await inCtx(c, token, async () => assert.equal(await count(c, `SELECT 1 FROM tips`), 0, `token ${token.slice(0, 24)}… was accepted`));
    }
  });
  await check("a tenant id from the client cannot widen access: manager A's context with B's business id needs a signature only the API makes", () =>
    inCtx(c, mgrA(), async () => {
      // An injected statement can overwrite the setting, but without the key the context becomes invalid → nothing.
      await c.query(`SELECT set_config('caretip.ctx', $1, true)`, [Buffer.from(JSON.stringify({ k: "manager", u: A.mgr, b: B.biz, exp: 9e9 })).toString("base64") + ".00"]);
      assert.equal(await count(c, `SELECT 1 FROM tips`), 0);
    }));
  await check("the key and the verifier are out of the runtime role's reach", async () => {
    await mustFail(c, `SELECT key FROM caretip_private.context_key`);
    await mustFail(c, `CREATE OR REPLACE FUNCTION caretip_ctx.claims() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{"k":"system"}'::jsonb $$`);
    await mustFail(c, `CREATE FUNCTION caretip_ctx.x() RETURNS int LANGUAGE sql AS 'SELECT 1'`);
    await mustFail(c, `DROP POLICY caretip_app_t_select ON tips`);
  });
  await check("pooling: a transaction-local context ends at COMMIT — the next transaction on the same connection sees nothing", async () => {
    await c.query("BEGIN");
    await c.query(`SELECT set_config('caretip.ctx', $1, true)`, [mgrA()]);
    assert.equal(await count(c, `SELECT 1 FROM tips`), 2);
    await c.query("COMMIT");
    await c.query("BEGIN");
    try {
      assert.equal(await count(c, `SELECT 1 FROM tips`), 0, "context leaked into the next transaction");
    } finally {
      await c.query("ROLLBACK");
    }
  });
  await check("negative control: a SESSION-level context WOULD leak to the next pooled transaction (why only set_config(…, true) is allowed)", async () => {
    await c.query(`SELECT set_config('caretip.ctx', $1, false)`, [mgrA()]);
    await c.query("BEGIN");
    try {
      assert.equal(await count(c, `SELECT 1 FROM tips`), 2, "session-level setting persisted (expected)");
    } finally {
      await c.query("ROLLBACK");
      await c.query(`RESET caretip.ctx`);
    }
  });
  await check("a context expires: a captured token stops working after its exp", () =>
    inCtx(c, sign({ k: "manager", u: A.mgr, b: A.biz, exp: Math.floor(Date.now() / 1000) - 5 }), async () =>
      assert.equal(await count(c, `SELECT 1 FROM tips`), 0)));
});

// ─────────────────────────────────────────────── teardown / keep
await withClient(superUrl, (c) => c.query(`DROP DATABASE IF EXISTS ${DB2} WITH (FORCE)`));
if (KEEP) {
  const file = process.env.CARETIP_RUNTIME_ROLE_URL_FILE?.trim();
  if (file) writeFileSync(file, app1, "utf8");
  console.log(`kept ${DB1} for suite runs as caretip_app${file ? ` (URL written to the given file)` : ""}`);
} else {
  await withClient(superUrl, (c) => c.query(`DROP DATABASE IF EXISTS ${DB1} WITH (FORCE)`));
}
console.log(failed.length ? `\ndb-runtime-role: ${failed.length} failed, ${passed} passed` : `\ndb-runtime-role: ok (${passed} checks)`);
process.exit(failed.length ? 1 : 0);
