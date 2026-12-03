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
 *     stale value for a different host does nothing). Same convention as
 *     CARETIP_ALLOW_REMOTE_TEST_DATABASE in databaseUrl.ts.
 */

export type DatabaseTarget = {
  /** Hostname from DATABASE_URL (lower case); empty when it cannot be parsed. */
  urlHost: string;
  /** What the connected server reports as its own address; null over a Unix socket. */
  serverAddress: string | null;
  isLocal: boolean;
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

export async function resolveDatabaseTarget(
  db: RawQueryClient,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DatabaseTarget> {
  const urlHost = databaseUrlHost(env.DATABASE_URL);
  // A non-local URL is decided without connecting: a refused seed never opens a connection to it.
  if (!isLoopbackHost(urlHost)) return { urlHost, serverAddress: null, isLocal: false };
  const rows = await db.$queryRaw<Array<{ addr: string | null }>>`SELECT inet_server_addr()::text AS addr`;
  const serverAddress = rows[0]?.addr ? rows[0].addr.split("/")[0] : null;
  const serverLocal = serverAddress === null || isLoopbackHost(serverAddress);
  return { urlHost, serverAddress, isLocal: isLoopbackHost(urlHost) && serverLocal };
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
 * Admin provisioning seeds: local freely; a non-local database only when ADMIN_SEED_TARGET_HOST
 * names its exact hostname.
 */
export async function assertAdminSeedTarget(db: RawQueryClient, env: NodeJS.ProcessEnv = process.env): Promise<DatabaseTarget> {
  const target = await resolveDatabaseTarget(db, env);
  if (target.isLocal) return target;
  const ack = env.ADMIN_SEED_TARGET_HOST?.trim().toLowerCase() ?? "";
  if (!ack || ack === "1" || ack === "true" || ack === "yes" || ack !== target.urlHost) {
    throw new SeedTargetRefusedError(
      "Refusing to provision admins on a non-local database. If this is intended, set " +
        "ADMIN_SEED_TARGET_HOST to the exact hostname of DATABASE_URL.",
    );
  }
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
