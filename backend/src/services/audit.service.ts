import { prisma } from "../prisma.js";
import { scheduledPayoutRuntimeTestHooksEnabled } from "../lib/scheduledPayoutRuntimeTestHooks.js";
import { logServerError } from "../utils/httpErrors.js";
import { isTestProcess } from "../databaseUrl.js";
import { ipPrefixForLog, resolveClientIp } from "../lib/clientIp.js";

/** Thrown when a required financial admin audit row could not be persisted. */
export class AuditLogWriteError extends Error {
  constructor() {
    super("audit_log_write_failed");
    this.name = "AuditLogWriteError";
  }
}

/**
 * Append-only audit trail for platform admin and other sensitive actions.
 * Failures are swallowed so logging never breaks the main request.
 */
export async function writeAuditLog(input: {
  /** Null when actor was anonymized/detached (Slice D / T-F03-b). */
  userId: string | null;
  action: string;
  metadata?: string | null;
}): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        userId: input.userId,
        action: input.action,
        metadata: input.metadata ?? undefined,
      },
    });
  } catch {
    /* ignore — audit must not break primary flow */
  }
}

let writeAuditLogStrictOverride: ((input: {
  userId: string | null;
  action: string;
  metadata?: string | null;
}) => Promise<void>) | null = null;

/** Test-only: avoid database writes in isolated runtime scripts. */
export function __setWriteAuditLogStrictForTests(
  fn: ((input: {
    userId: string | null;
    action: string;
    metadata?: string | null;
  }) => Promise<void>) | null,
): void {
  if (!scheduledPayoutRuntimeTestHooksEnabled()) {
    return;
  }
  writeAuditLogStrictOverride = fn;
}

/**
 * Required audit for platform scheduled-payout financial mutations.
 * Callers must not report success to the client if this throws (mutation may already have occurred).
 */
export async function writeAuditLogStrict(input: {
  userId: string | null;
  action: string;
  metadata?: string | null;
}): Promise<void> {
  if (writeAuditLogStrictOverride && scheduledPayoutRuntimeTestHooksEnabled()) {
    await writeAuditLogStrictOverride(input);
    return;
  }
  if (simulateStrictAuditOutage && isTestProcess()) {
    logServerError("audit.writeStrict", new Error("simulated audit outage"), { action: input.action });
    throw new AuditLogWriteError();
  }
  try {
    await prisma.auditLog.create({
      data: {
        userId: input.userId,
        action: input.action,
        metadata: input.metadata ?? undefined,
      },
    });
  } catch (err) {
    logServerError("audit.writeStrict", err, { action: input.action });
    throw new AuditLogWriteError();
  }
}

let simulateStrictAuditOutage = false;

/** Test processes only: make every strict audit write fail, to prove fail-closed behaviour. */
export function __simulateStrictAuditOutageForTests(on: boolean): void {
  simulateStrictAuditOutage = on && isTestProcess();
}

/**
 * Request context for security audit entries: coarse network prefix and a shortened User-Agent.
 * Never the full IP, never headers that carry credentials, never request bodies.
 */
export function auditRequestContext(req: { ip?: string; headers?: Record<string, unknown>; get?(name: string): string | undefined }): {
  ipPrefix: string | null;
  userAgent: string | null;
} {
  let ipPrefix: string | null = null;
  try {
    ipPrefix = ipPrefixForLog(resolveClientIp(req as never)) || null;
  } catch {
    ipPrefix = null;
  }
  const ua = typeof req.get === "function" ? req.get("user-agent") : undefined;
  return { ipPrefix, userAgent: ua ? ua.slice(0, 200) : null };
}
