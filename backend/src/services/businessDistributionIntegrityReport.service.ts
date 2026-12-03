/**
 * Business-distribution integrity: admin report + alerting on top of the read-only scan in
 * businessDistributionIntegrity.service.ts. Nothing here writes money, ledger or Stripe state; the
 * only write is the once-per-day alert lease.
 *
 *   buildBusinessDistributionIntegrityReport   live scan grouped per business, for Super Admin.
 *   alertOnBusinessDistributionIntegrity       Sentry alert (counts and issue codes only) when the
 *                                              daily scan finds issues or could not cover all rows;
 *                                              at most once per UTC day across all instances.
 */
import { prisma } from "../prisma.js";
import { tryAcquirePaymentOperationLease } from "../lib/payments/operationLease.js";
import { captureServerException } from "../instrument/sentry.js";
import {
  scanBusinessDistributionLedgerWithCoverage,
  type BusinessDistributionIntegrityIssue,
  type BusinessDistributionIntegrityIssueCode,
  type BusinessDistributionScanCoverage,
} from "./businessDistributionIntegrity.service.js";

/** Issues listed per business in the admin report; counts always cover every issue. */
export const INTEGRITY_REPORT_ISSUES_PER_BUSINESS = 50;

export type BusinessDistributionIntegrityReportBusiness = {
  businessId: string | null;
  businessName: string | null;
  issueCount: number;
  codes: Partial<Record<BusinessDistributionIntegrityIssueCode, number>>;
  issues: BusinessDistributionIntegrityIssue[];
};

export type BusinessDistributionIntegrityReport = {
  generatedAt: string;
  issueCount: number;
  codes: Partial<Record<BusinessDistributionIntegrityIssueCode, number>>;
  coverage: BusinessDistributionScanCoverage;
  businesses: BusinessDistributionIntegrityReportBusiness[];
};

function countCodes(issues: BusinessDistributionIntegrityIssue[]) {
  const codes: Partial<Record<BusinessDistributionIntegrityIssueCode, number>> = {};
  for (const issue of issues) codes[issue.code] = (codes[issue.code] ?? 0) + 1;
  return codes;
}

export function groupIntegrityIssues(
  issues: BusinessDistributionIntegrityIssue[],
  coverage: BusinessDistributionScanCoverage,
  names: Map<string, string>,
  now: Date = new Date(),
): BusinessDistributionIntegrityReport {
  const byBusiness = new Map<string | null, BusinessDistributionIntegrityIssue[]>();
  for (const issue of issues) {
    const list = byBusiness.get(issue.businessId) ?? [];
    list.push(issue);
    byBusiness.set(issue.businessId, list);
  }
  const businesses = [...byBusiness.entries()]
    .map(([businessId, list]) => ({
      businessId,
      businessName: businessId ? names.get(businessId) ?? null : null,
      issueCount: list.length,
      codes: countCodes(list),
      issues: list.slice(0, INTEGRITY_REPORT_ISSUES_PER_BUSINESS),
    }))
    .sort((a, b) => b.issueCount - a.issueCount || (a.businessName ?? "").localeCompare(b.businessName ?? ""));
  return {
    generatedAt: now.toISOString(),
    issueCount: issues.length,
    codes: countCodes(issues),
    coverage,
    businesses,
  };
}

/** Live, read-only scan of all businesses, grouped for the Super Admin view. */
export async function buildBusinessDistributionIntegrityReport(): Promise<BusinessDistributionIntegrityReport> {
  const { issues, coverage } = await scanBusinessDistributionLedgerWithCoverage();
  const ids = [...new Set(issues.map((i) => i.businessId).filter((id): id is string => !!id))];
  const rows = ids.length
    ? await prisma.business.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })
    : [];
  return groupIntegrityIssues(issues, coverage, new Map(rows.map((r) => [r.id, r.name])));
}

/**
 * Alert once per UTC day when the scan found issues or its capped queries were truncated (then a
 * clean result is not proof of health). Carries counts and issue codes only: no names, amounts or
 * identifiers. Returns whether this call sent the alert.
 */
export async function alertOnBusinessDistributionIntegrity(
  issues: BusinessDistributionIntegrityIssue[],
  coverage: BusinessDistributionScanCoverage,
  now: Date = new Date(),
): Promise<boolean> {
  if (issues.length === 0 && coverage.complete) return false;
  const day = now.toISOString().slice(0, 10);
  const lease = await tryAcquirePaymentOperationLease(`distribution_integrity_alert:${day}`, 26 * 3_600_000);
  if (!lease) return false; // already alerted today (here or on another instance)
  const businesses = new Set(issues.map((i) => i.businessId ?? "none")).size;
  const context = {
    issueCount: issues.length,
    businessCount: issues.length ? businesses : 0,
    codes: countCodes(issues),
    coverageComplete: coverage.complete,
  };
  console.error("[businessDistributionIntegrity] issues found", context);
  captureServerException(
    new Error(
      issues.length
        ? `Business distribution integrity: ${issues.length} issue(s) found`
        : "Business distribution integrity: scan incomplete (row caps reached)",
    ),
    context,
  );
  return true;
}
