#!/usr/bin/env node
/**
 * Proves that an encrypted backup restores with identical content, and writes the record EXECUTE needs.
 * Read-only. Restore the dump into a disposable loopback database first, with the app stopped since
 * before the dump:
 *   CARETIP_RESTORED_DATABASE_URL=postgresql://…@127.0.0.1/… node scripts/live-reset/verify-backup.mjs \
 *     --file <encrypted backup> --restore-receipt <json> --dry-run-report <json> --out <new record json>
 * EXECUTE compares these row counts and content hashes with the target, so a stale backup is refused.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import * as db from "./db.mjs";

try {
  const o = db.args(process.argv.slice(2), { file: "v", out: "v", "dry-run-report": "v", "restore-receipt": "v" });
  if (!o.file || !o.out || !o["dry-run-report"] || !o["restore-receipt"]) db.refuse("--file, --restore-receipt, --dry-run-report and --out are required");
  const out = db.outsideRepo(o.out, "--out");
  db.outsideRepo(o.file, "--file");
  const tgt = db.target(process.env, "CARETIP_RESTORED_DATABASE_URL");
  if (!db.isLoopback(tgt.host)) db.refuse("The restored copy must be on loopback");
  const dry = JSON.parse(readFileSync(o["dry-run-report"], "utf8"));
  const rc = JSON.parse(readFileSync(o["restore-receipt"], "utf8"));
  if (rc.kind !== "caretip-live-reset-restore" || rc.sha256 !== db.shaFile(o.file)) db.refuse("The restore receipt is for another backup file");
  if (rc.database !== tgt.database || rc.port !== tgt.port) db.refuse("The restore receipt is for another database");
  const c = await db.connect(tgt, true);
  try {
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await db.assertFullVisibility(c);
    const cat = await db.catalog(c);
    const id = await db.identity(c, tgt);
    if (id.contentFingerprint !== dry.identity.contentFingerprint) db.refuse("The restored copy is from another database");
    const counts = await db.countAll(c, cat);
    const diff = cat.tables.filter((t) => counts[t] !== dry.counts[t]);
    if (diff.length) db.refuse(`Restored row counts differ from the dry run: ${diff.join(", ")}`);
    const orphans = await db.fkOrphans(c, cat);
    if (orphans.length) db.refuse(`The restored copy has orphans: ${orphans.join(", ")}`);
    const hashes = await db.contentHashes(c, cat);
    writeFileSync(out, JSON.stringify({ kind: "caretip-live-reset-backup", restoreVerified: true, verifiedAt: new Date().toISOString(), file: resolve(o.file), sha256: db.shaFile(o.file), contentFingerprint: id.contentFingerprint, counts, hashes }, null, 2), { flag: "wx", mode: 0o600 });
    console.log("Backup verified: it restores, same database, same row counts, no orphans.");
  } finally {
    await c.end();
  }
} catch (err) {
  db.fail(err);
}
