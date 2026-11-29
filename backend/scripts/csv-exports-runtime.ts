/**
 * Audit P2-3 / P3-3 / P3-4 — complete, tenant-scoped, formula-safe CSV exports.
 *
 *   CARETIP_ISOLATED_POSTGRES_URL=postgresql://…@127.0.0.1:…/db node scripts/safe-test.mjs test:csv-exports
 *
 * Disposable loopback Postgres only; no Stripe. Drives the real controllers with a minimal Express
 * request/response double.
 */
import assert from "node:assert/strict";
import { prisma } from "../src/prisma.js";
import { exportTransactions } from "../src/controllers/transactions.controller.js";
import { getByBusiness } from "../src/controllers/tips.controller.js";
import { exportRefunds } from "../src/controllers/platform.controller.js";
import { csvCell, csvRow } from "../src/utils/csvSafe.js";
import { countCsvRecords, csvExportIsComplete, exportRowCountHeader } from "../../src/app/lib/csvExportIntegrity.js";

let passed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${err instanceof Error ? (err.stack ?? err.message).split("\n").slice(0, 4).join(" | ") : String(err)}`);
  }
}

type Captured = { status: number; headers: Record<string, string>; body: string; json?: unknown; destroyed: boolean; ended: boolean };
function call(
  handler: (req: never, res: never) => Promise<unknown>,
  req: { userId?: string; query?: Record<string, string> },
  hooks?: { onWrite?: (n: number) => Promise<void> | void },
): Promise<Captured> {
  return new Promise((resolve, reject) => {
    const out: Captured = { status: 200, headers: {}, body: "", destroyed: false, ended: false };
    let writes = 0;
    let pending: Promise<void> = Promise.resolve();
    const res = {
      headersSent: false,
      setHeader(k: string, v: string) { out.headers[k.toLowerCase()] = String(v); },
      status(code: number) { out.status = code; return res; },
      json(body: unknown) { out.json = body; out.ended = true; resolve(out); return res; },
      write(chunk: string) {
        out.body += chunk;
        writes += 1;
        if (!hooks?.onWrite) return true;
        // Back-pressure: the controller awaits 'drain' before reading the next page, so the hook
        // runs deterministically between pages.
        const n = writes;
        pending = pending.then(() => hooks.onWrite!(n));
        return false;
      },
      once(event: string, cb: () => void) {
        if (event === "drain") void pending.then(cb);
        return res;
      },
      end() { out.ended = true; void pending.then(() => resolve(out)); },
      destroy() { out.destroyed = true; void pending.then(() => resolve(out)); },
    };
    const request = {
      user: req.userId ? { userId: req.userId, id: req.userId, role: "MANAGER" } : undefined,
      query: req.query ?? {},
      get: () => undefined,
      headers: {},
    };
    handler(request as never, res as never).catch(reject);
  });
}
const dataRows = (csv: string) => countCsvRecords(csv) - 1;

const sfx = Date.now().toString(36);
async function seedBusiness(label: string) {
  const user = await prisma.user.create({
    data: { email: `csv-${label}-${sfx}@example.com`, passwordHash: "x", role: "MANAGER", emailVerified: true, hasCompletedOnboarding: true, onboardingCompletedAt: new Date() },
  });
  const business = await prisma.business.create({ data: { name: `CSV ${label} ${sfx}`, slug: `csv-${label}-${sfx}`, userId: user.id, timezone: "Europe/Berlin" } });
  return { user, business };
}

const A = await seedBusiness("a");
const B = await seedBusiness("b");
const evilName = '=HYPERLINK("http://evil.example","click")';
const empA1 = await prisma.employee.create({ data: { name: evilName, jobTitle: "+SUM(1,2)", businessId: A.business.id } });
const empA2 = await prisma.employee.create({ data: { name: "Anna, \"the\" Host\nLine2", jobTitle: "Host", businessId: A.business.id } });
const locA = await prisma.location.create({ data: { businessId: A.business.id, name: "@cmd|' /C calc'!A0" } });
const empB = await prisma.employee.create({ data: { name: "Other Tenant Staff", jobTitle: "Server", businessId: B.business.id } });

// 2,600 tips for A: 1,500 share one timestamp (forces keyset ties across a 1,000-row page boundary).
const tie = new Date("2026-10-15T12:00:00.000Z");
const rowsA: Array<{ amount: number; status: "success" | "failed" | "pending"; businessId: string; employeeId: string; locationId: string | null; createdAt: Date; stripePaymentIntentId: string }> = [];
for (let i = 0; i < 2600; i += 1) {
  rowsA.push({
    amount: (i % 7) + 1.01,
    status: i % 13 === 0 ? "failed" : i % 17 === 0 ? "pending" : "success",
    businessId: A.business.id,
    employeeId: i % 2 === 0 ? empA1.id : empA2.id,
    locationId: i % 3 === 0 ? locA.id : null,
    createdAt: i < 1500 ? tie : new Date(tie.getTime() - (i - 1499) * 60_000),
    stripePaymentIntentId: `pi_csv_${sfx}_${i}`,
  });
}
await prisma.transaction.createMany({ data: rowsA });
await prisma.transaction.createMany({
  data: Array.from({ length: 40 }, (_, i) => ({
    amount: 9.99, status: "success" as const, businessId: B.business.id, employeeId: empB.id,
    createdAt: tie, stripePaymentIntentId: `pi_csvB_${sfx}_${i}`,
  })),
});

// One refunded + one lost-dispute tip on A for the net columns.
const refundedTip = await prisma.transaction.findFirstOrThrow({ where: { stripePaymentIntentId: `pi_csv_${sfx}_1600` } });
await prisma.tipRefund.createMany({
  data: [
    { businessId: A.business.id, tipId: refundedTip.id, stripeRefundId: `re_csv_${sfx}_a`, kind: "refund", status: "succeeded", amountEur: 1.0, occurredAt: new Date() },
    { businessId: A.business.id, tipId: refundedTip.id, stripeRefundId: `re_csv_${sfx}_b`, kind: "refund", status: "failed", amountEur: 0.5, occurredAt: new Date() },
    { businessId: A.business.id, tipId: refundedTip.id, stripeDisputeId: `dp_csv_${sfx}`, kind: "dispute", status: "lost", amountEur: 0.5, occurredAt: new Date() },
  ],
});

await check("C0 csvCell neutralises formula triggers and quotes per RFC 4180", async () => {
  assert.equal(csvCell("=1+1"), `"'=1+1"`);
  assert.equal(csvCell("+SUM(1,2)"), `"'+SUM(1,2)"`);
  assert.equal(csvCell("-2+3"), `"'-2+3"`);
  assert.equal(csvCell("@cmd"), `"'@cmd"`);
  assert.equal(csvCell("\tx"), `"'\tx"`);
  assert.equal(csvCell("Anna, \"the\" Host"), `"Anna, ""the"" Host"`);
  assert.equal(csvCell("plain"), "plain");
  assert.equal(csvCell(-5), "-5", "numbers CareTip formats stay numeric");
  assert.equal(csvCell(null), "");
  assert.equal(csvRow(["a", 1, null]), "a,1,");
});

await check("C1 tips export is complete across keyset pages with timestamp ties (2,600 rows)", async () => {
  const r = await call(exportTransactions, { userId: A.user.id });
  assert.equal(r.status, 200);
  assert.equal(r.destroyed, false);
  assert.equal(r.headers["x-caretip-export-row-count"], "2600");
  assert.equal(dataRows(r.body), 2600);
  const ids = new Set<string>();
  for (const line of r.body.split("\n").slice(1)) {
    const id = line.split(",")[0];
    if (id && /^c[a-z0-9]+$/.test(id)) ids.add(id);
  }
  const expected = await prisma.transaction.findMany({ where: { businessId: A.business.id }, select: { id: true } });
  for (const e of expected) assert.ok(r.body.includes(e.id), `missing ${e.id}`);
  assert.ok(csvExportIsComplete(r.body, 2600));
});

await check("C2 no duplicate rows (every tip id exactly once)", async () => {
  const r = await call(exportTransactions, { userId: A.user.id });
  const expected = await prisma.transaction.findMany({ where: { businessId: A.business.id }, select: { id: true } });
  for (const e of expected) {
    assert.equal(r.body.split(e.id).length - 1, 1, `tip ${e.id} appears once`);
  }
});

await check("C3 tenant isolation: A never sees B's tips, B never sees A's", async () => {
  const a = await call(exportTransactions, { userId: A.user.id });
  assert.ok(!a.body.includes("Other Tenant Staff"));
  assert.ok(!a.body.includes(`pi_csvB_${sfx}`));
  const b = await call(exportTransactions, { userId: B.user.id });
  assert.equal(dataRows(b.body), 40);
  assert.ok(!b.body.includes(`pi_csv_${sfx}_`));
  // A filter naming another tenant's employee yields nothing, not their rows.
  const cross = await call(exportTransactions, { userId: A.user.id, query: { employeeId: empB.id } });
  assert.equal(dataRows(cross.body), 0);
  assert.equal(cross.headers["x-caretip-export-row-count"], "0");
});

await check("C4 formula injection: hostile staff/location names are neutralised in the export", async () => {
  const r = await call(exportTransactions, { userId: A.user.id, query: { employeeId: empA1.id } });
  assert.ok(r.body.includes(`"'=HYPERLINK(""http://evil.example"",""click"")"`), "name prefixed and quoted");
  assert.ok(r.body.includes(`"'+SUM(1,2)"`), "job title prefixed");
  assert.ok(!/(^|,)=HYPERLINK/m.test(r.body), "no raw formula cell");
  assert.ok(r.body.includes(`"'@cmd|' /C calc'!A0"`), "location prefixed");
  const multi = await call(exportTransactions, { userId: A.user.id, query: { employeeId: empA2.id } });
  assert.equal(dataRows(multi.body), 1300, "a newline inside a quoted name does not break record counting");
});

await check("C5 list and export return the same rows for the same filters", async () => {
  const filters = [{}, { status: "success" }, { status: "failed" }, { employeeId: empA2.id }, { locationId: locA.id }, { range: "custom", fromDate: "2026-10-15", toDate: "2026-10-15" }];
  for (const query of filters) {
    const list = await call(getByBusiness, { userId: A.user.id, query: { ...query, take: "1" } as Record<string, string> });
    const exp = await call(exportTransactions, { userId: A.user.id, query: query as Record<string, string> });
    const total = (list.json as { total: number }).total;
    assert.equal(dataRows(exp.body), total, `filters ${JSON.stringify(query)}`);
  }
});

await check("C6 precision and refund columns: amount 2dp, refunded/lost/net from the refund ledger", async () => {
  const r = await call(exportTransactions, { userId: A.user.id });
  const header = r.body.split("\n")[0]!.replace(/^﻿/, "").split(",");
  const line = r.body.split("\n").find((l) => l.startsWith(refundedTip.id + ","))!;
  // Parse with the RFC 4180 rules (fields here contain no newlines).
  const cells: string[] = [];
  let cur = "";
  let q = false;
  for (const ch of line) {
    if (ch === '"') q = !q;
    else if (ch === "," && !q) { cells.push(cur); cur = ""; }
    else cur += ch;
  }
  cells.push(cur);
  const get = (name: string) => cells[header.indexOf(name)];
  const gross = Number(refundedTip.amount);
  assert.equal(get("amount"), gross.toFixed(2));
  assert.equal(get("refunded_eur"), "1.00", "only succeeded refunds count");
  assert.equal(get("disputes_lost_eur"), "0.50");
  assert.equal(get("net_eur"), (gross - 1.5).toFixed(2));
});

await check("C7 tips created during an export are excluded and do not break completeness", async () => {
  let inserted = false;
  const r = await call(exportTransactions, { userId: A.user.id }, {
    onWrite: async (n) => {
      if (n === 2 && !inserted) {
        inserted = true;
        await prisma.transaction.createMany({
          data: Array.from({ length: 5 }, (_, i) => ({ amount: 3, status: "success" as const, businessId: A.business.id, employeeId: empA1.id, stripePaymentIntentId: `pi_csv_late_${sfx}_${i}` })),
        });
      }
    },
  });
  assert.ok(inserted);
  assert.equal(r.destroyed, false);
  assert.equal(dataRows(r.body), Number(r.headers["x-caretip-export-row-count"]));
  assert.ok(!r.body.includes(`pi_csv_late_${sfx}`), "rows after the snapshot are not mixed in");
});

await check("C8 a row disappearing mid-export aborts the response (never a silently short file)", async () => {
  // B gets more than one page so the deletion lands between page 1 and page 2.
  await prisma.transaction.createMany({
    data: Array.from({ length: 1000 }, (_, i) => ({
      amount: 2, status: "success" as const, businessId: B.business.id, employeeId: empB.id,
      createdAt: new Date(Date.UTC(2005, 0, 1, 0, 0, i)), stripePaymentIntentId: `pi_csvB2_${sfx}_${i}`,
    })),
  });
  const doomed = await prisma.transaction.create({
    data: { amount: 1, status: "success", businessId: B.business.id, employeeId: empB.id, createdAt: new Date("2001-01-01T00:00:00Z"), stripePaymentIntentId: `pi_csv_doomed_${sfx}` },
  });
  const r = await call(exportTransactions, { userId: B.user.id }, {
    // Write 1 is the header, write 2 is page 1; the oldest row (page 2) vanishes before it is read.
    onWrite: async (n) => { if (n === 2) await prisma.transaction.delete({ where: { id: doomed.id } }); },
  });
  assert.ok(Number(r.headers["x-caretip-export-row-count"]) > 1000, "fixture spans two pages");
  assert.equal(r.destroyed, true, "stream aborted");
  assert.equal(r.ended, false);
  assert.equal(csvExportIsComplete(r.body, Number(r.headers["x-caretip-export-row-count"])), false, "client check also rejects it");
});

await check("C9 client completeness helpers", async () => {
  assert.ok(Number.isNaN(exportRowCountHeader({ headers: { get: () => null } })), "absent header: no check (older server)");
  assert.equal(exportRowCountHeader({ headers: { get: () => "12" } }), 12);
  assert.ok(Number.isNaN(exportRowCountHeader({ headers: { get: () => "-1" } })));
  assert.equal(countCsvRecords("h\na\nb\n"), 3);
  assert.equal(countCsvRecords('h\n"x\ny",1\n'), 2);
  assert.equal(csvExportIsComplete("h\na\n", 1), true);
  assert.equal(csvExportIsComplete("h\na\n", 2), false);
});

await check("C10 admin refund CSV has no 5,000-row cap and is formula-safe", async () => {
  const label = `ADM${sfx}`;
  const { business } = await seedBusiness(`refunds-${label}`);
  await prisma.business.update({ where: { id: business.id }, data: { name: `=cmd ${label}` } });
  const total = 5_200;
  for (let start = 0; start < total; start += 1000) {
    await prisma.tipRefund.createMany({
      data: Array.from({ length: Math.min(1000, total - start) }, (_, i) => ({
        businessId: business.id,
        stripeRefundId: `re_adm_${sfx}_${start + i}`,
        kind: "refund" as const,
        status: "succeeded" as const,
        amountEur: 1.5,
        reason: start + i === 0 ? "+evil" : "requested_by_customer",
        occurredAt: new Date(Date.UTC(2026, 9, 1, 0, 0, (start + i) % 50)),
      })),
    });
  }
  const r = await call(exportRefunds, { query: { q: label } });
  assert.equal(r.destroyed, false);
  assert.equal(r.headers["x-caretip-export-row-count"], String(total));
  assert.equal(dataRows(r.body), total, "every row, past the old 5,000 cap");
  for (let i = 0; i < total; i += 997) assert.equal(r.body.split(`re_adm_${sfx}_${i},`).length - 1, 1, `refund ${i} exactly once`);
  assert.ok(r.body.includes(`"'=cmd ${label}"`), "business name neutralised");
  assert.ok(r.body.includes(`"'+evil"`), "reason neutralised");
  assert.ok(r.body.split("\n")[0]!.includes("transfer_reversal_check"), "evidence columns present");
});

console.log(`csv-exports: ${passed} passed, ${failures.length} failed`);
await prisma.$disconnect();
process.exit(failures.length ? 1 : 0);
