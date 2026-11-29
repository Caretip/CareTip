/**
 * Operator safety for the read-only historical partial-refund assessment (review L7).
 *
 * Classifies the database a script is about to read, from DATABASE_URL, WITHOUT exposing credentials:
 * only the host, port and database name are ever returned or printed (never user, password or query).
 *
 *   local   — loopback (127.0.0.1, ::1, localhost): a disposable or developer database
 *   hosted  — Supabase (pooler.supabase.com, *.supabase.co): treat as production/shared
 *   remote  — any other host: unknown, treat as production/shared
 *   missing — no usable DATABASE_URL
 *
 * Anything but `local` needs an explicit confirmation flag naming the class
 * (`--confirm-hosted-read-only` / `--confirm-remote-read-only`), so a command copied from a runbook
 * cannot silently read production data from the wrong shell.
 */
export type DatabaseTargetKind = "local" | "hosted" | "remote" | "missing";

export type DatabaseTarget = {
  kind: DatabaseTargetKind;
  host: string | null;
  port: string | null;
  database: string | null;
};

export function classifyDatabaseTarget(url: string | undefined | null): DatabaseTarget {
  const raw = url?.trim() ?? "";
  if (!raw) return { kind: "missing", host: null, port: null, database: null };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { kind: "missing", host: null, port: null, database: null };
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol)) return { kind: "missing", host: null, port: null, database: null };
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const port = parsed.port || null;
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, "")) || null;
  const kind: DatabaseTargetKind =
    host === "127.0.0.1" || host === "::1" || host === "localhost"
      ? "local"
      : host.endsWith(".supabase.com") || host.endsWith(".supabase.co")
        ? "hosted"
        : "remote";
  return { kind, host, port, database };
}

export function confirmationFlagFor(kind: DatabaseTargetKind): string | null {
  if (kind === "hosted") return "--confirm-hosted-read-only";
  if (kind === "remote") return "--confirm-remote-read-only";
  return null;
}

/** Credential-free one-line description: `target=hosted host=… port=… db=…`. */
export function describeDatabaseTarget(t: DatabaseTarget): string {
  return `target=${t.kind} host=${t.host ?? "-"} port=${t.port ?? "-"} db=${t.database ?? "-"}`;
}
