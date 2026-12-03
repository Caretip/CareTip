/**
 * Environment and request checks for scripts/createAdmin.js (single platform-admin provisioning).
 *
 * Why this exists: the application's loader (src/loadEnv.ts) applies backend/.env with
 * `override: true`, so a DATABASE_URL typed in the shell is silently replaced by the one in the
 * file. For a script that writes administrator accounts that is unacceptable, so createAdmin.js
 * does not use that loader. It decides its environment here, explicitly:
 *
 *   ADMIN_SEED_ENV_SOURCE=shell  Only the shell / process environment is used. No .env file is read.
 *                                Required for any non-local database (production included).
 *   ADMIN_SEED_ENV_SOURCE=files  (default when unset) Same merge as the app (root .env, then
 *                                backend/.env wins), but only for a local database, and never
 *                                silently: if a file would change a guarded key that the shell set,
 *                                the run is refused as ambiguous.
 *
 * Nothing here connects to a database or prints a value.
 */
import { existsSync, readFileSync } from "node:fs";
import { parse } from "dotenv";
import { databaseUrlHost, isLoopbackHost, SeedTargetRefusedError } from "./seedDatabaseTarget.js";

export type EnvMap = Record<string, string | undefined>;
export type AdminSeedEnvSource = "shell" | "files";

/** Keys that decide where and how the script writes. A file may never change one the shell set. */
export const ADMIN_SEED_GUARDED_KEYS = [
  "DATABASE_URL",
  "DATABASE_USE_SESSION_POOLER",
  "NODE_ENV",
  "ADMIN_SEED_ENV_SOURCE",
  "ADMIN_SEED_TARGET_HOST",
  "ADMIN_SEED_PROJECT_REF",
  "ADMIN_SEED_OPERATOR",
  "ADMIN_SEED_REASON",
  "ADMIN_SEED_CONFIRM_EMAIL",
  "ADMIN_INITIAL_PASSWORD",
  "ALLOW_ADMIN_SEED_IN_PRODUCTION",
  "ALLOW_MULTIPLE_SUPER_ADMINS",
  "ALLOW_ADMIN_PASSWORD_RESET",
] as const;

export type AdminSeedEnvFiles = { rootEnv?: EnvMap; backendEnv?: EnvMap };

/** Reads (parses, never applies) the two .env files the app would load. Missing files are skipped. */
export function readAdminSeedEnvFiles(paths: { root: string; backend: string }): AdminSeedEnvFiles {
  const read = (p: string): EnvMap | undefined => (existsSync(p) ? parse(readFileSync(p)) : undefined);
  return { rootEnv: read(paths.root), backendEnv: read(paths.backend) };
}

function isLocalUrl(url: string | undefined): boolean {
  return isLoopbackHost(databaseUrlHost(url));
}

/**
 * The environment the script runs with. Pure: takes the shell environment and the parsed files,
 * returns a new map, throws SeedTargetRefusedError (message names keys, never values).
 */
export function resolveAdminSeedEnvironment(
  shellEnv: EnvMap,
  files: AdminSeedEnvFiles,
): { env: EnvMap; source: AdminSeedEnvSource } {
  const requested = shellEnv.ADMIN_SEED_ENV_SOURCE?.trim().toLowerCase() || "files";
  if (requested !== "shell" && requested !== "files") {
    throw new SeedTargetRefusedError('ADMIN_SEED_ENV_SOURCE must be "shell" or "files".');
  }

  if (requested === "shell") {
    const env = { ...shellEnv };
    if (!env.DATABASE_URL?.trim()) {
      throw new SeedTargetRefusedError("ADMIN_SEED_ENV_SOURCE=shell: DATABASE_URL must be set in the environment.");
    }
    return { env, source: "shell" };
  }

  // files: the app's precedence (root fills gaps, backend/.env overrides), but never silently.
  const env: EnvMap = { ...shellEnv };
  for (const [k, v] of Object.entries(files.rootEnv ?? {})) if (env[k] === undefined) env[k] = v;
  for (const [k, v] of Object.entries(files.backendEnv ?? {})) env[k] = v;

  const conflicts = ADMIN_SEED_GUARDED_KEYS.filter(
    (k) => shellEnv[k] !== undefined && env[k] !== shellEnv[k],
  );
  if (conflicts.length > 0) {
    throw new SeedTargetRefusedError(
      `Ambiguous configuration: a .env file would replace ${conflicts.join(", ")} set in the shell. ` +
        "Run with ADMIN_SEED_ENV_SOURCE=shell to use only the shell values.",
    );
  }
  if (!env.DATABASE_URL?.trim()) {
    throw new SeedTargetRefusedError("DATABASE_URL is not set.");
  }
  if (!isLocalUrl(env.DATABASE_URL)) {
    throw new SeedTargetRefusedError(
      "A non-local database can only be selected explicitly: run with ADMIN_SEED_ENV_SOURCE=shell " +
        "and supply DATABASE_URL in the environment (no .env file is read then).",
    );
  }
  return { env, source: "files" };
}

export type AdminSeedRequest = {
  email: string;
  /** Operator-chosen initial password (local databases only); otherwise one is generated. */
  suppliedPassword: string | null;
  local: boolean;
  operator: string | null;
  reason: string | null;
  allowMultipleSuperAdmins: boolean;
  allowPasswordReset: boolean;
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Validates the command line and the resolved environment. Production-grade requirements apply to
 * every non-local database regardless of NODE_ENV, and to NODE_ENV=production on any database.
 */
export function validateAdminSeedRequest(env: EnvMap, args: string[]): AdminSeedRequest {
  const refuse = (msg: string): never => {
    throw new SeedTargetRefusedError(msg);
  };
  const email = args[0]?.trim().toLowerCase() ?? "";
  if (!email) refuse("Usage: npm run admin:create[:extra] -- <email>");
  if (!EMAIL_PATTERN.test(email)) refuse("The email address is not valid.");
  if (args.length > 1) {
    refuse("Refusing to run: pass only the email address. Passwords on the command line end up in shell history.");
  }

  const confirm = env.ADMIN_SEED_CONFIRM_EMAIL?.trim().toLowerCase() ?? "";
  if (confirm !== email) {
    refuse("Refusing to run: set ADMIN_SEED_CONFIRM_EMAIL to the same email address (guards against a mistyped target).");
  }

  const local = isLocalUrl(env.DATABASE_URL);
  const productionGrade = !local || env.NODE_ENV === "production";
  const operator = env.ADMIN_SEED_OPERATOR?.trim() || null;
  const reason = env.ADMIN_SEED_REASON?.trim() || null;
  const supplied = env.ADMIN_INITIAL_PASSWORD ?? null;

  if (productionGrade) {
    if (env.ALLOW_ADMIN_SEED_IN_PRODUCTION !== "true") {
      refuse("Refusing to run against a non-local or production database without ALLOW_ADMIN_SEED_IN_PRODUCTION=true.");
    }
    if (!operator || !reason) {
      refuse("Refusing to run: set ADMIN_SEED_OPERATOR and ADMIN_SEED_REASON (written to the audit record).");
    }
  }
  if (!local && supplied !== null) {
    refuse("Refusing to run: on a non-local database the initial password is always generated. Unset ADMIN_INITIAL_PASSWORD.");
  }
  if (supplied !== null && supplied.length < 12) {
    refuse("Refusing to run: ADMIN_INITIAL_PASSWORD must be at least 12 characters.");
  }

  return {
    email,
    suppliedPassword: supplied,
    local,
    operator,
    reason,
    allowMultipleSuperAdmins: env.ALLOW_MULTIPLE_SUPER_ADMINS === "true",
    allowPasswordReset: env.ALLOW_ADMIN_PASSWORD_RESET === "true",
  };
}

/**
 * Guarded keys that changed between two snapshots (names only). strict: any change counts, including
 * a key that was unset and appeared (shell mode: nothing may come from a file). Otherwise only keys
 * that were set before count (files mode: the files were already merged deliberately).
 */
export function guardedKeysChanged(before: EnvMap, after: EnvMap, opts: { strict: boolean }): string[] {
  return ADMIN_SEED_GUARDED_KEYS.filter(
    (k) => (opts.strict || before[k] !== undefined) && before[k] !== after[k],
  );
}

/** Removes connection strings from error text before it is printed. */
export function redactDatabaseUrls(text: string): string {
  return text.replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "<database-url>");
}
