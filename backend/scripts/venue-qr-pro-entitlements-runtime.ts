/**
 * Location QR, table (area) QR, venue management and employee-to-location/table assignment
 * are Pro (product decision 2026-12-02). Checks the HTTP routes end to end, plus legacy-data
 * preservation and guest QR continuity for a Basic business that still has old venue rows.
 * Disposable database only. Run: node scripts/safe-test.mjs test:venue-qr-pro-entitlements
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import bcrypt from "bcrypt";
import express from "express";
import type { Request, Response } from "express";
import { BillingCycle, SubscriptionPlanKey, SubscriptionStatus } from "@prisma/client";

if (process.env.CARETIP_TEST_ISOLATION !== "1") throw new Error("disposable database only (run through safe-test)");
delete process.env.REDIS_URL;
console.info = () => {};

const { prisma } = await import("../src/prisma.js");
const { default: locationsRoutes } = await import("../src/routes/locations.routes.js");
const { default: tablesRoutes } = await import("../src/routes/tables.routes.js");
const { default: employeeRoutes } = await import("../src/routes/employee.routes.js");
const { default: physicalQrRoutes } = await import("../src/routes/physicalQr.routes.js");
const { default: businessRoutes } = await import("../src/routes/business.routes.js");
const { default: tippingContextRoutes } = await import("../src/routes/tippingContext.routes.js");
const { issueRefreshToken } = await import("../src/services/refreshToken.service.js");
const { authResultForUserId } = await import("../src/services/auth.service.js");
const { provisionInternalBasicSubscription } = await import("../src/services/subscription.service.js");
const { capabilitiesForTier, getPlanLimitsForTier } = await import("../src/config/subscriptionCapabilities.js");
const { enforceFeatureForRequest } = await import("../src/services/subscriptionEntitlement.service.js");
const { canonicalLocationUrl, canonicalStorefrontUrl, canonicalTableUrl } = await import("../src/lib/physicalQr/publicUrl.js");
const { brandedQrTargetCapability } = await import("../src/lib/brandedQrTargetUrl.js");
const { computeUpgradeOpportunities } = await import("../src/services/commercial/upgradeOpportunityEngine.service.js");

const app = express();
app.use(express.json());
app.use("/api/locations", locationsRoutes);
app.use("/api/tables", tablesRoutes);
app.use("/api/employees", employeeRoutes);
app.use("/api/business/physical-qr", physicalQrRoutes);
app.use("/api/business", businessRoutes);
app.use("/api/tipping-context", tippingContextRoutes);
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const rnd = () => Math.random().toString(36).slice(2, 10);
const HASH = await bcrypt.hash("Venue-Synthetic-Pw-1!", 4);
async function token(userId: string) {
  const rt = await issueRefreshToken(userId);
  return (await authResultForUserId(userId, { refreshSessionId: rt.id })).token as string;
}
async function call(method: string, path: string, tok: string | null, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json", "x-caretip-client": "1" };
  if (tok) headers.authorization = `Bearer ${tok}`;
  const r = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  }).catch((e: { name?: string; cause?: { code?: string; message?: string } }) => {
    if (e?.name === "TimeoutError") throw new Error(`${method} ${path}: no response within 20 s (hung)`);
    throw new Error(`${method} ${path}: ${e?.cause?.code ?? e?.cause?.message ?? String(e)}`);
  });
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(await r.text()); } catch { /* empty */ }
  return { status: r.status, json };
}

/** Basic business that already has a location + table from an earlier plan (legacy data). */
async function venue(plan: "basic" | "premium" | "enterprise") {
  const manager = await prisma.user.create({
    data: {
      email: `mgr-${rnd()}@runtime.invalid`, passwordHash: HASH, role: "MANAGER", emailVerified: true,
      hasCompletedOnboarding: true, onboardingCompletedAt: new Date(),
      business: { create: { name: `Venue ${rnd()}`, slug: `v-${rnd()}`, verificationStatus: "verified", kycVerificationStatus: "verified", onboardingVerificationStatus: "approved" } },
    },
    include: { business: true },
  });
  const business = manager.business!;
  if (plan === "basic") await provisionInternalBasicSubscription(business.id);
  else await prisma.subscription.create({ data: { businessId: business.id, planKey: SubscriptionPlanKey[plan], status: SubscriptionStatus.active, billingCycle: BillingCycle.monthly } });
  const location = await prisma.location.create({ data: { name: `Terrace ${rnd()}`, businessId: business.id } });
  const table = await prisma.table.create({ data: { name: "Table 7", locationId: location.id, qrSlug: `t-${rnd()}${rnd()}` } });
  const employee = await prisma.employee.create({
    data: {
      name: "Staff Member", jobTitle: "Server", businessId: business.id, slug: `s-${rnd()}`, locationId: location.id,
      tableAssignments: { create: [{ tableId: table.id, employeeName: "Staff Member" }] },
    },
  });
  const tip = await prisma.transaction.create({
    data: { amount: 4.5, businessId: business.id, locationId: location.id, tableId: table.id, employeeId: employee.id },
  });
  return { business, manager, managerToken: await token(manager.id), location, table, employee, tip };
}

let count = 0;
const failures: string[] = [];
async function test(name: string, fn: () => Promise<void>) {
  count++;
  try {
    await fn();
    process.stdout.write(`PASS ${name}\n`);
  } catch (err) {
    failures.push(name);
    process.stdout.write(`FAIL ${name}: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}
function assertPlanDenied(r: { status: number; json: Record<string, unknown> }, capability: string, label: string) {
  assert.equal(r.status, 403, `${label}: ${JSON.stringify(r.json)}`);
  assert.equal(r.json.code, "PLAN_CAPABILITY_REQUIRED", `${label}: ${JSON.stringify(r.json)}`);
  if ("capability" in r.json) assert.equal(r.json.capability, capability, label);
}

const basic = await venue("basic");
const pro = await venue("premium");
const ent = await venue("enterprise");

await test("1. plan matrix: Basic lacks locationQr/tableQr (0 locations/tables); Pro + Enterprise have them", async () => {
  for (const cap of ["locationQr", "tableQr"] as const) {
    assert.ok(!capabilitiesForTier("basic").includes(cap), `basic ${cap}`);
    assert.ok(capabilitiesForTier("premium").includes(cap), `premium ${cap}`);
    assert.ok(capabilitiesForTier("enterprise").includes(cap), `enterprise ${cap}`);
  }
  assert.ok(capabilitiesForTier("basic").includes("employeeQr"), "employee QR stays on Basic");
  assert.deepEqual(getPlanLimitsForTier("basic"), { maxLocations: 0, maxTables: 0, maxActiveEmployees: 10 });
  assert.deepEqual(getPlanLimitsForTier("premium"), { maxLocations: null, maxTables: null, maxActiveEmployees: null });
});

await test("2. Basic: create / edit / delete location → 403 PLAN_CAPABILITY_REQUIRED, nothing written", async () => {
  const before = await prisma.location.count({ where: { businessId: basic.business.id } });
  assertPlanDenied(await call("POST", "/api/locations", basic.managerToken, { name: "New site" }), "locationQr", "create");
  assertPlanDenied(await call("PATCH", `/api/locations/${basic.location.id}`, basic.managerToken, { name: "Renamed" }), "locationQr", "edit");
  assertPlanDenied(await call("DELETE", `/api/locations/${basic.location.id}`, basic.managerToken), "locationQr", "delete");
  assert.equal(await prisma.location.count({ where: { businessId: basic.business.id } }), before);
  const loc = await prisma.location.findUnique({ where: { id: basic.location.id } });
  assert.equal(loc?.name, basic.location.name, "legacy location unchanged");
});

await test("3. Basic: table creation → 403 PLAN_CAPABILITY_REQUIRED (tableQr)", async () => {
  assertPlanDenied(
    await call("POST", "/api/tables", basic.managerToken, { name: "Table 8", locationId: basic.location.id }),
    "tableQr",
    "create table",
  );
  assert.equal(await prisma.table.count({ where: { locationId: basic.location.id } }), 1);
});

await test("4. Basic: legacy locations/tables stay readable (GET 200) — data preserved, not deleted", async () => {
  const locs = await call("GET", "/api/locations", basic.managerToken);
  assert.equal(locs.status, 200);
  assert.ok(JSON.stringify(locs.json).includes(basic.location.id));
  const tables = await call("GET", "/api/tables", basic.managerToken);
  assert.equal(tables.status, 200);
  assert.ok(JSON.stringify(tables.json).includes(basic.table.id));
});

await test("5. Basic: employee-to-location/table assignment changes → 403; plain staff edits still work", async () => {
  const path = `/api/employees/${basic.employee.id}`;
  const other = await prisma.table.create({ data: { name: "Legacy 2", locationId: basic.location.id, qrSlug: `t-${rnd()}${rnd()}` } });
  assertPlanDenied(await call("PATCH", path, basic.managerToken, { tableIds: [basic.table.id, other.id] }), "tableQr", "add table");
  assertPlanDenied(await call("PATCH", path, basic.managerToken, { tableIds: [] }), "tableQr", "clear tables");
  assertPlanDenied(await call("PATCH", path, basic.managerToken, { locationId: null }), "locationQr", "clear location");
  const otherLoc = await prisma.location.create({ data: { name: `Legacy B ${rnd()}`, businessId: basic.business.id } });
  assertPlanDenied(await call("PATCH", path, basic.managerToken, { locationId: otherLoc.id, tableIds: [] }), "tableQr", "move location");
  const emp = await prisma.employee.findUnique({ where: { id: basic.employee.id }, include: { tableAssignments: true } });
  assert.equal(emp?.locationId, basic.location.id, "legacy location assignment kept");
  assert.deepEqual(emp?.tableAssignments.map((a) => a.tableId), [basic.table.id], "legacy table assignment kept");
  const rename = await call("PATCH", path, basic.managerToken, { name: "Renamed Staff" });
  assert.equal(rename.status, 200, JSON.stringify(rename.json));
  const resend = await call("PATCH", path, basic.managerToken, { name: "Renamed Again", locationId: basic.location.id, tableIds: [basic.table.id] });
  assert.equal(resend.status, 200, `unchanged assignment resent: ${JSON.stringify(resend.json)}`);
  assertPlanDenied(
    await call("POST", "/api/employees", basic.managerToken, { name: "New", email: `n-${rnd()}@runtime.invalid`, role: "Server", locationId: basic.location.id }),
    "locationQr",
    "invite with location",
  );
  assertPlanDenied(
    await call("POST", "/api/employees", basic.managerToken, { name: "New", email: `n-${rnd()}@runtime.invalid`, role: "Server", tableIds: [basic.table.id] }),
    "tableQr",
    "invite with tables",
  );
  await prisma.table.delete({ where: { id: other.id } });
  await prisma.location.delete({ where: { id: otherLoc.id } });
});

await test("6. Basic Print Studio: location/area QR not offered; resolve + quote refused; main + employee QR still work", async () => {
  const ctx = await call("GET", "/api/business/physical-qr/contexts", basic.managerToken);
  assert.equal(ctx.status, 200, JSON.stringify(ctx.json));
  assert.deepEqual(ctx.json.locations, []);
  assert.deepEqual(ctx.json.tables, []);
  assert.equal(ctx.json.locationQrEnabled, false);
  assert.equal(ctx.json.tableQrEnabled, false);
  assert.ok((ctx.json.employees as unknown[]).length >= 1, "employee QR offered");
  assert.ok(ctx.json.storefront, "main QR offered");
  assertPlanDenied(await call("POST", "/api/business/physical-qr/contexts/resolve", basic.managerToken, { qrContextType: "location", qrSubjectId: basic.location.id }), "locationQr", "resolve location");
  assertPlanDenied(await call("POST", "/api/business/physical-qr/contexts/resolve", basic.managerToken, { qrContextType: "table", qrSubjectId: basic.table.id }), "tableQr", "resolve table");
  const store = await call("POST", "/api/business/physical-qr/contexts/resolve", basic.managerToken, { qrContextType: "storefront" });
  assert.equal(store.status, 200, JSON.stringify(store.json));
  const empCtx = await call("POST", "/api/business/physical-qr/contexts/resolve", basic.managerToken, { qrContextType: "employee", qrSubjectId: basic.employee.id });
  assert.equal(empCtx.status, 200, JSON.stringify(empCtx.json));
  const badQuote = await call("POST", "/api/business/physical-qr/quote", basic.managerToken, {
    lineItems: [{ qrContextType: "storefront", quantity: 1 }, { qrContextType: "table", qrSubjectId: basic.table.id, quantity: 1 }],
  });
  assertPlanDenied(badQuote, "tableQr", "quote with table line");
  const okQuote = await call("POST", "/api/business/physical-qr/quote", basic.managerToken, {
    lineItems: [{ qrContextType: "storefront", quantity: 1 }, { qrContextType: "employee", qrSubjectId: basic.employee.id, quantity: 1 }],
  });
  assert.equal(okQuote.status, 200, `main + employee quote: ${JSON.stringify(okQuote.json)}`);
  const order = await call("POST", "/api/business/physical-qr/orders/batch", basic.managerToken, {
    lineItems: [{ qrContextType: "location", qrSubjectId: basic.location.id, quantity: 1 }],
  });
  assert.equal(order.status === 403 || order.status === 400, true, `order with location line refused: ${order.status} ${JSON.stringify(order.json)}`);
  assert.notEqual(order.status, 201);
});

await test("7. branded QR render: Basic refused for location/area targets, not for main/employee targets", async () => {
  assert.equal(brandedQrTargetCapability(canonicalLocationUrl("x")), "locationQr");
  assert.equal(brandedQrTargetCapability(canonicalTableUrl("x")), "tableQr");
  assert.equal(brandedQrTargetCapability("https://caretip.example/table/t-abc"), "tableQr");
  assert.equal(brandedQrTargetCapability(canonicalStorefrontUrl("venue")), null);
  const q = (u: string) => `/api/business/qr/branded?targetUrl=${encodeURIComponent(u)}`;
  assertPlanDenied(await call("GET", q(canonicalLocationUrl(basic.location.id)), basic.managerToken), "locationQr", "branded location");
  assertPlanDenied(await call("GET", q(canonicalTableUrl(basic.table.id)), basic.managerToken), "tableQr", "branded table");
  const main = await call("GET", q(canonicalStorefrontUrl(basic.business.slug!)), basic.managerToken);
  assert.notEqual(main.status, 403, `main QR not plan-gated: ${JSON.stringify(main.json)}`);
  const proTable = await call("GET", q(canonicalTableUrl(pro.table.id)), pro.managerToken);
  assert.notEqual(proTable.status, 403, `Pro table QR allowed: ${JSON.stringify(proTable.json)}`);
});

await test("8. guests: legacy location + table QR codes of a Basic business keep working; tip attribution intact", async () => {
  const loc = await call("GET", `/api/tipping-context/location/${basic.location.id}`, null);
  assert.equal(loc.status, 200, `location QR: ${JSON.stringify(loc.json)}`);
  const tbl = await call("GET", `/api/tipping-context/table/${basic.table.id}`, null);
  assert.equal(tbl.status, 200, `table QR: ${JSON.stringify(tbl.json)}`);
  const slug = await call("GET", `/api/tipping-context/${basic.table.qrSlug}`, null);
  assert.equal(slug.status, 200, `table slug QR: ${JSON.stringify(slug.json)}`);
  const tip = await prisma.transaction.findUnique({ where: { id: basic.tip.id } });
  assert.equal(tip?.locationId, basic.location.id);
  assert.equal(tip?.tableId, basic.table.id);
});

for (const [label, v] of [["Pro", pro], ["Enterprise", ent]] as const) {
  await test(`9. ${label}: full venue management, assignment, Print Studio and branded QR still work`, async () => {
    const created = await call("POST", "/api/locations", v.managerToken, { name: `Garden ${rnd()}` });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const locId = created.json.id as string;
    const edited = await call("PATCH", `/api/locations/${locId}`, v.managerToken, { name: "Garden edited" });
    assert.equal(edited.status, 200, JSON.stringify(edited.json));
    const table = await call("POST", "/api/tables", v.managerToken, { name: "Garden 1", locationId: locId });
    assert.equal(table.status, 201, JSON.stringify(table.json));
    const assign = await call("PATCH", `/api/employees/${v.employee.id}`, v.managerToken, { locationId: locId, tableIds: [table.json.id] });
    assert.equal(assign.status, 200, JSON.stringify(assign.json));
    const ctx = await call("GET", "/api/business/physical-qr/contexts", v.managerToken);
    assert.equal(ctx.json.locationQrEnabled, true);
    assert.equal(ctx.json.tableQrEnabled, true);
    assert.ok((ctx.json.tables as unknown[]).length >= 2 && (ctx.json.locations as unknown[]).length >= 2);
    const res = await call("POST", "/api/business/physical-qr/contexts/resolve", v.managerToken, { qrContextType: "table", qrSubjectId: table.json.id });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const back = await call("PATCH", `/api/employees/${v.employee.id}`, v.managerToken, { locationId: v.location.id, tableIds: [v.table.id] });
    assert.equal(back.status, 200, JSON.stringify(back.json));
    const del = await call("DELETE", `/api/locations/${locId}`, v.managerToken);
    assert.ok(del.status === 200 || del.status === 204, `delete: ${del.status} ${JSON.stringify(del.json)}`);
  });
}

await test("10. tenant isolation: a Pro manager cannot edit, delete or print another business's venue", async () => {
  const edit = await call("PATCH", `/api/locations/${ent.location.id}`, pro.managerToken, { name: "Hijack" });
  assert.ok(edit.status === 404 || edit.status === 403 || edit.status === 400, `edit: ${edit.status}`);
  const del = await call("DELETE", `/api/locations/${ent.location.id}`, pro.managerToken);
  assert.ok(del.status === 404 || del.status === 403 || del.status === 400, `delete: ${del.status}`);
  assert.ok(await prisma.location.findUnique({ where: { id: ent.location.id } }), "other tenant's location intact");
  const res = await call("POST", "/api/business/physical-qr/contexts/resolve", pro.managerToken, { qrContextType: "table", qrSubjectId: ent.table.id });
  assert.equal(res.status, 403);
  assert.equal(res.json.code, "CROSS_TENANT_QR");
  const tbl = await call("POST", "/api/tables", pro.managerToken, { name: "x", locationId: ent.location.id });
  assert.notEqual(tbl.status, 201, "cannot add a table under another tenant's location");
});

await test("11. Super Admin and impersonation keep bypassing feature gates (enforceFeatureForRequest)", async () => {
  const fakeRes = () => {
    const out = { status: 0, body: null as unknown };
    const res = { status(c: number) { out.status = c; return res; }, json(b: unknown) { out.body = b; return res; } };
    return { res: res as unknown as Response, out };
  };
  const imp = fakeRes();
  const impReq = { user: { userId: basic.manager.id, role: "MANAGER", impersonatedBy: "platform-admin" } } as unknown as Request;
  assert.equal(await enforceFeatureForRequest(impReq, imp.res, "locationQr"), true, "impersonation bypass");
  const sa = fakeRes();
  const saReq = { user: { userId: "sa", role: "SUPER_ADMIN" } } as unknown as Request;
  assert.equal(await enforceFeatureForRequest(saReq, sa.res, "tableQr"), true, "super admin bypass");
  const plain = fakeRes();
  const plainReq = { user: { userId: basic.manager.id, role: "MANAGER" } } as unknown as Request;
  assert.equal(await enforceFeatureForRequest(plainReq, plain.res, "tableQr"), false, "Basic manager denied");
  assert.equal(plain.out.status, 403);
});

await test("12. upgrade signals: a Basic business with legacy locations/tables is flagged for Pro", async () => {
  const ops = computeUpgradeOpportunities({ tier: "basic", staffCount: 1, locationCount: 1, tableCount: 1, utilization: [] } as never);
  assert.ok(ops.some((o) => o.reasonCode === "multi_location"), JSON.stringify(ops));
  assert.ok(ops.some((o) => o.reasonCode === "table_qr"), JSON.stringify(ops));
  assert.equal(computeUpgradeOpportunities({ tier: "premium", staffCount: 1, locationCount: 3, tableCount: 3, utilization: [] } as never).length, 0);
});

server.close();
await prisma.$disconnect();
console.log(failures.length ? `\n${failures.length} of ${count} failed` : `\nvenue-qr-pro-entitlements: ok (${count} checks)`);
process.exit(failures.length ? 1 : 0);
