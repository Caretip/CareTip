#!/usr/bin/env node
/**
 * CareTip Live reset. DRY RUN is the default and is read-only. See README.md.
 *
 *   DRY RUN   node scripts/live-reset/reset.mjs --report-dir <dir> [--approvals <file>]
 *   EXECUTE   node scripts/live-reset/reset.mjs --execute --approvals <file> --dry-run-report <json>
 *               --backup-record <json> --archive-dir <new dir> --report-dir <dir>
 *             plus CARETIP_RESET_CONFIRM="RESET <db> ON <host> PLAN <hash>"
 *
 * No statement here drops, truncates or alters a database object.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import * as db from "./db.mjs";
import { inspect, invariants } from "./plan.mjs";
import { assertFreeSpace, codeHash, decryptBuffer, encryptBuffer, passphrase, privateDir } from "./secure.mjs";
import { REDACT, TABLES, UNTOUCHED } from "./tablePlan.mjs";

const { refuse, q, rows, num, sha } = db;

function markdown(r) {
  const li = (a) => (a.length ? a.map((x) => `- ${x}`).join("\n") : "- none");
  const out = [
    `# CareTip Live reset: ${r.mode}`, r.notice,
    li([`Generated: ${r.generatedAt}`, `Target: \`${r.identity.database}\` on \`${r.identity.host}:${r.identity.port}\`, role \`${r.identity.user}\`, login \`${r.identity.loginUser}\``, `Content fingerprint: \`${r.identity.contentFingerprint}\``, `Migrations: ${r.identity.migrations}`, `Plan hash: \`${r.planHash}\``, `Script fingerprint: \`${r.codeHash}\``, `Outcome: **${r.outcome}**`]),
    "## Blockers", li(r.blockers), "## Risks", li(r.risks),
    "## Live exposure found", li(Object.entries(r.exposure).map(([k, v]) => `${k}: ${v}`)),
    "## Tables", `| Table | Class | Rows | Remove | Keep | Update | Why |\n|---|---|---:|---:|---:|---:|---|\n${r.tables.map((t) => `| ${t.table} | ${t.class} | ${t.rows} | ${t.deleted} | ${t.rows - t.deleted} | ${t.updated} | ${t.reason} |`).join("\n")}`,
    "## Updates", li(r.updates.map((u) => `${u.id} on ${u.table}: ${u.rows} row(s). ${u.why}`)),
    "## Foreign key effects", li(r.cascades.map((x) => `${x.parent} → ${x.child}: ${x.rows} row(s), ${x.action} (${x.fk})`)),
    "## Deletion order", r.order.map((x, i) => `${i + 1}. ${x}`).join("\n"),
  ];
  if (r.checks) out.push("## Checks inside the transaction", li(r.checks));
  if (r.archive) out.push("## Archive", li(r.archive.map((x) => `${x.table}: ${x.rows} row(s), sha256 ${x.sha256}`)));
  if (r.confirm) out.push("## To execute, after approval", `\`CARETIP_RESET_CONFIRM="${r.confirm}"\``);
  return `${out.join("\n\n")}\n`;
}

function buildReport(mode, p, extra) {
  const updated = {};
  for (const u of p.updates) updated[u.table] = Math.max(updated[u.table] ?? 0, u.rows);
  return {
    mode, generatedAt: new Date().toISOString(), codeHash: codeHash(), identity: p.identity, schema: p.schema, planHash: p.planHash,
    blockers: p.blockers, risks: p.risks, exposure: p.exposure, counts: p.counts, planned: p.planned,
    updates: p.updates, cascades: p.cascades, order: p.order, stripeIdScan: p.scan,
    tables: p.cat.tables.map((t) => ({ table: t, class: TABLES[t].cls, rows: p.counts[t], deleted: p.planned[t], updated: updated[t] ?? 0, reason: TABLES[t].reason })),
    ...extra,
  };
}

function save(dir, name, r) {
  mkdirSync(dir, { recursive: true });
  const base = join(dir, `${name}-${r.generatedAt.replace(/[:.]/g, "-")}`);
  writeFileSync(`${base}.json`, JSON.stringify(r, null, 2), { flag: "wx", mode: 0o600 });
  writeFileSync(`${base}.md`, markdown(r), { flag: "wx", mode: 0o600 });
  console.log(`Report: ${base}.md`);
}

async function dryRun(o, tgt, a) {
  const reportDir = db.outsideRepo(o["report-dir"], "--report-dir");
  const c = await db.connect(tgt, true);
  try {
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const p = await inspect(c, tgt, a);
    await c.query("ROLLBACK");
    const ready = p.blockers.length === 0;
    const r = buildReport("DRY RUN", p, {
      notice: "Read-only. Nothing was changed.",
      outcome: ready ? "READY FOR APPROVAL" : `NOT READY: ${p.blockers.length} blocker(s)`,
      confirm: ready ? db.confirmPhrase(p.identity, p.planHash) : null,
    });
    save(reportDir, "dry-run", r);
    console.log(r.outcome);
    for (const b of p.blockers) console.log(`  blocker: ${b}`);
  } finally {
    await c.end();
  }
}

function loadBackupRecord(path) {
  const b = JSON.parse(readFileSync(path, "utf8"));
  if (b.kind !== "caretip-live-reset-backup" || b.restoreVerified !== true) refuse("Not a verified record from verify-backup.mjs");
  const age = Date.now() - Date.parse(b.verifiedAt);
  if (!(age >= 0 && age < 24 * 3600_000)) refuse("Backup record is not from the last 24 hours");
  if (!existsSync(b.file)) refuse("Backup file is missing");
  if (db.shaFile(b.file) !== b.sha256) refuse("Backup file does not match its record");
  return b;
}

function writeEncrypted(file, pass, plain) {
  const enc = encryptBuffer(pass, plain);
  const fd = openSync(file, "wx", 0o600);
  try {
    for (let off = 0; off < enc.length; ) off += writeSync(fd, enc, off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const back = readFileSync(file);
  if (!decryptBuffer(pass, back).equals(plain)) refuse("An archive file could not be read back");
  return sha(back);
}

async function archiveTable(c, dir, pass, t, where, expected) {
  const data = await rows(c, `SELECT to_jsonb(x) j FROM (SELECT * FROM ${q(t)} WHERE ${where}) x`);
  if (data.length !== expected) refuse(`Archive of ${t}: expected ${expected} rows, read ${data.length}`);
  const gz = gzipSync(data.map(({ j }) => `${JSON.stringify(Object.fromEntries(Object.entries(j).map(([k, v]) => [k, REDACT.test(k) && v !== null ? "[only in backup]" : v])))}\n`).join(""));
  if (gunzipSync(gz).toString("utf8").split("\n").filter(Boolean).length !== expected) refuse(`Archive of ${t} is incomplete`);
  const file = join(dir, `${t}.jsonl.gz.enc`);
  return { table: t, file, rows: expected, sha256: writeEncrypted(file, pass, gz) };
}

async function execute(o, tgt, a) {
  for (const k of ["approvals", "dry-run-report", "backup-record", "archive-dir"]) if (!o[k]) refuse(`--execute needs --${k}`);
  const reportDir = db.outsideRepo(o["report-dir"], "--report-dir");
  const archiveDir = db.outsideRepo(o["archive-dir"], "--archive-dir");
  if (existsSync(archiveDir)) refuse("--archive-dir must not exist yet");
  const dry = JSON.parse(readFileSync(o["dry-run-report"], "utf8"));
  if (dry.mode !== "DRY RUN" || !Array.isArray(dry.blockers) || dry.blockers.length) refuse("The dry-run report is missing or had blockers");
  const age = Date.now() - Date.parse(dry.generatedAt);
  if (!(age >= 0 && age < 2 * 3600_000)) refuse("The dry-run report is not from the last 2 hours");
  if (process.env.CARETIP_RESET_CONFIRM !== db.confirmPhrase(dry.identity, dry.planHash)) refuse("CARETIP_RESET_CONFIRM does not match the approved plan");
  const pass = passphrase();
  if (dry.codeHash !== codeHash()) refuse("The script changed since the dry run");
  if (!db.isLoopback(tgt.host)) {
    if (!o["rehearsal-record"]) refuse("--execute on a remote database needs --rehearsal-record");
    const rec = JSON.parse(readFileSync(o["rehearsal-record"], "utf8"));
    if (rec.kind !== "caretip-live-reset-rehearsal" || rec.failed !== 0 || !(rec.passed > 0)) refuse("Not a passing rehearsal record");
    if (rec.codeHash !== codeHash()) refuse("The rehearsal tested a different version of the script");
  }
  const backup = loadBackupRecord(o["backup-record"]);

  const c = await db.connect(tgt, false);
  let p;
  let stage = "identity";
  let commitSent = false;
  const archive = [];
  const checks = [];
  const finish = (outcome, notice) => {
    if (p) save(reportDir, "execute", buildReport("EXECUTE", p, { notice, outcome, stage, archive, checks, backup: { file: backup.file, sha256: backup.sha256 } }));
  };
  try {
    db.assertTarget(await db.identity(c, tgt), a);
    await c.query("BEGIN");
    stage = "lock";
    const names = (await db.catalog(c)).tables;
    await c.query(`LOCK TABLE ${names.map(q).join(", ")} IN SHARE ROW EXCLUSIVE MODE`);
    stage = "re-inspect";
    p = await inspect(c, tgt, a);
    db.assertTarget(p.identity, a);
    if (p.blockers.length) refuse(`Blocked: ${p.blockers.join("; ")}`);
    if (p.planHash !== dry.planHash) refuse("Data, schema or plan changed since the dry run: run it again");
    if (backup.contentFingerprint !== p.identity.contentFingerprint) refuse("The backup is from another database");
    const diff = p.cat.tables.filter((t) => backup.counts[t] !== p.counts[t]);
    if (diff.length) refuse(`The backup does not match current row counts: ${diff.join(", ")}`);
    const hashes = await db.contentHashes(c, p.cat);
    const changed = p.cat.tables.filter((t) => backup.hashes?.[t] !== hashes[t]);
    if (changed.length) refuse(`Rows changed since the backup: ${changed.join(", ")}`);

    // Columns the plan may change on kept rows: declared updates and SET NULL links.
    const omit = {};
    for (const u of p.updates) for (const m of u.set.matchAll(/(?:^|,)"([a-z_]+)"=/g)) (omit[u.table] ??= new Set()).add(m[1]);
    for (const x of p.cascades) if (x.setNull) (omit[x.child] ??= new Set()).add(x.column);
    const where = Object.fromEntries(p.cat.tables.map((t) => [t, p.pred[t] === null ? "TRUE" : `NOT ((${p.pred[t]}) IS TRUE)`]));
    const keptBefore = await db.contentHashes(c, p.cat, { where, omit });

    stage = "archive";
    privateDir(archiveDir);
    assertFreeSpace(archiveDir, Math.max(5e8, 10 * (await num(c, "SELECT pg_database_size(current_database()) n"))));
    for (const t of p.order) if (p.planned[t]) archive.push(await archiveTable(c, archiveDir, pass, t, p.pred[t], p.planned[t]));
    // Stripe references removed from kept rows, so old test objects stay traceable.
    const links = await rows(c, `SELECT b.id business_id, b.stripe_account_id, b.stripe_customer_id, b.subscription_tier::text tier, to_jsonb(s) subscription FROM businesses b LEFT JOIN subscriptions s ON s.business_id=b.id ORDER BY 1`);
    writeEncrypted(join(archiveDir, "unlinked-stripe-references.json.enc"), pass, Buffer.from(JSON.stringify(links, null, 2)));
    writeFileSync(join(archiveDir, "MANIFEST.json"), JSON.stringify({ identity: p.identity, planHash: p.planHash, archive }, null, 2), { flag: "wx", mode: 0o600 });

    stage = "delete";
    for (const t of p.order) {
      const r = await c.query(`DELETE FROM ${q(t)} WHERE ${p.pred[t]}`);
      if (r.rowCount !== p.planned[t]) refuse(`${t}: expected to delete ${p.planned[t]}, deleted ${r.rowCount}`);
    }
    stage = "update";
    for (const u of p.updates) {
      const r = await c.query(`UPDATE ${q(u.table)} SET ${u.set} WHERE ${u.where}`);
      if (r.rowCount !== u.rows) refuse(`${u.id}: expected ${u.rows} row(s), changed ${r.rowCount}`);
    }

    stage = "check";
    const untouchedAfter = await db.contentHashes(c, { tables: UNTOUCHED });
    for (const t of UNTOUCHED) if (untouchedAfter[t] !== hashes[t]) refuse(`${t} must stay untouched but its rows changed`);
    checks.push(`untouched, every row identical: ${UNTOUCHED.join(", ")}`);
    const after = await db.countAll(c, p.cat);
    for (const t of p.cat.tables) if (after[t] !== p.counts[t] - p.planned[t]) refuse(`${t}: unexpected row count ${after[t]}`);
    checks.push("every table has exactly the planned row count");
    const keptAfter = await db.contentHashes(c, p.cat, { omit });
    for (const t of p.cat.tables) if (keptAfter[t] !== keptBefore[t]) refuse(`${t}: a kept row changed outside the plan`);
    checks.push("every kept row in every table is identical except in the columns the plan changes");
    const orphans = await db.fkOrphans(c, p.cat);
    if (orphans.length) refuse(`Foreign key orphans: ${orphans.join(", ")}`);
    checks.push(`${p.cat.fks.length} foreign keys have no orphans`);
    const schema = await db.schemaFingerprint(c);
    const moved = Object.keys(schema.sections).filter((k) => schema.sections[k] !== p.schema.sections[k]);
    if (moved.length) refuse(`Schema changed: ${moved.join(", ")}`);
    checks.push(`schema unchanged: ${Object.keys(schema.sections).join(", ")}`);
    for (const [label, sql] of invariants(a)) {
      if (await num(c, sql)) refuse(`Check failed: ${label}`);
      checks.push(label);
    }
    stage = "commit";
    commitSent = true;
    await c.query("COMMIT");
    stage = "done";
  } catch (err) {
    if (commitSent) {
      finish("UNKNOWN: the connection failed during COMMIT", "Run verify.mjs to see whether the commit was applied. Do not rerun blindly.");
      throw err;
    }
    await c.query("ROLLBACK").catch(() => undefined);
    finish(`ROLLED BACK at ${stage}: ${err.message}`, "Nothing was changed. Archive files, if any, are copies of rows that still exist.");
    throw err;
  } finally {
    await c.end().catch(() => undefined);
  }
  finish("COMMITTED", "The reset was applied in one transaction.");
  console.log("COMMITTED. Now run verify.mjs.");
}

try {
  const o = db.args(process.argv.slice(2), { execute: "flag", approvals: "v", "report-dir": "v", "dry-run-report": "v", "backup-record": "v", "archive-dir": "v", "rehearsal-record": "v" });
  if (!o["report-dir"]) refuse("--report-dir is required");
  const tgt = db.target();
  const a = o.approvals ? db.loadApprovals(o.approvals) : null;
  await (o.execute ? execute(o, tgt, a) : dryRun(o, tgt, a));
} catch (err) {
  db.fail(err);
}
