/** Encryption, folder permissions and the code fingerprint. No database access. */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, createReadStream, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statfsSync } from "node:fs";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { fileURLToPath } from "node:url";
import { refuse, sha } from "./db.mjs";

const MAGIC = Buffer.from("CTRESET1");
const HEADER = MAGIC.length + 16 + 12;
export const PASS_ENV = "CARETIP_RESET_PASSPHRASE";

export function passphrase(env = process.env) {
  const p = env[PASS_ENV] ?? "";
  if (p.length < 20) refuse(`Set ${PASS_ENV} (at least 20 characters, kept in a password manager). Without it the backup cannot be opened`);
  return p;
}
const key = (pass, salt) => scryptSync(pass, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

/** AES-256-GCM: header (magic, salt, iv), ciphertext, 16-byte tag. */
export function encryptStream(pass) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(pass, salt), iv);
  let started = false;
  const head = (s) => { if (!started) { started = true; s.push(Buffer.concat([MAGIC, salt, iv])); } };
  return new Transform({
    transform(chunk, _e, cb) { head(this); cb(null, cipher.update(chunk)); },
    flush(cb) { head(this); this.push(cipher.final()); this.push(cipher.getAuthTag()); cb(); },
  });
}

export function encryptBuffer(pass, buf) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(pass, salt), iv);
  return Buffer.concat([MAGIC, salt, iv, cipher.update(buf), cipher.final(), cipher.getAuthTag()]);
}

function open(pass, head, tag) {
  if (!head.subarray(0, MAGIC.length).equals(MAGIC)) refuse("Not an encrypted CareTip reset file");
  const d = createDecipheriv("aes-256-gcm", key(pass, head.subarray(MAGIC.length, MAGIC.length + 16)), head.subarray(MAGIC.length + 16, HEADER));
  d.setAuthTag(tag);
  return d;
}

export function decryptBuffer(pass, buf) {
  if (buf.length < HEADER + 16) refuse("Encrypted file is too short");
  const d = open(pass, buf.subarray(0, HEADER), buf.subarray(-16));
  return Buffer.concat([d.update(buf.subarray(HEADER, -16)), d.final()]);
}

/** The returned stream errors at the end when the passphrase is wrong or the file was modified. */
export function decryptFileStream(pass, path) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (size < HEADER + 16) refuse("Encrypted file is too short");
    const head = Buffer.alloc(HEADER);
    const tag = Buffer.alloc(16);
    readSync(fd, head, 0, HEADER, 0);
    readSync(fd, tag, 0, 16, size - 16);
    const d = open(pass, head, tag);
    return { source: createReadStream(path, { start: HEADER, end: size - 17 }), decipher: d };
  } finally {
    closeSync(fd);
  }
}

/** Only the current user and SYSTEM may read the folder. */
export function privateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") return;
  const user = `${process.env.USERDOMAIN ?? "."}\\${process.env.USERNAME ?? ""}`;
  if (!process.env.USERNAME) refuse("USERNAME is not set: folder permissions cannot be restricted");
  const r = spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"), [path, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F"], { encoding: "utf8" });
  if (r.status !== 0) refuse("Folder permissions could not be restricted");
}

export function assertFreeSpace(path, neededBytes) {
  const s = statfsSync(path);
  const free = Number(s.bavail) * Number(s.bsize);
  if (free < neededBytes) refuse(`Not enough disk space: ${Math.round(free / 1e6)} MB free, ${Math.round(neededBytes / 1e6)} MB required`);
  return free;
}

/** Changes whenever any script file changes. EXECUTE on production needs a passing rehearsal of it. */
export function codeHash() {
  const dir = dirname(fileURLToPath(import.meta.url));
  return sha(readdirSync(dir).filter((f) => f.endsWith(".mjs")).sort().map((f) => [f, sha(readFileSync(join(dir, f)))]));
}
