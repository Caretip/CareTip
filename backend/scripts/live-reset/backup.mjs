#!/usr/bin/env node
/**
 * Encrypted backup of the public schema. pg_dump output is encrypted in memory: the dump never
 * reaches the disk unencrypted. The target is only read.
 *
 *   create   CARETIP_RESET_DATABASE_URL, CARETIP_RESET_PASSPHRASE
 *            node scripts/live-reset/backup.mjs --create --dir <folder> --pg-bin <PostgreSQL bin>
 *   restore  into an EMPTY loopback database: CARETIP_RESTORED_DATABASE_URL, CARETIP_RESET_PASSPHRASE
 *            node scripts/live-reset/backup.mjs --restore --file <backup> --receipt <new json> --pg-bin <bin>
 */
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import * as db from "./db.mjs";
import { assertFreeSpace, decryptFileStream, encryptStream, passphrase, privateDir } from "./secure.mjs";

const { refuse } = db;
const exited = (p, name) => new Promise((ok, bad) => {
  let err = "";
  p.stderr.on("data", (d) => { if (err.length < 4000) err += d; });
  p.on("error", bad);
  p.on("close", (code) => (code === 0 ? ok() : bad(new Error(`${name} failed (${code}): ${err.slice(0, 800)}`))));
});
const pgEnv = (t) => ({
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PGPASSWORD: t.config.password, PGCONNECT_TIMEOUT: "15",
  ...(db.isLoopback(t.host) ? {} : { PGSSLMODE: "verify-full", PGSSLROOTCERT: process.env.CARETIP_RESET_CA_FILE ?? refuse("Set CARETIP_RESET_CA_FILE") }),
});
const conn = (t) => ["-h", t.config.host, "-p", String(t.config.port), "-U", t.user, "-d", t.database];

async function create(o) {
  const pass = passphrase();
  const tgt = db.target();
  const dir = db.outsideRepo(o.dir, "--dir");
  const c = await db.connect(tgt, true);
  let bytes;
  try {
    await db.assertFullVisibility(c);
    bytes = await db.num(c, "SELECT pg_database_size(current_database()) n");
  } finally {
    await c.end();
  }
  privateDir(dir);
  assertFreeSpace(dir, Math.max(1e9, bytes * 10));
  const file = join(dir, `caretip-public-${new Date().toISOString().replace(/[:.]/g, "-")}.dump.enc`);
  const p = spawn(join(o["pg-bin"], "pg_dump"), [...conn(tgt), "-Fc", "--schema=public", "--no-password"], { env: pgEnv(tgt), stdio: ["ignore", "pipe", "pipe"] });
  await Promise.all([exited(p, "pg_dump"), pipeline(p.stdout, encryptStream(pass), createWriteStream(file, { flags: "wx", mode: 0o600 }))]);
  console.log(`Encrypted backup: ${file}`);
}

async function restore(o) {
  const pass = passphrase();
  const tgt = db.target(process.env, "CARETIP_RESTORED_DATABASE_URL");
  if (!db.isLoopback(tgt.host)) refuse("Restore is only allowed into a loopback database");
  const receipt = db.outsideRepo(o.receipt, "--receipt");
  if (existsSync(receipt)) refuse("--receipt must not exist yet");
  const c = await db.connect(tgt, false);
  try {
    if (await db.num(c, "SELECT count(*) n FROM pg_class WHERE relnamespace='public'::regnamespace")) refuse("The restore database is not empty");
    // Supabase roles that policies in the dump name. Disposable local cluster only.
    for (const r of ["anon", "authenticated", "service_role", "authenticator", "supabase_admin"]) {
      await c.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${r}') THEN CREATE ROLE ${r} NOLOGIN; END IF; END $$`);
    }
    // The dump brings its own public schema; the database was just checked to be empty.
    await c.query("ALTER SCHEMA public RENAME TO public_unused");
  } finally {
    await c.end();
  }
  const { source, decipher } = decryptFileStream(pass, o.file);
  const p = spawn(join(o["pg-bin"], "pg_restore"), [...conn(tgt), "--no-owner", "--no-acl", "--exit-on-error", "--no-password"], { env: pgEnv(tgt), stdio: ["pipe", "ignore", "pipe"] });
  await Promise.all([exited(p, "pg_restore"), pipeline(source, decipher, p.stdin)]);
  writeFileSync(receipt, JSON.stringify({ kind: "caretip-live-reset-restore", file: resolve(o.file), sha256: db.shaFile(o.file), database: tgt.database, port: tgt.port, restoredAt: new Date().toISOString() }, null, 2), { flag: "wx", mode: 0o600 });
  console.log("Restored: passphrase correct and file unmodified.");
}

try {
  const o = db.args(process.argv.slice(2), { create: "flag", restore: "flag", dir: "v", file: "v", receipt: "v", "pg-bin": "v" });
  if (!o["pg-bin"] || Boolean(o.create) === Boolean(o.restore)) refuse("Use --create or --restore, with --pg-bin");
  if (o.create && !o.dir) refuse("--create needs --dir");
  if (o.restore && (!o.file || !o.receipt)) refuse("--restore needs --file and --receipt");
  await (o.create ? create(o) : restore(o));
} catch (err) {
  db.fail(err);
}
