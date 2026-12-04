/**
 * White screen after platform administrator sign-in — regression (no backend, no browser).
 * Run: npm run test:platform-admin-shell-route
 *
 * Root cause (reproduced in a real browser on a production build before the fix):
 *  `/platform-admin` carried both `lazy` (guard + layout code) and `errorElement`. When that code did not
 *  arrive after MFA (a deploy replaced the hashed chunks while the login page was open, or the request
 *  failed), React Router stored the error on that route but kept its `lazy` set, treated it as still
 *  loading, and rendered only the root route: an empty Outlet — a completely white page that stayed.
 *  Fix: the same shape as the business/employee shells — an eager `/platform-admin` route owns the
 *  errorElement, and the guard + layout load in a pathless child via loadRouteModuleWithRetry.
 *
 * R*: React Router's real client renderer (RouterProvider + memory router, rendered to a string).
 * S*: the actual route configuration and shell loader in the app.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { createMemoryRouter, Outlet, RouterProvider, type RouteObject } from "react-router";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");

type Check = { id: string; ok: boolean; detail: string };
const results: Check[] = [];
const check = (cond: unknown, id: string, detail: string) => results.push({ id, ok: Boolean(cond), detail });

const chunkError = () => new TypeError("Failed to fetch dynamically imported module: /assets/SuperAdminLayout-old.js");
const ErrorScreen = () => h("h1", null, "CareTip needs a refresh");
const RootLayout = () => h("div", { id: "root-layout" }, h(Outlet));
const Shell = () => h("div", { id: "admin-shell" }, h(Outlet));
const Dashboard = () => h("p", null, "admin dashboard");
const dashboardChild: RouteObject = { path: "dashboard", lazy: async () => ({ Component: Dashboard }) };

async function renderAt(routes: RouteObject[], at: string): Promise<{ html: string; errors: string[] }> {
  const router = createMemoryRouter(routes, { initialEntries: ["/platform-admin/login"] });
  await router.navigate(at);
  const errors = Object.keys(router.state.errors ?? {});
  const html = renderToString(h(RouterProvider, { router }));
  router.dispose();
  return { html, errors };
}

const withRoot = (children: RouteObject[]): RouteObject[] => [
  { path: "/", element: h(RootLayout), errorElement: h(ErrorScreen), children: [{ path: "platform-admin/login", element: h("form") }, ...children] },
];

// Old shape: lazy + errorElement on the same route.
const oldShape = (lazy: () => Promise<{ Component: () => ReturnType<typeof h> }>): RouteObject[] =>
  withRoot([{ path: "platform-admin", lazy, errorElement: h(ErrorScreen), children: [dashboardChild] }]);
// New shape: eager boundary owner + pathless lazy shell child.
const newShape = (lazy: () => Promise<{ Component: () => ReturnType<typeof h> }>): RouteObject[] =>
  withRoot([{ path: "platform-admin", element: h(Outlet), errorElement: h(ErrorScreen), children: [{ lazy, children: [dashboardChild] }] }]);

const failing = async () => {
  throw chunkError();
};
const working = async () => ({ Component: Shell });

{
  const { html, errors } = await renderAt(oldShape(failing), "/platform-admin/dashboard");
  check(errors.length === 1 && !html.includes("needs a refresh") && !html.includes("admin-shell"), "R1",
    "baseline (documents the cause): old route shape + shell code failure renders nothing in the outlet — the white screen");
}
{
  const { html, errors } = await renderAt(newShape(failing), "/platform-admin/dashboard");
  check(errors.length === 1 && html.includes("CareTip needs a refresh"), "R2",
    "new route shape + shell code failure shows the error screen (no white page)");
  check(html.includes("root-layout"), "R3", "the root layout stays mounted around the error screen");
}
{
  const { html, errors } = await renderAt(newShape(working), "/platform-admin/dashboard");
  check(errors.length === 0 && html.includes("admin-shell") && html.includes("admin dashboard"), "R4",
    "new route shape + shell code loaded renders the shell and the dashboard");
}
{
  const failingChild: RouteObject = { path: "dashboard", lazy: failing };
  const routes = withRoot([{ path: "platform-admin", element: h(Outlet), errorElement: h(ErrorScreen), children: [{ lazy: working, children: [failingChild] }] }]);
  const { html } = await renderAt(routes, "/platform-admin/dashboard");
  check(html.includes("CareTip needs a refresh"), "R5", "a dashboard page code failure still shows the error screen (unchanged)");
}

// ── The app's actual configuration ───────────────────────────────────────────────────────────────
const routesSrc = read("src/app/routes.tsx");
const start = routesSrc.indexOf("path: '/platform-admin',");
const block = routesSrc.slice(start, routesSrc.indexOf("path: '/admin',", start));
const head = block.slice(0, block.indexOf("children: ["));
check(start > 0 && /element: <Outlet \/>/.test(head) && /errorElement: <ErrorBoundary \/>/.test(head) && !/lazy:/.test(head), "S1",
  "/platform-admin is an eager route that owns the errorElement (no lazy on it)");
const afterChildren = block.slice(block.indexOf("children: [") + "children: [".length);
check(/^\s*\{\s*lazy: platformAdminShellLazy,\s*children: \[/.test(afterChildren), "S2",
  "guard + layout load in a pathless child (platformAdminShellLazy) under that boundary");
const childHead = afterChildren.slice(0, afterChildren.indexOf("children: ["));
check(!/errorElement/.test(childHead), "S3", "the lazy shell child has no errorElement of its own");
check(/path: 'dashboard', lazy: routeLazy\(\(\) => import\('\.\/components\/AdminDashboard'\), 'AdminDashboard'\)/.test(block) &&
  /\{ index: true, element: <Navigate to="\/platform-admin\/dashboard" replace \/> \}/.test(block), "S4",
  "admin pages and the index redirect are unchanged under the shell");

const lazySrc = read("src/app/routing/routeLazy.ts");
const shellFn = lazySrc.slice(lazySrc.indexOf("export const platformAdminShellLazy"), lazySrc.indexOf("/** Shared with {@link prefetchAuthLoginRoute}"));
check(/await loadRouteModuleWithRetry\(\(\) =>/.test(shellFn), "S5",
  "the shell code loads with the shared retry (chunk failure) and deadline (hung import), like the business/employee shells");
check(/createElement\(PlatformAdminRoute, null, createElement\(SuperAdminLayout\)\)/.test(shellFn), "S6",
  "PlatformAdminRoute still guards the whole admin layout (authentication, role, password-change gate)");
check(/import\("@\/styles\/bundles\/dashboard\.css"\)/.test(shellFn) && /import\("\.\.\/components\/PlatformAdminRoute"\)/.test(shellFn) &&
  /import\("\.\.\/layouts\/SuperAdminLayout"\)/.test(shellFn), "S7", "the same three modules as before (code splitting unchanged)");

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} [${r.id}] ${r.detail}`);
if (failed.length) {
  console.log(`\nplatform-admin-shell-route-runtime: ${failed.length} failure(s)`);
  process.exit(1);
}
console.log(`\nplatform-admin-shell-route-runtime: ok (${results.length} checks)`);
process.exit(0);
