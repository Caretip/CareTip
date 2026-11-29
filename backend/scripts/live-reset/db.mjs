/** Connection, target identity, schema fingerprint and catalog helpers. Nothing here writes. */
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { TABLES } from "./tablePlan.mjs";

export const URL_ENV = "CARETIP_RESET_DATABASE_URL";
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export class Refuse extends Error {}
export const refuse = (m) => { throw new Refuse(m); };
export const sha = (v) => createHash("sha256").update(typeof v === "string" || Buffer.isBuffer(v) ? v : JSON.stringify(v)).digest("hex");
export const q = (id) => `"${id.replace(/"/g, '""')}"`;
export const lit = (v) => (typeof v === "string" && ID.test(v) ? `'${v}'` : refuse(`Invalid id in approvals: ${JSON.stringify(v)}`));
export const list = (ids) => (ids.length ? ids.map(lit).join(",") : "NULL");
export const rows = async (c, sql, p) => (await c.query(sql, p)).rows;
export const num = async (c, sql, p) => Number((await c.query(sql, p)).rows[0].n);
export const isLoopback = (h) => ["127.0.0.1", "localhost", "::1", "[::1]"].includes(h);

export function args(argv, spec) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i].replace(/^--/, "");
    if (!argv[i].startsWith("--") || !Object.hasOwn(spec, name)) refuse(`Unknown argument ${argv[i]}`);
    if (Object.hasOwn(out, name)) refuse(`Duplicate argument ${argv[i]}`);
    if (spec[name] === "flag") { out[name] = true; continue; }
    const v = argv[(i += 1)];
    if (!v || v.startsWith("--")) refuse(`--${name} needs a value`);
    out[name] = v;
  }
  return out;
}

/** Approvals, reports and archives hold personal data: never inside the (public) repository. */
export function outsideRepo(path, what) {
  let probe = resolve(path);
  const tail = [];
  while (!existsSync(probe)) {
    tail.unshift(probe.split(sep).pop());
    const up = dirname(probe);
    if (up === probe) refuse(`${what}: path does not exist`);
    probe = up;
  }
  const full = resolve(realpathSync(probe), ...tail);
  const root = realpathSync(repoRoot);
  const inside = `${full}${sep}`.toLowerCase().startsWith(`${root}${sep}`.toLowerCase());
  if (inside) refuse(`${what} must be outside the repository`);
  return full;
}

/** Only the named variable is read: never DATABASE_URL and never a .env file. */
export function target(env = process.env, name = URL_ENV) {
  const raw = env[name]?.trim();
  if (!raw) refuse(`Set ${name} (DATABASE_URL and .env files are ignored on purpose)`);
  let u;
  try { u = new URL(raw); } catch { refuse(`${name} is not a valid URL`); }
  if (!/^postgres(ql)?:$/.test(u.protocol)) refuse(`${name} must be a postgresql:// URL`);
  for (const k of u.searchParams.keys()) if (k !== "sslmode") refuse(`URL parameter "${k}" is not allowed: it could redirect the connection`);
  const t = { host: u.hostname, port: u.port || "5432", database: decodeURIComponent(u.pathname.slice(1)), user: decodeURIComponent(u.username) };
  if (!t.host || !t.database || !t.user) refuse(`${name} must name host, database and user`);
  if (t.port === "6543") refuse("Port 6543 is the transaction pooler; use the session pooler on 5432");
  // TLS is always verified for remote hosts, whatever sslmode says.
  const ssl = isLoopback(t.host) ? false : { rejectUnauthorized: true, ...(env.CARETIP_RESET_CA_FILE ? { ca: readFileSync(env.CARETIP_RESET_CA_FILE, "utf8") } : {}) };
  return { ...t, config: { host: t.host.replace(/^\[|\]$/g, ""), port: Number(t.port), database: t.database, user: t.user, password: decodeURIComponent(u.password), ssl } };
}

export async function connect(tgt, readOnly) {
  const client = new pg.Client({ ...tgt.config, connectionTimeoutMillis: 15000, application_name: "caretip-live-reset" });
  // A dropped connection surfaces as a failed query, so the report is still written.
  client.on("error", () => undefined);
  await client.connect();
  await client.query("SET search_path = public, pg_catalog");
  await client.query("SET timezone = 'UTC'");
  await client.query("SET statement_timeout = '10min'");
  await client.query("SET lock_timeout = '10s'");
  if (readOnly) await client.query("SET default_transaction_read_only = on");
  return client;
}

/** Migration row ids are random per database, so this hash identifies the database contents. */
export async function identity(c, tgt) {
  const [r] = await rows(c, `SELECT current_database() AS database, current_user AS "user", current_setting('server_version_num') AS version`);
  const mig = await rows(c, `SELECT id, checksum, migration_name, finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled_back FROM _prisma_migrations ORDER BY id`);
  return { host: tgt.host, port: tgt.port, database: r.database, user: r.user, loginUser: tgt.user, serverVersion: r.version, migrations: mig.length, contentFingerprint: sha(mig) };
}

const PUB = "JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'";
const SCHEMA_SQL = {
  tables: `SELECT c.relname, c.relkind::text, c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner) o FROM pg_class c ${PUB} AND c.relkind IN ('r','p','v','m','S') ORDER BY 1`,
  columns: `SELECT c.relname, a.attnum, a.attname, format_type(a.atttypid,a.atttypmod) ty, a.attnotnull, pg_get_expr(d.adbin,d.adrelid) def FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum ${PUB} AND c.relkind IN ('r','p') AND a.attnum>0 AND NOT a.attisdropped ORDER BY 1,2`,
  constraints: `SELECT conrelid::regclass::text tbl, conname, convalidated, pg_get_constraintdef(oid) def FROM pg_constraint WHERE connamespace='public'::regnamespace ORDER BY 1,2`,
  indexes: `SELECT c.relname, x.indisvalid, pg_get_indexdef(x.indexrelid) def FROM pg_class c JOIN pg_index x ON x.indexrelid=c.oid ${PUB} ORDER BY 1`,
  triggers: `SELECT t.tgrelid::regclass::text tbl, t.tgname, t.tgenabled::text, pg_get_triggerdef(t.oid) def FROM pg_class c JOIN pg_trigger t ON t.tgrelid=c.oid ${PUB} AND NOT t.tgisinternal ORDER BY 1,2`,
  policies: `SELECT schemaname, tablename, policyname, permissive, roles::text, cmd, qual, with_check FROM pg_policies WHERE schemaname='public' ORDER BY 2,3`,
  functions: `SELECT p.oid::regprocedure::text sig, md5(p.prosrc) body, p.prosecdef, p.proacl::text acl FROM pg_proc p WHERE p.pronamespace='public'::regnamespace ORDER BY 1`,
  enums: `SELECT t.typname, e.enumlabel, e.enumsortorder FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid ORDER BY 1,3`,
  privileges: `SELECT c.relname, c.relacl::text acl FROM pg_class c ${PUB} AND c.relkind IN ('r','p','v','m','S') ORDER BY 1`,
  columnPrivileges: `SELECT c.relname, a.attname, a.attacl::text acl FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid ${PUB} AND a.attacl IS NOT NULL ORDER BY 1,2`,
  schemaPrivileges: `SELECT nspname, nspacl::text acl FROM pg_namespace WHERE nspname='public'`,
  defaultPrivileges: `SELECT pg_get_userbyid(defaclrole) r, defaclnamespace::text ns, defaclobjtype::text ty, defaclacl::text acl FROM pg_default_acl ORDER BY 1,2,3`,
  roles: `SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolbypassrls FROM pg_roles ORDER BY 1`,
  memberships: `SELECT pg_get_userbyid(roleid) r, pg_get_userbyid(member) m, admin_option FROM pg_auth_members ORDER BY 1,2,3`,
  eventTriggers: `SELECT evtname, evtevent, evtenabled::text en, evtfoid::regproc::text f FROM pg_event_trigger ORDER BY 1`,
  extensions: `SELECT extname, extversion FROM pg_extension ORDER BY 1`,
  migrations: `SELECT id, checksum, migration_name, finished_at::text, rolled_back_at::text, applied_steps_count FROM _prisma_migrations ORDER BY id`,
};

export async function schemaFingerprint(c) {
  const sections = {};
  for (const [k, sql] of Object.entries(SCHEMA_SQL)) sections[k] = sha(await rows(c, sql));
  return { sections, all: sha(sections) };
}

export async function catalog(c) {
  const tables = (await rows(c, `SELECT c.relname n FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace WHERE s.nspname='public' AND c.relkind IN ('r','p') ORDER BY 1`)).map((r) => r.n);
  const cols = (key, rel) => `(SELECT array_agg(a.attname::text ORDER BY u.o) FROM unnest(k.${key}) WITH ORDINALITY u(n,o) JOIN pg_attribute a ON a.attrelid=k.${rel} AND a.attnum=u.n)`;
  const fks = await rows(c, `SELECT k.conname, ch.relname child, pa.relname parent, k.confdeltype::text del, ${cols("conkey", "conrelid")} child_cols, ${cols("confkey", "confrelid")} parent_cols
    FROM pg_constraint k JOIN pg_class ch ON ch.oid=k.conrelid JOIN pg_class pa ON pa.oid=k.confrelid
    WHERE k.contype='f' AND ch.relnamespace='public'::regnamespace ORDER BY 2,1`);
  const outside = await rows(c, `SELECT k.conname FROM pg_constraint k JOIN pg_class ch ON ch.oid=k.conrelid JOIN pg_class pa ON pa.oid=k.confrelid WHERE k.contype='f' AND pa.relnamespace='public'::regnamespace AND ch.relnamespace<>'public'::regnamespace`);
  if (outside.length) refuse(`Another schema references public tables: ${outside.map((f) => f.conname).join(", ")}`);
  const missing = tables.filter((n) => !Object.hasOwn(TABLES, n));
  const gone = Object.keys(TABLES).filter((n) => !tables.includes(n));
  if (missing.length) refuse(`Unclassified tables: ${missing.join(", ")}. Classify them in tablePlan.mjs first`);
  if (gone.length) refuse(`Expected tables are missing: ${gone.join(", ")}`);
  for (const f of fks) if (f.child_cols.length !== 1) refuse(`Composite foreign key ${f.conname} is not supported`);
  return { tables, fks };
}

/** RLS would silently hide rows from a role that neither owns the tables nor bypasses RLS. */
export async function assertFullVisibility(c) {
  const bad = await rows(c, `SELECT c.relname FROM pg_class c JOIN pg_roles r ON r.rolname=current_user ${PUB} AND c.relkind IN ('r','p') AND c.relrowsecurity
    AND NOT (r.rolsuper OR r.rolbypassrls OR (pg_has_role(current_user, c.relowner, 'USAGE') AND NOT c.relforcerowsecurity))`);
  if (bad.length) refuse(`Row level security hides rows from this role on ${bad.length} table(s), e.g. ${bad[0].relname}`);
}

export async function countAll(c, cat) {
  const out = {};
  for (const n of cat.tables) out[n] = await num(c, `SELECT count(*) n FROM ${q(n)}`);
  return out;
}

/**
 * Order-independent content hash per table, so a change that keeps the row count is still noticed.
 * Options restrict the rows and leave out columns that the plan is allowed to change.
 */
export async function contentHashes(c, cat, { where = {}, omit = {} } = {}) {
  const out = {};
  for (const n of cat.tables) {
    const cols = [...(omit[n] ?? [])].map((x) => `'${x}'`).join(",");
    const h = `md5((to_jsonb(${q(n)}) - ARRAY[${cols}]::text[])::text)`;
    const part = (from) => `coalesce(sum(('x'||substr(${h},${from},15))::bit(60)::bigint),0)::text`;
    const [r] = await rows(c, `SELECT ${part(1)} a, ${part(16)} b, count(*)::text n FROM ${q(n)} WHERE ${where[n] ?? "TRUE"}`);
    out[n] = `${r.n}:${r.a}:${r.b}`;
  }
  return out;
}

/** Streams, so a large dump does not need to fit in memory. */
export function shaFile(path) {
  const h = createHash("sha256");
  const buf = Buffer.alloc(1 << 20);
  const fd = openSync(path, "r");
  try {
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0; ) h.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return h.digest("hex");
}

export async function fkOrphans(c, cat) {
  const bad = [];
  for (const f of cat.fks) {
    const n = await num(c, `SELECT count(*) n FROM ${q(f.child)} x WHERE x.${q(f.child_cols[0])} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${q(f.parent)} p WHERE p.${q(f.parent_cols[0])}=x.${q(f.child_cols[0])})`);
    if (n) bad.push(`${f.conname}: ${n}`);
  }
  return bad;
}

const STRIPE_ID = "\\m(acct|cus|sub|pi|ch|py|tr|re|pyr|po|dp|du|in|price|txn|cs_test|cs_live|fee)_[A-Za-z0-9]{14,}";
/** Counts Stripe-looking ids in every text, JSON and array column. */
export async function stripeIdScan(c) {
  const cols = await rows(c, `SELECT table_name t, column_name n FROM information_schema.columns WHERE table_schema='public' AND table_name<>'_prisma_migrations' AND data_type IN ('text','character varying','json','jsonb','ARRAY') ORDER BY 1,2`);
  const byTable = {};
  for (const x of cols) if (Object.hasOwn(TABLES, x.t)) (byTable[x.t] ??= []).push(x.n);
  const out = [];
  for (const [t, names] of Object.entries(byTable)) {
    const [r] = await rows(c, `SELECT ${names.map((n, i) => `count(*) FILTER (WHERE ${q(n)}::text ~ $1) AS c${i}, count(*) FILTER (WHERE ${q(n)}::text ~ 'cs_live_[A-Za-z0-9]{14,}') AS l${i}`).join(", ")} FROM ${q(t)}`, [STRIPE_ID]);
    names.forEach((n, i) => { if (Number(r[`c${i}`])) out.push({ table: t, column: n, rows: Number(r[`c${i}`]), liveSessions: Number(r[`l${i}`]) }); });
  }
  return out;
}

export function loadApprovals(path) {
  const text = readFileSync(outsideRepo(path, "--approvals"), "utf8");
  try { return { ...JSON.parse(text), _sha: sha(text) }; } catch { return refuse("Approvals file is not valid JSON"); }
}

export function assertTarget(id, a) {
  const e = a?.target ?? {};
  for (const k of ["host", "port", "database", "user", "loginUser", "contentFingerprint"]) {
    if (!e[k]) refuse(`approvals.target.${k} is missing`);
    if (String(e[k]) !== String(id[k])) refuse(`Unexpected database: ${k} does not match approvals.target`);
  }
  if (!["production", "rehearsal"].includes(e.environment)) refuse("approvals.target.environment must be production or rehearsal");
  if ((e.environment === "rehearsal") !== isLoopback(id.host)) refuse("rehearsal is only for loopback databases, production only for remote ones");
}

export const confirmPhrase = (id, planHash) => `RESET ${id.database} ON ${id.host} PLAN ${planHash.slice(0, 16)}`;
export function fail(err) {
  console.error(err instanceof Refuse ? `REFUSED: ${err.message}` : `FAILED: ${err.message}`);
  process.exitCode = 1;
}
