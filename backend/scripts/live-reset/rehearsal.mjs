#!/usr/bin/env node
/**
 * Rehearses the reset on synthetic data. Loopback only; creates and drops its own databases.
 *   CARETIP_REHEARSAL_ADMIN_URL=postgresql://postgres@127.0.0.1:<port>/<migrated template db> \
 *   PG_BIN="<PostgreSQL bin dir>" node scripts/live-reset/rehearsal.mjs <work dir outside the repo>
 * The URL must name a disposable database with all migrations applied; it is only copied.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import pg from "pg";
import * as db from "./db.mjs";
import { codeHash, decryptBuffer } from "./secure.mjs";
import { untouchedViolations } from "./plan.mjs";
import { TABLES, UNTOUCHED } from "./tablePlan.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const adminUrl = new URL(process.env.CARETIP_REHEARSAL_ADMIN_URL ?? "postgresql://none@invalid/none");
if (!db.isLoopback(adminUrl.hostname)) throw new Error("Rehearsal is loopback only");
const template = adminUrl.pathname.slice(1);
const work = db.outsideRepo(process.argv[2] ?? here, "work dir");
mkdirSync(work, { recursive: true });
const urlOf = (name) => { const u = new URL(adminUrl); u.pathname = `/${name}`; return u.toString(); };
const bin = (n) => join(process.env.PG_BIN ?? "", n);

let pass = 0;
let failed = 0;
const check = (label, ok, detail = "") => { ok ? (pass += 1) : (failed += 1); console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `  ${String(detail).slice(0, 600)}`}`); };
const withClient = async (url, fn) => { const c = new pg.Client({ connectionString: url }); await c.connect(); try { return await fn(c); } finally { await c.end(); } };
const admin = (sql) => withClient(urlOf("postgres"), (c) => c.query(sql));
const createDb = async (name, from) => { await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin(`CREATE DATABASE ${name} TEMPLATE ${from}`); };
// A clean environment: nothing from .env files or the caller can reach the scripts.
const run = (script, argv, env = {}) => {
  const r = spawnSync(process.execPath, [join(here, script), ...argv], { encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

/** Two rows in every table; foreign keys point to the row with the same index. */
async function seed(c) {
  await c.query("SET timezone='UTC'");
  const cat = await db.catalog(c);
  const cols = await db.rows(c, `SELECT c.relname t, a.attname n, format_type(a.atttypid,a.atttypmod) ty, a.attnotnull nn, d.adbin IS NOT NULL def, ty.typtype::text kind, (SELECT e.enumlabel FROM pg_enum e WHERE e.enumtypid=ty.oid ORDER BY e.enumsortorder LIMIT 1) first
    FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid JOIN pg_type ty ON ty.oid=a.atttypid LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
    WHERE s.nspname='public' AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped ORDER BY 1,a.attnum`);
  const ids = {};
  const pending = new Set(cat.tables.filter((t) => t !== "_prisma_migrations"));
  const serial = {};
  while (pending.size) {
    const ready = [...pending].filter((t) => !cat.fks.some((f) => f.child === t && f.parent !== t && pending.has(f.parent)));
    if (!ready.length) throw new Error(`seed cycle ${[...pending]}`);
    for (const t of ready) {
      pending.delete(t);
      ids[t] = [];
      for (let i = 0; i < 2; i += 1) {
        const names = [];
        const vals = [];
        for (const k of cols.filter((x) => x.t === t)) {
          const fk = cat.fks.find((f) => f.child === t && f.child_cols[0] === k.n);
          let v;
          if (fk) { if (fk.parent === t) continue; v = ids[fk.parent][i][fk.parent_cols[0]]; }
          else if (k.n === "id" && /char|text/.test(k.ty)) v = `${t.replace(/[^a-z]/gi, "")}${i}`;
          else if (t === "legal_documents" && k.n === "language") v = ["en", "de"][i];
          else if (!k.nn || (k.def && k.n !== "id")) continue;
          else if (k.kind === "e") v = k.first;
          else if (/char|text/.test(k.ty)) v = Number(/\d+/.exec(k.ty)?.[0] ?? 99) < 20 ? `eu${i}` : `${k.n}_${i}`;
          else if (/int|numeric|double|real/.test(k.ty)) v = 100 + i;
          else if (/bool/.test(k.ty)) v = false;
          else if (/timestamp|date/.test(k.ty)) v = new Date(Date.UTC(2026, 0, 1));
          else if (/json/.test(k.ty)) v = "{}";
          else if (/uuid/.test(k.ty)) v = `00000000-0000-4000-8000-${String((serial.u = (serial.u ?? 0) + 1)).padStart(12, "0")}`;
          else if (/\[\]/.test(k.ty)) v = [];
          else throw new Error(`no seed value for ${t}.${k.n} ${k.ty}`);
          names.push(db.q(k.n));
          vals.push(v);
        }
        const r = await c.query(`INSERT INTO ${db.q(t)} (${names}) VALUES (${vals.map((_, j) => `$${j + 1}`)}) RETURNING *`, vals);
        ids[t].push(r.rows[0]);
      }
    }
  }
  const x = (n) => `${n}_1SyntheticTestId0001`;
  await c.query(`INSERT INTO "User"(id,email,role,is_platform_admin,two_factor_enabled,two_factor_secret,password_hash,is_active,updated_at) VALUES ('admin0','admin@example.invalid','SUPER_ADMIN',true,true,'synthetic-mfa','synthetic-hash',true,now())`);
  await c.query(`INSERT INTO "User"(id,email,role,is_active,updated_at) VALUES ('staff0','staff0@example.invalid','EMPLOYEE',true,now()),('staff1','staff1@example.invalid','EMPLOYEE',true,now())`);
  await c.query(`UPDATE "User" SET role='MANAGER' WHERE id IN ('User0','User1')`);
  await c.query(`UPDATE employees SET user_id=CASE id WHEN 'employees0' THEN 'staff0' ELSE 'staff1' END, created_at='2026-01-01'`);
  await c.query(`UPDATE businesses SET stripe_account_id='${x("acct")}'||id, stripe_customer_id='${x("cus")}'||id, stripe_connect_status='ready', stripe_charges_enabled=true, stripe_payouts_enabled=true, subscription_tier='premium', bank_payout_next_scheduled_at=now()`);
  await c.query(`UPDATE subscriptions SET plan_key='premium', status='trialing', is_trial=true, stripe_subscription_id='${x("sub")}'||id, stripe_customer_id='${x("cus")}'||id, trial_started_at=now()`);
  await c.query(`UPDATE employee_tip_payables SET charge_model='platform_hold', status='held_platform', stripe_charge_id=NULL, payable_cents=401, stripe_transfer_id=NULL`);
  await c.query(`UPDATE sponsored_access_grants SET status='active'`);
  await c.query(`UPDATE notification_email_deliveries SET status='pending'`);
  await c.query(`UPDATE setup_notification_states SET notification_key='setup:stripe_connect:business:'||id`);
  await c.query(`UPDATE notifications SET type='tip_received' WHERE id='notifications0'`);
  await c.query(`DELETE FROM account_recovery_requests`);
  await c.query(`UPDATE payment_operation_leases SET expires_at='2026-01-01'`);
  await c.query(`UPDATE audit_logs SET metadata='{"stripe":"${x("acct")}"}'`);
}

const reports = join(work, "reports");
const latest = (prefix, dir = reports) => join(dir, readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith(".json")).sort().at(-1));
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const writeJson = (n, v) => { const p = join(work, n); writeFileSync(p, JSON.stringify(v, null, 2)); return p; };

const NAME = "caretip_reset_rehearsal";
const url = urlOf(NAME);
const PASS = "rehearsal passphrase, synthetic data only";
const env = { CARETIP_RESET_DATABASE_URL: url, CARETIP_RESET_PASSPHRASE: PASS, USERNAME: process.env.USERNAME, USERDOMAIN: process.env.USERDOMAIN };
const codeAtStart = codeHash();
const makeBackup = (n, dryFile) => {
  const dir = join(work, `backup-${n}`);
  const made = run("backup.mjs", ["--create", "--dir", dir, "--pg-bin", process.env.PG_BIN], env);
  const file = join(dir, readdirSync(dir).find((f) => f.endsWith(".enc")));
  return { made, file, dir, record: join(work, `record-${n}.json`), receipt: join(work, `receipt-${n}.json`), dryFile };
};
const restoreBackup = async (b, extra = {}) => {
  await admin("DROP DATABASE IF EXISTS caretip_reset_restored WITH (FORCE)");
  await admin("CREATE DATABASE caretip_reset_restored TEMPLATE template0");
  return run("backup.mjs", ["--restore", "--file", b.file, "--receipt", b.receipt, "--pg-bin", process.env.PG_BIN], { ...env, CARETIP_RESTORED_DATABASE_URL: urlOf("caretip_reset_restored"), ...extra });
};
const recordBackup = (b, out = b.record) => run("verify-backup.mjs", ["--file", b.file, "--restore-receipt", b.receipt, "--dry-run-report", b.dryFile, "--out", out], { CARETIP_RESTORED_DATABASE_URL: urlOf("caretip_reset_restored") });
const snapshot = () => withClient(url, async (c) => { await c.query("SET timezone='UTC'"); return JSON.stringify(await db.contentHashes(c, await db.catalog(c))); });
const sql = (s) => withClient(url, (c) => c.query(s));

// The restore step creates these; roles are cluster-wide, so they must exist before the dry run here.
for (const role of ["anon", "authenticated", "service_role", "authenticator", "supabase_admin"]) await admin(`CREATE ROLE ${role} NOLOGIN`).catch(() => undefined);
await createDb(NAME, template);
await withClient(url, seed);
const adminBefore = await withClient(url, async (c) => (await c.query(`SELECT * FROM "User" WHERE id='admin0'`)).rows[0]);
const start = await snapshot();

// Target guards
const dry = (extra = {}, argv = []) => run("reset.mjs", ["--report-dir", reports, ...argv], { ...env, ...extra });
check("no URL is refused; DATABASE_URL is ignored", /REFUSED: Set CARETIP_RESET_DATABASE_URL/.test(run("reset.mjs", ["--report-dir", reports], { DATABASE_URL: url }).out));
check("transaction pooler port is refused", /6543/.test(dry({ CARETIP_RESET_DATABASE_URL: "postgresql://a:b@127.0.0.1:6543/x" }).out));
check("URL parameters that redirect are refused", /not allowed/.test(dry({ CARETIP_RESET_DATABASE_URL: `${url}?host=evil.invalid` }).out));
check("unknown flags are refused", /Unknown argument/.test(dry({}, ["--force"]).out));
check("reports inside the repository are refused", /outside the repository/.test(run("reset.mjs", ["--report-dir", here], env).out));
check("execute without its inputs is refused", /needs --approvals/.test(dry({}, ["--execute"]).out));

// Dry run without approvals
let r = dry();
check("dry run without approvals works and is NOT READY", r.code === 0 && /NOT READY/.test(r.out), r.out);
const first = readJson(latest("dry-run"));
check("dry run lists held payables without a charge", first.exposure.heldWithoutChargeId === 2 && first.risks.some((x) => /REAL transfer/.test(x)));
check("dry run flags the inactivity trap", first.exposure.employeesPausedWithoutBaselineReset === 2);
check("dry run reports every table", first.tables.length === Object.keys(TABLES).length);
check("dry run offers no execute phrase while blocked", first.confirm === null);

// Approvals
const approvals = {
  approvedBy: "rehearsal", approvedAt: "2026-11-25",
  target: { environment: "rehearsal", host: first.identity.host, port: first.identity.port, database: first.identity.database, user: first.identity.user, loginUser: first.identity.loginUser, contentFingerprint: first.identity.contentFingerprint },
  operator: { appStopped: true, cronPaused: true, stripeWebhooksDisabled: true },
  decisions: { allFinancialRecordsAreTest: true, tipsWithoutPaymentIntent: "archive_delete", printOrders: "archive_delete", qrAnalytics: "archive_delete", activityEvents: "archive_delete", financialNotifications: "archive_delete", subscriptionTrialHistory: "clear", employeeInactivityBaseline: "reset_now", auditLogs: "preserve", lifecycleJobs: "preserve" },
  accounts: { preserveSuperAdminIds: ["admin0"], businesses: { businesses0: "keep", businesses1: "delete" }, users: { User1: "delete", staff1: "delete" }, sponsoredGrants: { sponsoredaccessgrants0: "revoke" }, keepNonStripePlanBusinessIds: [] },
  protected: { stripeIds: [] },
};
const good = writeJson("approvals.json", approvals);
const variant = (name, change) => { const v = structuredClone(approvals); change(v); return writeJson(name, v); };
const blocked = (label, file, re) => { const x = dry({}, ["--approvals", file]); check(label, /NOT READY/.test(x.out) && re.test(x.out), x.out); };
blocked("unclassified business blocks", variant("v1.json", (v) => { delete v.accounts.businesses.businesses1; }), /not classified keep\/delete/);
blocked("unlisted admin blocks", variant("v2.json", (v) => { v.accounts.preserveSuperAdminIds = []; }), /admin account\(s\) not listed/);
blocked("deleting an admin blocks", variant("v3.json", (v) => { v.accounts.users.admin0 = "delete"; }), /are platform admins/);
blocked("deleting staff of a kept business blocks", variant("v4.json", (v) => { v.accounts.users.staff0 = "delete"; }), /employees of kept businesses/);
blocked("deleting the manager of a kept business blocks", variant("v5.json", (v) => { v.accounts.users.User0 = "delete"; }), /kept row\(s\) in businesses/);
blocked("open sponsored grant blocks", variant("v6.json", (v) => { v.accounts.sponsoredGrants = {}; }), /sponsored access grant/);
blocked("protected Stripe id blocks", variant("v7.json", (v) => { v.protected.stripeIds = ["sub_1SyntheticTestId0001subscriptions0"]; }), /protected Stripe id/);
blocked("unstopped app blocks", variant("v8.json", (v) => { v.operator.appStopped = false; }), /appStopped/);
blocked("keeping a plan from a test subscription blocks", variant("v9.json", (v) => { v.accounts.keepNonStripePlanBusinessIds = ["businesses0"]; }), /Stripe test subscription/);
check("malformed ids are refused", /Invalid id/.test(dry({}, ["--approvals", variant("v10.json", (v) => { v.accounts.users["x'); DROP"] = "delete"; })]).out));

const probe = async (label, on, off, re) => { await sql(on); const x = dry({}, ["--approvals", good]); check(label, re.test(x.out), x.out); await sql(off); };
await probe("cs_live_ evidence blocks", `UPDATE tip_feedback SET stripe_checkout_session_id='cs_live_1234567890abcdef' WHERE id='tipfeedback0'`, `UPDATE tip_feedback SET stripe_checkout_session_id=NULL WHERE id='tipfeedback0'`, /cs_live_/);
await probe("legal hold blocks", `UPDATE businesses SET legal_hold=true WHERE id='businesses0'`, `UPDATE businesses SET legal_hold=false WHERE id='businesses0'`, /legal hold/);
await probe("work in flight blocks", `UPDATE payment_operation_leases SET expires_at=now()+interval '1 hour'`, `UPDATE payment_operation_leases SET expires_at='2026-01-01'`, /not quiet/);
await probe("an unclassified table stops the run", `CREATE TABLE zz_new(id int)`, `DROP TABLE zz_new`, /Unclassified tables: zz_new/);
check("dry runs changed nothing", (await snapshot()) === start);

// RLS-limited role
await admin(`DROP ROLE IF EXISTS reset_limited`);
await admin(`CREATE ROLE reset_limited LOGIN`);
await sql(`GRANT USAGE ON SCHEMA public TO reset_limited; GRANT SELECT ON ALL TABLES IN SCHEMA public TO reset_limited; ALTER TABLE account_recovery_requests ENABLE ROW LEVEL SECURITY`);
const lu = new URL(url); lu.username = "reset_limited";
check("a role limited by RLS is refused", /Row level security/.test(dry({ CARETIP_RESET_DATABASE_URL: lu.toString() }).out));
await sql(`DROP OWNED BY reset_limited`);
await admin(`DROP ROLE reset_limited`);

// Approved dry run, backup, restore
r = dry({}, ["--approvals", good]);
check("approved dry run is READY", /READY FOR APPROVAL/.test(r.out) && !/NOT READY/.test(r.out), r.out);
const dryFile = latest("dry-run");
const plan = readJson(dryFile);
check("cascades are reported", plan.cascades.some((x) => x.child === "employees" && x.rows === 1));
check("a short passphrase is refused", /CARETIP_RESET_PASSPHRASE/.test(run("backup.mjs", ["--create", "--dir", join(work, "nopass"), "--pg-bin", process.env.PG_BIN], { ...env, CARETIP_RESET_PASSPHRASE: "short" }).out));
const b1 = makeBackup(1, dryFile);
check("encrypted backup is created", b1.made.code === 0, b1.made.out);
const raw = readFileSync(b1.file);
check("the backup file is not readable without the passphrase", raw.subarray(0, 8).toString() === "CTRESET1" && !raw.includes("PGDMP") && !raw.includes("admin@example.invalid"));
check("no unencrypted file was left in the backup folder", readdirSync(b1.dir).length === 1);
if (process.platform === "win32") {
  const acl = spawnSync("icacls", [b1.dir], { encoding: "utf8" }).stdout;
  check("only this user and SYSTEM can open the backup folder", !/Users:|Everyone|Administrators/.test(acl) && acl.includes(process.env.USERNAME), acl);
}
r = await restoreBackup(b1, { CARETIP_RESET_PASSPHRASE: "a wrong passphrase of enough length" });
check("a wrong passphrase cannot restore", r.code !== 0 && !existsSync(b1.receipt), r.out);
const tampered = join(work, "tampered.enc");
const bad = Buffer.from(raw); bad[Math.floor(bad.length / 2)] ^= 1; writeFileSync(tampered, bad);
r = await restoreBackup({ ...b1, file: tampered, receipt: join(work, "tampered.json") });
check("a modified backup cannot restore", r.code !== 0 && !existsSync(join(work, "tampered.json")), r.out);
r = await restoreBackup(b1);
check("the backup restores", r.code === 0, r.out);
check("restore refuses a database that is not empty", /not empty/.test(run("backup.mjs", ["--restore", "--file", b1.file, "--receipt", join(work, "x.json"), "--pg-bin", process.env.PG_BIN], { ...env, CARETIP_RESTORED_DATABASE_URL: urlOf("caretip_reset_restored") }).out));
const recordFile = b1.record;
r = recordBackup(b1);
check("backup verification passes on the restored copy", r.code === 0, r.out);
check("a receipt for another file is refused", /another backup file/.test(run("verify-backup.mjs", ["--file", tampered, "--restore-receipt", b1.receipt, "--dry-run-report", dryFile, "--out", join(work, "y.json")], { CARETIP_RESTORED_DATABASE_URL: urlOf("caretip_reset_restored") }).out));
await withClient(urlOf("caretip_reset_restored"), (c) => c.query(`DELETE FROM announcements`));
r = recordBackup(b1, join(work, "bad.json"));
check("an incomplete restore is refused", /row counts differ/.test(r.out), r.out);
await admin(`DROP DATABASE caretip_reset_restored WITH (FORCE)`);

// Execute guards
const exec = (o = {}) => run("reset.mjs", ["--execute", "--approvals", o.approvals ?? good, "--dry-run-report", o.dry ?? dryFile, "--backup-record", o.record ?? recordFile, "--archive-dir", join(work, o.dir ?? "archive"), "--report-dir", reports], { ...env, CARETIP_RESET_CONFIRM: o.confirm ?? plan.confirm });
const refused = async (label, o, re) => { const x = exec({ dir: `a${pass}${failed}`, ...o }); check(label, x.code !== 0 && re.test(x.out), x.out); check(`  nothing changed`, (await snapshot()) === start); };
await refused("missing confirmation is refused", { confirm: "" }, /CARETIP_RESET_CONFIRM/);
// Remote gate: 192.0.2.1 is a documentation address; the refusal happens before any connection.
const remote = (extra) => run("reset.mjs", ["--execute", "--approvals", good, "--dry-run-report", dryFile, "--backup-record", recordFile, "--archive-dir", join(work, "remote"), "--report-dir", reports, ...extra], { ...env, CARETIP_RESET_DATABASE_URL: "postgresql://a:b@192.0.2.1/x", CARETIP_RESET_CONFIRM: plan.confirm });
check("a remote run without a rehearsal record is refused", /needs --rehearsal-record/.test(remote([]).out));
check("a rehearsal of another script version is refused", /different version/.test(remote(["--rehearsal-record", writeJson("rr1.json", { kind: "caretip-live-reset-rehearsal", codeHash: "0", passed: 1, failed: 0 })]).out));
check("a failed rehearsal is refused", /Not a passing/.test(remote(["--rehearsal-record", writeJson("rr2.json", { kind: "caretip-live-reset-rehearsal", codeHash: codeAtStart, passed: 1, failed: 1 })]).out));
await refused("a script that changed since the dry run is refused", { dry: writeJson("code.json", { ...plan, codeHash: "0" }) }, /script changed/);
await refused("a blocked dry-run report is refused", { dry: writeJson("blocked.json", { ...plan, blockers: ["x"] }) }, /had blockers/);
await refused("an old dry-run report is refused", { dry: writeJson("old.json", { ...plan, generatedAt: "2026-01-01T00:00:00Z" }) }, /last 2 hours/);
await refused("an old backup is refused", { record: writeJson("oldb.json", { ...readJson(recordFile), verifiedAt: "2026-01-01T00:00:00Z" }) }, /last 24 hours/);
await refused("a modified backup file is refused", { record: writeJson("badb.json", { ...readJson(recordFile), sha256: "0" }) }, /does not match its record/);
for (const k of ["host", "database", "user", "loginUser", "contentFingerprint"]) {
  await refused(`wrong ${k} is refused`, { approvals: variant(`t-${k}.json`, (v) => { v.target[k] = "other"; }) }, /Unexpected database/);
}
await refused("production label on loopback is refused", { approvals: variant("env.json", (v) => { v.target.environment = "production"; }) }, /only for loopback/);
await refused("changed approvals are refused", { approvals: variant("chg.json", (v) => { v.approvedBy = "someone else"; }) }, /changed since the dry run/);

await sql(`UPDATE announcements SET title='changed' WHERE id='announcements0'`);
r = exec({ dir: "ah" });
check("a same-count row change after the backup is refused", /Rows changed since the backup: announcements/.test(r.out), r.out);
await sql(`UPDATE announcements SET title='title_0' WHERE id='announcements0'`);
check("  restored to the starting content", (await snapshot()) === start);

// A failure in the middle must roll everything back
await sql(`CREATE FUNCTION zz_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced failure'; END $$; CREATE TRIGGER zz BEFORE DELETE ON tips FOR EACH ROW EXECUTE FUNCTION zz_fail()`);
const trigApproved = dry({}, ["--approvals", good]);
const trigFile = latest("dry-run");
r = exec({ dir: "amid", dry: trigFile, confirm: readJson(trigFile).confirm });
check("a failure in the middle is reported as rolled back", /READY/.test(trigApproved.out) && /forced failure/.test(r.out) && /ROLLED BACK at delete/.test(readJson(latest("execute")).outcome), r.out);
check("  rollback left every row unchanged", (await snapshot()) === start);
await sql(`DROP TRIGGER zz ON tips; DROP FUNCTION zz_fail()`);

// A silent trigger side effect must be caught
await sql(`CREATE FUNCTION zz_side() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE announcements SET title='side effect'; RETURN OLD; END $$; CREATE TRIGGER zz AFTER DELETE ON tips FOR EACH ROW EXECUTE FUNCTION zz_side()`);
dry({}, ["--approvals", good]);
const sideFile = latest("dry-run");
r = exec({ dir: "aside", dry: sideFile, confirm: readJson(sideFile).confirm });
check("a hidden side effect on another table is caught and rolled back", /a kept row changed outside the plan/.test(r.out), r.out);
check("  rollback left every row unchanged", (await snapshot()) === start);
await sql(`DROP TRIGGER zz ON tips; DROP FUNCTION zz_side()`);

// Full run
r = exec();
check("execute commits", r.code === 0 && /COMMITTED/.test(r.out), r.out);
const verify = () => run("verify.mjs", ["--approvals", good, "--before", dryFile], env);
r = verify();
check("verify passes", r.code === 0 && /ALL CHECKS PASSED/.test(r.out), r.out);
writeFileSync(join(work, "verify-output.txt"), r.out);
const tipsEnc = readFileSync(join(work, "archive", "tips.jsonl.gz.enc"));
check("archive files are encrypted and can be opened with the passphrase", tipsEnc.subarray(0, 8).toString() === "CTRESET1" && gunzipSync(decryptBuffer(PASS, tipsEnc)).toString().split("\n").filter(Boolean).length === 2);
const manifest = readJson(join(work, "archive", "MANIFEST.json"));
check("archive holds every removed row", manifest.archive.reduce((n, x) => n + x.rows, 0) === Object.values(plan.planned).reduce((n, x) => n + x, 0));
check("archive exists for kept businesses' old Stripe links", existsSync(join(work, "archive", "unlinked-stripe-references.json.enc")));
const after = await withClient(url, async (c) => ({
  sub: (await c.query(`SELECT plan_key, status, is_trial, stripe_subscription_id, trial_started_at FROM subscriptions`)).rows,
  biz: (await c.query(`SELECT id, stripe_account_id, subscription_tier FROM businesses`)).rows,
  users: (await c.query(`SELECT id FROM "User" ORDER BY id COLLATE "C"`)).rows.map((x) => x.id),
  notif: (await c.query(`SELECT id FROM notifications`)).rows.map((x) => x.id),
  audit: (await c.query(`SELECT count(*)::int n FROM audit_logs`)).rows[0].n,
  grants: (await c.query(`SELECT status FROM sponsored_access_grants`)).rows.map((x) => x.status),
}));
check("kept business is internal Basic without Stripe", after.sub.length === 1 && after.sub[0].plan_key === "basic" && after.sub[0].status === "active" && !after.sub[0].stripe_subscription_id && !after.sub[0].trial_started_at && after.biz.length === 1 && after.biz[0].id === "businesses0" && after.biz[0].stripe_account_id === null && after.biz[0].subscription_tier === "basic", JSON.stringify(after));
check("only approved users are gone", JSON.stringify(after.users) === JSON.stringify(["User0", "admin0", "staff0"]), after.users);
const adminAfter = await withClient(url, async (c) => (await c.query(`SELECT * FROM "User" WHERE id='admin0'`)).rows[0]);
check("all sessions are gone", (await withClient(url, async (c) => (await c.query("SELECT (SELECT count(*) FROM refresh_tokens)+(SELECT count(*) FROM password_reset_tokens)+(SELECT count(*) FROM mobile_web_handoff_tokens) n")).rows[0].n)) === "0");
check("admin access tokens are invalidated; password, MFA and everything else are unchanged", adminAfter.auth_token_version === adminBefore.auth_token_version + 1 && JSON.stringify({ ...adminAfter, auth_token_version: 0 }) === JSON.stringify({ ...adminBefore, auth_token_version: 0 }), JSON.stringify([adminBefore, adminAfter]));
check("MFA replay records are kept", (await withClient(url, async (c) => (await c.query("SELECT count(*) n FROM consumed_mfa_challenges")).rows[0].n)) === "2");
check("audit log kept, grant revoked", after.audit === 2 && after.grants.join() === "revoked", JSON.stringify(after));
r = exec({ dir: "again" });
check("the same approval cannot be used twice", r.code !== 0 && /REFUSED/.test(r.out), r.out);

// verify.mjs must be able to fail
const mutate = async (label, on, off, re) => { await sql(on); const x = verify(); check(label, x.code !== 0 && re.test(x.out), x.out); await sql(off); };
await mutate("verify detects a Stripe account", `UPDATE businesses SET stripe_account_id='acct_x'`, `UPDATE businesses SET stripe_account_id=NULL`, /FAIL {2}no business has a Stripe account/);
await mutate("verify detects a Pro plan", `UPDATE subscriptions SET plan_key='premium'`, `UPDATE subscriptions SET plan_key='basic'`, /FAIL {2}only approved plans/);
await mutate("verify detects a missing index", `DROP INDEX tips_stripe_payment_intent_id_key`, `CREATE UNIQUE INDEX tips_stripe_payment_intent_id_key ON tips(stripe_payment_intent_id)`, /FAIL {2}unchanged: indexes/);
await mutate("verify detects a privilege change", `GRANT SELECT ON tips TO PUBLIC`, `REVOKE SELECT ON tips FROM PUBLIC`, /FAIL {2}unchanged: privileges/);
await mutate("verify detects a tip", `INSERT INTO tips(id,amount,status,business_id,created_at) VALUES('t',1,'success','businesses0',now())`, `DELETE FROM tips`, /FAIL {2}tips is empty/);

// Clean profile: only the admin remains
await createDb(NAME, template);
await withClient(url, seed);
const onlyAdmin = variant("only-admin.json", (v) => {
  Object.assign(v.decisions, { auditLogs: "archive_delete", lifecycleJobs: "archive_delete", financialNotifications: "archive_delete_all" });
  v.accounts.businesses = { businesses0: "delete", businesses1: "delete" };
  v.accounts.users = { User0: "delete", User1: "delete", staff0: "delete", staff1: "delete" };
  v.accounts.sponsoredGrants = {};
});
const legalHash = () => withClient(url, async (c) => { await c.query("SET timezone='UTC'"); return (await db.contentHashes(c, { tables: ["legal_documents"] })).legal_documents; });
const legalBefore = await legalHash();
dry({}, ["--approvals", onlyAdmin]);
const onlyDry = latest("dry-run");
const legalRow = readJson(onlyDry).tables.find((x) => x.table === "legal_documents");
check("legal_documents is listed as untouched", UNTOUCHED.includes("legal_documents") && legalRow.rows === 2 && legalRow.deleted === 0 && legalRow.updated === 0 && !readJson(onlyDry).order.includes("legal_documents"));
const clean = { pred: { legal_documents: null }, planned: { legal_documents: 0 }, order: [], updates: [], cascades: [] };
check("an untouched plan has no violations", untouchedViolations(clean).length === 0);
for (const [label, change] of [
  ["a delete rule", { pred: { legal_documents: "TRUE" } }],
  ["a missing table", { pred: {}, planned: {} }],
  ["planned rows", { planned: { legal_documents: 1 } }],
  ["a place in the deletion order", { order: ["legal_documents"] }],
  ["an update", { updates: [{ table: "legal_documents" }] }],
  ["a foreign key effect", { cascades: [{ child: "legal_documents" }] }],
]) check(`legal_documents guard blocks ${label}`, untouchedViolations({ ...clean, ...change }).length > 0);
check("only-admin dry run is READY", readJson(onlyDry).confirm !== null, readJson(onlyDry).blockers.join("; "));
const b3 = makeBackup(3, onlyDry);
await restoreBackup(b3);
recordBackup(b3);
const record3 = b3.record;
await admin("DROP DATABASE caretip_reset_restored WITH (FORCE)");
r = exec({ approvals: onlyAdmin, dry: onlyDry, record: record3, dir: "archive3", confirm: readJson(onlyDry).confirm });
const legalAfter = await legalHash();
check("legal_documents is identical after the only-admin reset", legalAfter === legalBefore && legalAfter.startsWith("2:"), legalAfter);
check("the execute report records the untouched check", readJson(latest("execute")).checks.some((x) => /untouched, every row identical: legal_documents/.test(x)));
check("only-admin execute commits", /COMMITTED/.test(r.out), r.out);
r = run("verify.mjs", ["--approvals", onlyAdmin, "--before", onlyDry], env);
check("only-admin verify passes", /ALL CHECKS PASSED/.test(r.out), r.out);
const only = await withClient(url, async (c) => (await c.query(`SELECT (SELECT string_agg(id, ',') FROM "User") u, (SELECT count(*) FROM businesses)::int b, (SELECT count(*) FROM audit_logs)::int a, (SELECT count(*) FROM notifications)::int n, (SELECT count(*) FROM employees)::int e, (SELECT count(*) FROM legal_documents)::int l`)).rows[0]);
check("only the admin and system rows remain", only.u === "admin0" && only.b + only.a + only.n + only.e === 0 && only.l === 2, JSON.stringify(only));

// Second profile: keep every account, preserve everything optional
await createDb(NAME, template);
await withClient(url, seed);
const keepAll = variant("keep-all.json", (v) => {
  Object.assign(v.decisions, { qrAnalytics: "preserve", activityEvents: "preserve", financialNotifications: "preserve", subscriptionTrialHistory: "keep" });
  v.accounts.businesses = { businesses0: "keep", businesses1: "keep" };
  v.accounts.users = {};
  v.accounts.sponsoredGrants = { sponsoredaccessgrants0: "keep", sponsoredaccessgrants1: "revoke" };
});
dry({}, ["--approvals", keepAll]);
const keepDry = latest("dry-run");
check("keep-all dry run is READY", readJson(keepDry).confirm !== null, readJson(keepDry).blockers.join("; "));
const b2 = makeBackup(2, keepDry);
await restoreBackup(b2);
recordBackup(b2);
const record2 = b2.record;
await admin("DROP DATABASE caretip_reset_restored WITH (FORCE)");
r = exec({ approvals: keepAll, dry: keepDry, record: record2, dir: "archive2", confirm: readJson(keepDry).confirm });
check("keep-all execute commits", /COMMITTED/.test(r.out), r.out);
r = run("verify.mjs", ["--approvals", keepAll, "--before", keepDry], env);
check("keep-all verify passes", /ALL CHECKS PASSED/.test(r.out), r.out);
const kept = await withClient(url, async (c) => (await c.query('SELECT (SELECT count(*) FROM "User")::int u, (SELECT count(*) FROM businesses)::int b, (SELECT count(*) FROM qr_scan_events)::int q, (SELECT count(*) FROM subscriptions WHERE trial_expired_at IS NOT NULL)::int t')).rows[0]);
check("keep-all keeps accounts, analytics and trial history", kept.u === 5 && kept.b === 2 && kept.q === 2 && kept.t === 2, JSON.stringify(kept));

// A trigger that changes legal_documents during the reset must roll everything back
await createDb(NAME, template);
await withClient(url, seed);
await sql("CREATE FUNCTION zz_touch() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN UPDATE legal_documents SET updated_at = updated_at + interval '1 day'; RETURN OLD; END $f$");
await sql("CREATE TRIGGER zz_touch BEFORE DELETE ON tips FOR EACH ROW EXECUTE FUNCTION zz_touch()");
const beforeTouch = await snapshot();
dry({}, ["--approvals", onlyAdmin]);
const touchDry = latest("dry-run");
const b4 = makeBackup(4, touchDry);
await restoreBackup(b4);
recordBackup(b4);
await admin("DROP DATABASE caretip_reset_restored WITH (FORCE)");
r = exec({ approvals: onlyAdmin, dry: touchDry, record: b4.record, dir: "archive4", confirm: readJson(touchDry).confirm });
check("a hidden change to legal_documents is refused", /legal_documents must stay untouched but its rows changed/.test(r.out), r.out);
check("and everything is rolled back", (await snapshot()) === beforeTouch);

check("the script did not change during the rehearsal", codeHash() === codeAtStart);
writeFileSync(join(work, "rehearsal-record.json"), JSON.stringify({ kind: "caretip-live-reset-rehearsal", codeHash: codeAtStart, passed: pass, failed, at: new Date().toISOString() }, null, 2));
console.log(`Script fingerprint ${codeAtStart}`);
console.log(`\n${pass} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
