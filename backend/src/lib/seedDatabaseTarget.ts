/**
 * Where a seed script is about to write, decided from the actual database — not from NODE_ENV.
 * (Admin security phase 1, 2026-12-03: F1 / F5.)
 *
 * Two checks, both must say "local" for a database to count as local:
 *   1. the host in DATABASE_URL is loopback (localhost, 127.0.0.1, ::1), and
 *   2. the connected server itself reports a loopback address (`inet_server_addr()`), or none
 *      (a Unix socket on this machine). A tunnel or DNS trick cannot pass both.
 *
 * Rules:
 *   - Demo seeds (public demo credentials, synthetic businesses): local databases only. No override.
 *   - Admin provisioning seeds: local databases freely; any other database only when the operator
 *     names its exact hostname in ADMIN_SEED_TARGET_HOST (a plain "1"/"true" is rejected, and a
 *     stale value for a different host does nothing) AND its Supabase project reference in
 *     ADMIN_SEED_PROJECT_REF. The hostname alone is not enough: every Supabase project in a region
 *     shares the same pooler hostname (aws-N-<region>.pooler.supabase.com); the pooler picks the
 *     project from the user name, postgres.<project-ref>. Direct connections carry the reference in
 *     the hostname instead (db.<project-ref>.supabase.co). Both are read from DATABASE_URL without
 *     connecting, and no value is ever printed.
 */

export type DatabaseTarget = {
  /** Hostname from DATABASE_URL (lower case); empty when it cannot be parsed. */
  urlHost: string;
  /** What the connected server reports as its own address; null over a Unix socket. */
  serverAddress: string | null;
  isLocal: boolean;
  /** Supabase project reference from DATABASE_URL (pooler user name or direct hostname); null otherwise. */
  projectRef: string | null;
};

type RawQueryClient = {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function databaseUrlHost(rawUrl: string | undefined | null): string {
  const raw = String(rawUrl ?? "").trim();
  if (!raw) return "";
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(h) || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/** Supabase project references are 20 lower-case characters. */
const PROJECT_REF_PATTERN = /^[a-z0-9]{20}$/;

export function isValidSupabaseProjectRef(value: string | undefined | null): boolean {
  return PROJECT_REF_PATTERN.test(String(value ?? "").trim());
}

/**
 * The Supabase project a DATABASE_URL connects to, or null when it cannot be determined:
 *   pooler: postgresql://postgres.<ref>:…@aws-N-<region>.pooler.supabase.com:<port>/postgres
 *   direct: postgresql://postgres:…@db.<ref>.supabase.co:5432/postgres
 * Anything else (other hosts, a pooler user name without exactly one valid reference) → null.
 */
export function supabaseProjectRefFromUrl(rawUrl: string | undefined | null): string | null {
  const raw = String(rawUrl ?? "").trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host.endsWith(".pooler.supabase.com")) {
    let user = "";
    try {
      user = decodeURIComponent(url.username);
    } catch {
      return null;
    }
    const parts = user.split(".");
    if (parts.length !== 2 || !parts[0]) return null;
    const ref = parts[1].toLowerCase();
    return PROJECT_REF_PATTERN.test(ref) ? ref : null;
  }
  const direct = /^db\.([a-z0-9]+)\.supabase\.co$/.exec(host);
  if (direct && PROJECT_REF_PATTERN.test(direct[1])) return direct[1];
  return null;
}

export async function resolveDatabaseTarget(
  db: RawQueryClient,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DatabaseTarget> {
  const urlHost = databaseUrlHost(env.DATABASE_URL);
  // A non-local URL is decided without connecting: a refused seed never opens a connection to it.
  const projectRef = supabaseProjectRefFromUrl(env.DATABASE_URL);
  if (!isLoopbackHost(urlHost)) return { urlHost, serverAddress: null, isLocal: false, projectRef };
  const rows = await db.$queryRaw<Array<{ addr: string | null }>>`SELECT inet_server_addr()::text AS addr`;
  const serverAddress = rows[0]?.addr ? rows[0].addr.split("/")[0] : null;
  const serverLocal = serverAddress === null || isLoopbackHost(serverAddress);
  return { urlHost, serverAddress, isLocal: isLoopbackHost(urlHost) && serverLocal, projectRef };
}

export class SeedTargetRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeedTargetRefusedError";
  }
}

/** Demo seeds: local databases only, never hosted or production. */
export async function assertDemoSeedTarget(db: RawQueryClient, env: NodeJS.ProcessEnv = process.env): Promise<DatabaseTarget> {
  const target = await resolveDatabaseTarget(db, env);
  if (!target.isLocal) {
    throw new SeedTargetRefusedError(
      "Refusing to run the demo seed: it only runs against a local database (loopback host and server). " +
        "Use a disposable local PostgreSQL, e.g. CARETIP_ISOLATED_POSTGRES_URL=... node scripts/safe-test.mjs db:seed.",
    );
  }
  return target;
}

/**
 * Checks a non-local target without connecting: exact hostname (ADMIN_SEED_TARGET_HOST) and exact
 * Supabase project (ADMIN_SEED_PROJECT_REF). Throws SeedTargetRefusedError; messages never contain
 * the URL, the user name or the reference values.
 */
export function assertNonLocalAdminSeedIdentity(env: NodeJS.ProcessEnv = process.env): { urlHost: string; projectRef: string } {
  const urlHost = databaseUrlHost(env.DATABASE_URL);
  const ack = env.ADMIN_SEED_TARGET_HOST?.trim().toLowerCase() ?? "";
  if (!ack || ack === "1" || ack === "true" || ack === "yes" || ack !== urlHost) {
    throw new SeedTargetRefusedError(
      "Refusing to provision admins on a non-local database. If this is intended, set " +
        "ADMIN_SEED_TARGET_HOST to the exact hostname of DATABASE_URL.",
    );
  }
  const expected = env.ADMIN_SEED_PROJECT_REF?.trim().toLowerCase() ?? "";
  if (!isValidSupabaseProjectRef(expected)) {
    throw new SeedTargetRefusedError(
      "Refusing to provision admins on a non-local database: set ADMIN_SEED_PROJECT_REF to the " +
        "20-character Supabase project reference of the intended project.",
    );
  }
  const actual = supabaseProjectRefFromUrl(env.DATABASE_URL);
  if (!actual) {
    throw new SeedTargetRefusedError(
      "Refusing to provision admins: the Supabase project of DATABASE_URL cannot be determined " +
        "(expected a pooler user name postgres.<project-ref> or a db.<project-ref>.supabase.co host).",
    );
  }
  if (actual !== expected) {
    throw new SeedTargetRefusedError(
      "Refusing to provision admins: DATABASE_URL belongs to a different Supabase project than ADMIN_SEED_PROJECT_REF.",
    );
  }
  return { urlHost, projectRef: actual };
}

/**
 * Admin provisioning seeds: local freely; a non-local database only when ADMIN_SEED_TARGET_HOST
 * names its exact hostname and ADMIN_SEED_PROJECT_REF its exact Supabase project.
 */
export async function assertAdminSeedTarget(db: RawQueryClient, env: NodeJS.ProcessEnv = process.env): Promise<DatabaseTarget> {
  const target = await resolveDatabaseTarget(db, env);
  if (target.isLocal) return target;
  assertNonLocalAdminSeedIdentity(env);
  return target;
}

/** A random initial password: 24 characters, all four character classes the password policy needs. */
export function generateInitialAdminPassword(randomBytes: (n: number) => Buffer): string {
  const sets = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnopqrstuvwxyz", "23456789", "@#$%&*-_=+!?"];
  const all = sets.join("");
  const bytes = randomBytes(64);
  const chars: string[] = sets.map((set, i) => set[bytes[i] % set.length]);
  for (let i = sets.length; chars.length < 24; i++) chars.push(all[bytes[i] % all.length]);
  // Shuffle so the guaranteed classes are not always first.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = bytes[40 + (i % 24)] % (i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}
