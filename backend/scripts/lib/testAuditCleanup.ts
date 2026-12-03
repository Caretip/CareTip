import type { Prisma, PrismaClient } from "@prisma/client";

/**
 * Disposable test databases only. Since admin security phase 2, audit_logs is append-only at the
 * database (trigger refuses DELETE/UPDATE). Test fixtures still need to clean up after themselves, so
 * this runs the delete as the local superuser with triggers skipped for one transaction
 * (session_replication_role = replica). That setting needs superuser rights: the application's
 * production role cannot use this path, and no production code calls it.
 */
export async function deleteAuditLogsForTest(
  prisma: PrismaClient,
  args: { where?: Prisma.AuditLogWhereInput },
): Promise<Prisma.BatchPayload> {
  const [, result] = await prisma.$transaction([
    prisma.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
    prisma.auditLog.deleteMany(args),
  ]);
  return result;
}
