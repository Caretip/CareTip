import type { Request, Response } from "express";
import { DateTime } from "luxon";
import { Prisma, TipRefundKind, TipRefundStatus } from "@prisma/client";
import { prisma } from "../prisma.js";
import * as businessService from "../services/business.service.js";
import { parseBusinessTipsFilters, resolveBusinessTipsWhere } from "../services/businessTipsQuery.service.js";
import { logServerError, clientSafeMessage, CLIENT_FALLBACK } from "../utils/httpErrors.js";
import { csvEur, csvRow } from "../utils/csvSafe.js";

/** Rows per database page while streaming. The export itself is never capped. */
export const TIPS_EXPORT_PAGE_SIZE = 1000;

const EXPORT_TIP_SELECT = {
  id: true,
  amount: true,
  status: true,
  createdAt: true,
  employeeId: true,
  stripePaymentIntentId: true,
  employee: { select: { name: true, jobTitle: true } },
  location: { select: { name: true } },
  table: { select: { name: true } },
  employeeTipPayable: {
    select: { platformFeeCents: true, feeRefundedCents: true, refundedCents: true, refundAllocationStatus: true },
  },
} satisfies Prisma.TransactionSelect;
type ExportTipRow = Prisma.TransactionGetPayload<{ select: typeof EXPORT_TIP_SELECT }>;

export const TIPS_EXPORT_FIELDS = [
  "tip_id",
  "amount",
  "status",
  "created_at_utc",
  "created_at_local",
  "created_at_local_day",
  "timezone",
  "employee_id",
  "employee_name",
  "job_title",
  "stripe_payment_intent_id",
  "business_name",
  // Appended 2026-11-28 (audit P3-1): Stripe-confirmed money that went back to the guest.
  "refunded_eur",
  "disputes_lost_eur",
  "net_eur",
  "location_name",
  "table_name",
  // Appended 2026-11-29 (partial-refund policy): how refunds split between payable and CareTip fee.
  "caretip_fee_eur",
  "caretip_fee_refunded_eur",
  "payable_share_refunded_eur",
  "refund_allocation",
] as const;

/**
 * GET /api/transactions/export — complete CSV of the manager's tips (csvExport plan feature, enforced
 * by the route). Accepts the same filters as GET /api/tips/business (status, range=today|week|month|
 * year|custom with fromDate/toDate, employeeId, locationId, tableId, q), so it matches the list.
 *
 * Completeness: rows are read in keyset pages ordered by (created_at, id) and pinned to the moment the
 * export started, so tips arriving meanwhile cannot shift pages (no duplicates, no gaps). The expected
 * row count is sent as X-CareTip-Export-Row-Count; if fewer rows could be written the response is
 * aborted rather than ending as a silently short file.
 */
export async function exportTransactions(req: Request, res: Response) {
  let headersSent = false;
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const business = await businessService.getBusinessByUserId(userId);
    if (!business) {
      return res.status(404).json({ message: "Business not found" });
    }

    const filters = parseBusinessTipsFilters(req.query as Record<string, unknown>, { allowYear: true });
    const { tz, where } = await resolveBusinessTipsWhere(
      business as { id: string; timezone?: string | null },
      filters,
    );
    const exportedAt = new Date();
    const scoped: Prisma.TransactionWhereInput | null = where
      ? { AND: [where, { createdAt: { lte: exportedAt } }] }
      : null;
    const expected = scoped ? await prisma.transaction.count({ where: scoped }) : 0;

    const dateStr = DateTime.now().setZone(tz).toFormat("yyyy-MM-dd");
    const rangeSuffix = filters.range ? `_${filters.range}` : filters.rangeRaw === "custom" ? "_custom" : "";
    const filename = `CareTip_Transactions${rangeSuffix}_${dateStr}.csv`;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-CareTip-Export-Row-Count", String(expected));
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition, X-CareTip-Export-Row-Count");
    res.status(200);
    res.write("﻿" + TIPS_EXPORT_FIELDS.join(",") + "\n");
    headersSent = true;

    let written = 0;
    let cursor: { createdAt: Date; id: string } | null = null;
    while (scoped) {
      const page: ExportTipRow[] = await prisma.transaction.findMany({
        where: cursor
          ? {
              AND: [
                scoped,
                {
                  OR: [
                    { createdAt: { lt: cursor.createdAt } },
                    { createdAt: cursor.createdAt, id: { lt: cursor.id } },
                  ],
                },
              ],
            }
          : scoped,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: TIPS_EXPORT_PAGE_SIZE,
        select: EXPORT_TIP_SELECT,
      });
      if (page.length === 0) break;

      const adjustments = await prisma.tipRefund.groupBy({
        by: ["tipId", "kind", "status"],
        where: {
          tipId: { in: page.map((t) => t.id) },
          OR: [
            { kind: TipRefundKind.refund, status: TipRefundStatus.succeeded },
            { kind: TipRefundKind.dispute, status: TipRefundStatus.lost },
          ],
        },
        _sum: { amountEur: true },
      });
      const refundedCents = new Map<string, number>();
      const lostCents = new Map<string, number>();
      for (const a of adjustments) {
        if (!a.tipId) continue;
        const cents = Math.round(Number(a._sum.amountEur ?? 0) * 100);
        const target = a.kind === TipRefundKind.refund ? refundedCents : lostCents;
        target.set(a.tipId, (target.get(a.tipId) ?? 0) + cents);
      }

      let chunk = "";
      for (const t of page) {
        // tips.created_at is naive UTC wall time; project to venue local for day labels.
        const local = DateTime.fromJSDate(t.createdAt, { zone: "utc" }).setZone(tz);
        const grossCents = Math.round(Number(t.amount) * 100);
        const refunded = refundedCents.get(t.id) ?? 0;
        const lost = lostCents.get(t.id) ?? 0;
        const netCents = t.status === "success" ? Math.max(0, grossCents - refunded - lost) : 0;
        chunk +=
          csvRow([
            t.id,
            csvEur(grossCents / 100),
            t.status,
            t.createdAt.toISOString(),
            local.toFormat("yyyy-MM-dd HH:mm:ss"),
            local.toFormat("yyyy-MM-dd"),
            tz,
            t.employeeId ?? "",
            t.employee?.name ?? "Former team member",
            t.employee?.jobTitle ?? "",
            t.stripePaymentIntentId ?? "",
            business.name,
            csvEur(refunded / 100),
            csvEur(lost / 100),
            csvEur(netCents / 100),
            t.location?.name ?? "",
            t.table?.name ?? "",
            t.employeeTipPayable ? csvEur(t.employeeTipPayable.platformFeeCents / 100) : "",
            t.employeeTipPayable ? csvEur(t.employeeTipPayable.feeRefundedCents / 100) : "",
            t.employeeTipPayable ? csvEur(t.employeeTipPayable.refundedCents / 100) : "",
            t.employeeTipPayable
              ? (t.employeeTipPayable.refundAllocationStatus ?? (t.employeeTipPayable.refundedCents > 0 ? "legacy" : ""))
              : "",
          ]) + "\n";
      }
      written += page.length;
      if (!res.write(chunk)) {
        await new Promise<void>((resolve) => res.once("drain", resolve));
      }
      const last: ExportTipRow = page[page.length - 1]!;
      cursor = { createdAt: last.createdAt, id: last.id };
      if (page.length < TIPS_EXPORT_PAGE_SIZE) break;
    }

    if (written !== expected) {
      // Never hand over a silently incomplete financial export.
      logServerError("transactions.export.incomplete", new Error("row count mismatch"), {
        businessId: business.id,
        expected,
        written,
      });
      res.destroy(new Error("export incomplete"));
      return;
    }
    res.end();
  } catch (err) {
    logServerError("transactions.export", err);
    if (headersSent) {
      res.destroy(err instanceof Error ? err : new Error("export failed"));
      return;
    }
    return res.status(500).json({
      message: clientSafeMessage(err, CLIENT_FALLBACK.exportCsv),
    });
  }
}
