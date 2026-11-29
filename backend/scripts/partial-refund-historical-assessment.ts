/**
 * READ-ONLY historical assessment of partial-refund allocations (decision 5).
 *
 *   npm run assess:partial-refunds                                   # local/disposable database
 *   npm run assess:partial-refunds -- --json=report.json             # also a local JSON file (no DB write)
 *   npm run assess:partial-refunds -- --confirm-hosted-read-only     # required for a Supabase (hosted) target
 *   npm run assess:partial-refunds -- --confirm-remote-read-only     # required for any other non-local target
 *
 * - Before anything connects, the first line shows the database target class, host, port and database
 *   name, and the Stripe key mode. It never prints credentials. A hosted or remote target is refused
 *   (exit 3) unless the matching confirmation flag is given (review L7).
 * - Database: one `SET TRANSACTION READ ONLY` transaction (PostgreSQL rejects any write).
 * - Stripe: application-fee reads only (destination charges). No refunds, transfers or reversals.
 * - Output: counts, cents, classifications and id suffixes only — no names, emails, keys or URLs.
 * - There is no write mode. Correcting history is a separate operation that needs owner approval
 *   and a documented plan (docs/finance/partial-refund-policy-proposal.md §8).
 */
import "../src/loadEnv.js";
import { writeFileSync } from "node:fs";
import { classifyDatabaseTarget, confirmationFlagFor, describeDatabaseTarget } from "../src/services/finance/assessmentTarget.js";
import { stripeSecretKeyMode } from "../src/utils/stripeKeyMode.js";

const args = process.argv.slice(2);
const jsonArg = args.find((a) => a.startsWith("--json="))?.slice("--json=".length);
const target = classifyDatabaseTarget(process.env.DATABASE_URL);
console.log(`[partial-refund-assessment] read-only ${describeDatabaseTarget(target)} stripeKey=${stripeSecretKeyMode()}`);

if (target.kind === "missing") {
  console.error("[partial-refund-assessment] refused: DATABASE_URL is not set to a PostgreSQL URL.");
  process.exit(3);
}
const flag = confirmationFlagFor(target.kind);
if (flag && !args.includes(flag)) {
  console.error(
    `[partial-refund-assessment] refused: the target is ${target.kind} (treated as production/shared data). ` +
      `The assessment only reads, but re-run with ${flag} if you intend to read this database. Owner authorisation required.`,
  );
  process.exit(3);
}

const { prisma } = await import("../src/prisma.js");
const { assessHistoricalPartialRefunds } = await import("../src/services/finance/partialRefundHistoricalAssessment.service.js");
const eur = (c: number) => (c / 100).toFixed(2);

const report = await assessHistoricalPartialRefunds();
console.log(`  tips=${report.tipsAssessed}`);
console.log(`  classes: ${Object.entries(report.byClass).map(([k, v]) => `${k}=${v}`).join(" ")}`);
for (const t of report.totals) {
  console.log(`  ${t.currency}: tips=${t.tips} payable_share_diff=${eur(t.payableShareDifferenceCents)} fee_share_diff=${eur(t.feeShareDifferenceCents)}`);
}
for (const t of report.tips.filter((x) => x.classification !== "already_correct").slice(0, 200)) {
  console.log(
    `  ${t.classification.padEnd(20)} payable …${t.payableId.slice(-8)} ${t.chargeModel} gross=${t.grossCents} refunded=${t.refundedGrossCents}` +
      ` existing=${t.existing.payableShareCents}/${t.existing.feeShareCents} proposed=${t.proposed ? `${t.proposed.payableShareCents}/${t.proposed.feeShareCents}` : "?"}` +
      `${t.reasons.length ? ` reasons=${t.reasons.join(",")}` : ""}`,
  );
}
if (jsonArg) {
  writeFileSync(jsonArg, JSON.stringify(report, null, 2));
  console.log(`  JSON report written to ${jsonArg} (local file only)`);
}
await prisma.$disconnect();
