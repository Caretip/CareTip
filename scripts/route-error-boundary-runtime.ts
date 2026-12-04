/**
 * Code-split routes must show an error screen, never a white page, when their code fails to load.
 * Run: npm run test:route-error-boundary
 *
 * React Router cannot render the errorElement of a route whose own `lazy` failed: the route keeps `lazy`,
 * counts as still loading, and only the root renders (an empty Outlet). 26 page routes plus the platform
 * admin shell carried `lazy` and `errorElement` on the same route object; when their code did not arrive
 * (a deploy replaced the hashed files while the tab was open, a dropped connection) the page went white.
 * They now use `lazyPageRoute` (eager route owns the errorElement, code loads in the index child).
 *
 * G*: guard over the real routes.tsx (TypeScript AST) — no route object may combine the two again.
 * R*: React Router's real client renderer on the lazyPageRoute shape.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { createMemoryRouter, Outlet, RouterProvider, useParams, type RouteObject } from "react-router";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
type Check = { id: string; ok: boolean; detail: string };
const results: Check[] = [];
const check = (cond: unknown, id: string, detail: string) => results.push({ id, ok: Boolean(cond), detail });

// ── G: the app's route table ─────────────────────────────────────────────────────────────────────
const file = path.join(root, "src/app/routes.tsx");
const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const offenders: string[] = [];
let lazyPageRouteCalls = 0;
let helperShapeOk = false;
const propName = (p: ts.ObjectLiteralElementLike) =>
  (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name && ts.isIdentifier(p.name)
    ? p.name.text
    : null;
const visit = (node: ts.Node) => {
  if (ts.isObjectLiteralExpression(node)) {
    const names = node.properties.map(propName);
    if (names.includes("lazy") && names.includes("errorElement")) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      const pathProp = node.properties.find((p) => propName(p) === "path");
      offenders.push(`${pathProp ? pathProp.getText(sf) : "(no path)"} @ line ${line}`);
    }
  }
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "lazyPageRoute") lazyPageRouteCalls += 1;
  if (ts.isFunctionDeclaration(node) && node.name?.text === "lazyPageRoute") {
    const text = node.getText(sf);
    helperShapeOk =
      /path, element: <Outlet \/>, errorElement: <ErrorBoundary \/>, children: \[\{ index: true, lazy \}\]/.test(text);
  }
  ts.forEachChild(node, visit);
};
visit(sf);
check(offenders.length === 0, "G1", `no route combines lazy + errorElement on one object${offenders.length ? `: ${offenders.join("; ")}` : ""}`);
check(helperShapeOk, "G2", "lazyPageRoute = eager <Outlet /> route with the errorElement + index child with the lazy code");
check(lazyPageRouteCalls >= 26, "G3", `the 26 split page routes use lazyPageRoute (${lazyPageRouteCalls} found)`);

// ── R: behaviour on React Router's client renderer ───────────────────────────────────────────────
const ErrorScreen = () => h("h1", null, "CareTip needs a refresh");
const Root = () => h("div", { id: "root-layout" }, h(Outlet));
const lazyPageRoute = (p: string, lazy: NonNullable<RouteObject["lazy"]>): RouteObject => ({
  path: p, element: h(Outlet), errorElement: h(ErrorScreen), children: [{ index: true, lazy }],
});
const failing = async () => { throw new TypeError("Failed to fetch dynamically imported module: /assets/Page-old.js"); };
const Params = () => { const p = useParams(); return h("p", null, `params:${JSON.stringify(p)}`); };
const page = (label: string) => async () => ({ Component: () => h("p", null, label) });

async function render(children: RouteObject[], at: string): Promise<string> {
  const router = createMemoryRouter([{ path: "/", element: h(Root), errorElement: h(ErrorScreen), children: [{ path: "login", element: h("form") }, ...children] }], { initialEntries: ["/login"] });
  await router.navigate(at);
  const html = renderToString(h(RouterProvider, { router }));
  router.dispose();
  return html;
}
{
  const before = await render([{ path: "/forgot-password", lazy: failing, errorElement: h(ErrorScreen) }], "/forgot-password");
  check(!before.includes("needs a refresh"), "R1", "baseline (documents the cause): old shape + code failure renders no error screen — white page");
  const after = await render([lazyPageRoute("/forgot-password", failing)], "/forgot-password");
  check(after.includes("CareTip needs a refresh") && after.includes("root-layout"), "R2", "lazyPageRoute + code failure shows the error screen inside the root layout");
}
check((await render([lazyPageRoute("/forgot-password", page("forgot page"))], "/forgot-password")).includes("forgot page"), "R3", "lazyPageRoute renders the page normally");
check((await render([lazyPageRoute("/reset-password/:token", async () => ({ Component: Params }))], "/reset-password/abc")).includes("params:{&quot;token&quot;:&quot;abc&quot;}"),
  "R4", "URL params reach the page through the index child");
{
  const r = [lazyPageRoute("/account/recovery/:step?", async () => ({ Component: Params }))];
  check((await render(r, "/account/recovery")).includes("params:{}"), "R5", "optional segment: matches without it");
  check((await render(r, "/account/recovery/confirm")).includes("params:{&quot;step&quot;:&quot;confirm&quot;}"), "R6", "optional segment: matches with it");
}
{
  // Ranking: dynamic slug routes keep losing to static siblings, and keep their own URLs.
  const r = [
    { path: "/pricing", element: h("p", null, "pricing page") },
    lazyPageRoute("/:businessSlug/:employeeSlug", page("staff tip page")),
    lazyPageRoute("/:businessSlug", page("directory page")),
  ];
  check((await render(r, "/pricing")).includes("pricing page"), "R7", "a static route still wins over /:businessSlug");
  check((await render(r, "/venue")).includes("directory page"), "R8", "/:businessSlug still matches a venue slug");
  check((await render(r, "/venue/anna")).includes("staff tip page"), "R9", "/:businessSlug/:employeeSlug still matches a staff slug");
}

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} [${r.id}] ${r.detail}`);
if (failed.length) {
  console.log(`\nroute-error-boundary-runtime: ${failed.length} failure(s)`);
  process.exit(1);
}
console.log(`\nroute-error-boundary-runtime: ok (${results.length} checks)`);
process.exit(0);
