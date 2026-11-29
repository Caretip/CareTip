/**
 * Historical scan for audit finding P1-2: succeeded refunds on destination-charge tips whose
 * connected-account transfer was not reversed (Stripe Dashboard refund without "Reverse transfer").
 *
 *   npm run scan:refund-transfer-reversals                 # read-only (default): Stripe reads + DB reads
 *   npm run scan:refund-transfer-reversals -- --record     # also writes evidence + discrepancies
 *
 * - Never reverses a transfer, refunds, or moves money. Stripe access is refunds.retrieve only.
 * - Prints counts, cents and id suffixes only — no names, emails, keys or full ids.
 * - Owner-run against the environment the shell points at. Check DATABASE_URL and the Stripe key
 *   mode before running; `--record` is the only mode that writes to the database.
 */
import "../src/loadEnv.js";
import { prisma } from "../src/prisma.js";
import { checkRefundTransferReversal } from "../src/services/finance/refundTransferReversal.service.js";
import { stripeSecretKeyMode } from "../src/utils/stripeKeyMode.js";

const record = process.argv.includes("--record");
const limitArg = process.argv.find((a) => a.startsWith("--limit="));
const limit = Math.min(Math.max(Number(limitArg?.split("=")[1]) || 5000, 1), 50_000);

const suffix = (id: string | null | undefined) => (id ? `…${id.slice(-8)}` : "-");

const rows = await prisma.$queryRaw<Array<{ stripe_refund_id: string; occurred_at: Date }>>`
  SELECT r.stripe_refund_id, r.occurred_at
  FROM tip_refunds r
  JOIN employee_tip_payables p ON p.transaction_id = r.tip_id
  WHERE r.kind = 'refund'
    AND r.status = 'succeeded'
    AND r.stripe_refund_id IS NOT NULL
    AND p.charge_model IN ('destination_employee', 'destination_business')
  ORDER BY r.occurred_at ASC
  LIMIT ${limit}
`;

console.log(
  `[refund-reversal-scan] mode=${record ? "record" : "read-only"} stripeKey=${stripeSecretKeyMode()} candidates=${rows.length}`,
);

const totals = { ok: 0, missing: 0, short: 0, unverified: 0, other: 0, shortfallCents: 0 };
for (const r of rows) {
  const { outcome, assessment } = await checkRefundTransferReversal({
    stripeRefundId: r.stripe_refund_id,
    source: "historical_scan",
    dryRun: !record,
  });
  if (outcome === "ok") totals.ok += 1;
  else if (outcome === "missing" || outcome === "short") {
    totals[outcome] += 1;
    const shortfall = assessment ? Math.max(0, assessment.expectedCents - assessment.reversedCents) : 0;
    totals.shortfallCents += shortfall;
    console.log(
      `  ${outcome.padEnd(7)} refund ${suffix(r.stripe_refund_id)} ${r.occurred_at.toISOString().slice(0, 10)} expected=${assessment?.expectedCents ?? "?"} reversed=${assessment?.reversedCents ?? "?"} shortfall=${shortfall}`,
    );
  } else if (outcome === "unverified") totals.unverified += 1;
  else totals.other += 1;
}

console.log(
  `[refund-reversal-scan] ok=${totals.ok} missing=${totals.missing} short=${totals.short} unverified=${totals.unverified} other=${totals.other} shortfall_cents=${totals.shortfallCents}`,
);
await prisma.$disconnect();
