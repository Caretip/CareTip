#!/usr/bin/env node
/**
 * Read-only check after the reset, before Live traffic is opened.
 *   node scripts/live-reset/verify.mjs --approvals <file> --before <dry-run json>
 */
import { readFileSync } from "node:fs";
import * as db from "./db.mjs";
import { invariants } from "./plan.mjs";
import { HISTORY_TABLES, TABLES } from "./tablePlan.mjs";

try {
  const o = db.args(process.argv.slice(2), { approvals: "v", before: "v" });
  if (!o.approvals || !o.before) db.refuse("--approvals and --before are required");
  const a = db.loadApprovals(o.approvals);
  const before = JSON.parse(readFileSync(o.before, "utf8"));
  const tgt = db.target();
  const c = await db.connect(tgt, true);
  let failed = 0;
  const line = (ok, label, detail = "") => {
    if (!ok) failed += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `: ${detail}` : ""}`);
  };
  try {
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await db.assertFullVisibility(c);
    const id = await db.identity(c, tgt);
    db.assertTarget(id, a);
    line(id.contentFingerprint === before.identity.contentFingerprint, "same database as the dry run");
    const cat = await db.catalog(c);
    line(true, `all ${cat.tables.length} expected tables exist`);
    const schema = await db.schemaFingerprint(c);
    for (const k of Object.keys(schema.sections)) line(schema.sections[k] === before.schema.sections[k], `unchanged: ${k}`);
    for (const [label, sql] of invariants(a)) {
      const n = await db.num(c, sql);
      line(n === 0, label, n ? String(n) : "");
    }
    const orphans = await db.fkOrphans(c, cat);
    line(!orphans.length, `${cat.fks.length} foreign keys have no orphans`, orphans.join(", "));
    for (const [t, spec] of Object.entries(TABLES)) {
      if (spec.rule !== "none") continue;
      const n = await db.num(c, `SELECT count(*) n FROM ${db.q(t)}`);
      line(n >= before.counts[t], `${t} preserved`, `${before.counts[t]} -> ${n}`);
    }
    for (const x of (await db.stripeIdScan(c)).filter((y) => !HISTORY_TABLES.has(y.table))) {
      console.log(`WARN  Stripe-looking ids remain in ${x.table}.${x.column}: ${x.rows} row(s). Review it`);
    }
    await c.query("ROLLBACK");
  } finally {
    await c.end();
  }
  console.log(failed ? `${failed} check(s) FAILED` : "ALL CHECKS PASSED");
  process.exitCode = failed ? 1 : 0;
} catch (err) {
  db.fail(err);
}
