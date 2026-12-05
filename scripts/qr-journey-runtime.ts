/**
 * QR guest journey — regressions (no backend, no network, no payments).
 * Run: npm run test:qr-journey
 *
 * White screen (W): public/boot-locale.js refuses to remove #caretip-html-boot on guest paths until the
 * route is ready, while the app releases the boot at its 10s safety cap (slow / cold API, payment
 * confirmation polling). The fade ran, the removal was refused: an invisible boot stayed on top, every
 * wait screen saw it "present" and painted nothing — white until the data arrived, about a minute on the
 * post-payment confirmation. Now an exit the app started is honoured, and wait screens re-render when
 * the boot leaves and never paint an empty hold unless the global overlay is really showing.
 *
 * UX (A, E, C, L, B): custom amounts ("0,50" became €50 with type="number"), merchant / English error
 * copy and a silent homepage redirect for guests, a checkout start that could wait forever, the cookie
 * bar covering "Continue to payment", English "Tip" on the German team page.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");
type Check = { id: string; ok: boolean; detail: string };
const results: Check[] = [];
const check = (cond: unknown, id: string, detail: string) => results.push({ id, ok: Boolean(cond), detail });

// ── A: custom amount entry ───────────────────────────────────────────────────────────────────────
const amount = await import("../src/app/lib/guestTipAmountInput");
const parsed: Array<[string, number | null]> = [
  ["7,50", 7.5], ["7.50", 7.5], ["0,50", 0.5], ["2,50", 2.5], ["12", 12], ["7,", 7], ["7,5", 7.5], ["500", 500], ["", null], ["abc", null],
];
for (const [input, want] of parsed) {
  check(amount.parseTipAmountInput(input) === want, "A1", `"${input}" parses to ${want} (got ${amount.parseTipAmountInput(input)})`);
}
check(amount.tipAmountInputState("0,50") === "out_of_range", "A2", `"0,50" is €0.50 and below the minimum — never €50`);
check(amount.tipAmountInputState("2,50") === "valid" && amount.parseTipAmountInput("2,50") === 2.5, "A3", `"2,50" is €2.50 — never €250`);
check(amount.tipAmountInputState("600") === "out_of_range" && amount.tipAmountInputState("") === "empty", "A4", "above the maximum and empty are told apart");
for (const bad of ["7,5,0", "1e3", "-5", "12.345", "€5", "5 €", "1.000,00", "12345"]) {
  check(amount.sanitizeTipAmountInput(bad) === null, "A5", `keystroke rejected: "${bad}"`);
}
for (const okPartial of ["", "7", "7,", "7,5", "7.50", "0,"]) {
  check(amount.sanitizeTipAmountInput(okPartial) === okPartial, "A6", `partial input kept while typing: "${okPartial}"`);
}
const tipPage = read("src/app/pages/customer/TipAmountPage.tsx");
check(/type="text"\s+inputMode="decimal"/.test(tipPage) && !/type="number"/.test(tipPage), "A7", "custom amount field is text + decimal keypad (not type=number)");
check(/aria-invalid=\{customAmountState === "out_of_range"\}/.test(tipPage) && /tipFlow\.tipAmount\.rangeHint/.test(tipPage), "A8", "out-of-range amounts explain the €1–€500 range inline");
check(!/parseFloat/.test(tipPage), "A9", "no parseFloat on guest input");

// ── E: guest error states ────────────────────────────────────────────────────────────────────────
const { ApiRequestError } = await import("../src/app/lib/apiError");
const { classifyGuestEntryError } = await import("../src/app/pages/customer/GuestEntryErrorState");
const kind = (e: unknown) => classifyGuestEntryError(e, "table").kind;
check(kind(new ApiRequestError("Table not found", 404)) === "notFound", "E1", "404 → not found");
check(kind(new ApiRequestError("gone", 410)) === "notFound", "E2", "410 → not found");
check(kind(new ApiRequestError("QR code generation will be enabled after admin verification.", 403)) === "inactive", "E3",
  "403 (locked or unknown code — the API answers both the same) → not active, never merchant copy");
check(kind(new ApiRequestError("boom", 500)) === "unavailable", "E4", "5xx → temporary, with Try again");
check(kind(new TypeError("Failed to fetch")) === "connection", "E5", "network failure → connection, with Try again");
const guestPages = ["StaffTipByPublicPathPage", "StaffLandingPage", "EmployeeQrEntryPage", "LocationQrLandingPage", "TableQrLandingPage", "QRLandingPage", "BusinessStaffDirectoryPage"];
for (const p of guestPages) {
  const src = read(`src/app/pages/customer/${p}.tsx`);
  check(/classifyGuestEntryError\(/.test(src) && !/toUserFriendlyMessage\(/.test(src), "E6", `${p}: failures use guest wording, not server/merchant messages`);
}
check(/setResolveError\(classifyGuestEntryError\(err, "teamMember"\)\)/.test(tipPage) && !/logClientError\("TipAmountPage\.resolve", err\);\s*navigate\("\/"/.test(tipPage), "E7",
  "an unknown staff member on the tip page explains itself instead of a silent jump to the homepage");
const errState = read("src/app/pages/customer/GuestEntryErrorState.tsx");
check(/retryable = resolved != null && \(resolved\.kind === "connection" \|\| resolved\.kind === "unavailable"\)/.test(errState), "E8", "Try again only where retrying can help");

// ── C: checkout start is bounded ─────────────────────────────────────────────────────────────────
const checkout = read("src/app/lib/startGuestTipCheckout.ts");
const deadline = Number(/GUEST_TIP_CHECKOUT_START_DEADLINE_MS = ([\d_]+)/.exec(checkout)?.[1]?.replace(/_/g, ""));
check(deadline >= 15_000 && deadline <= 60_000, "C1", `checkout start gives up after ${deadline}ms (was: never)`);
check(/\{ signal: deadline\.signal \}/.test(checkout) && /signal: options\?\.signal/.test(read("src/app/lib/api.ts")), "C2", "the request is actually aborted, so a late answer cannot redirect");
check(/tipFlow\.payment\.checkoutTimeout/.test(checkout) && /guestTipCheckoutInFlight = false;\s*if \(deadline\.signal\.aborted\)/.test(checkout), "C3",
  "after the deadline the guest is told nothing was charged and can try again (lock released)");
check(/if \(guestTipCheckoutInFlight\) return "busy";/.test(checkout), "C4", "double-tap protection unchanged (one session per tap burst)");

// ── W: white screen ──────────────────────────────────────────────────────────────────────────────
// Execute the real boot-locale.js against a tiny fake DOM and exercise its retain guard.
function runBootLocale(pathname: string) {
  class FakeNode { removeChild(c: FakeEl) { c.removed = true; return c; } }
  class FakeEl extends FakeNode {
    id = ""; removed = false; private cls = new Set<string>(); attrs: Record<string, string> = {};
    classList = { add: (...n: string[]) => n.forEach((x) => this.cls.add(x)), remove: (...n: string[]) => n.forEach((x) => this.cls.delete(x)), contains: (x: string) => this.cls.has(x) };
    remove() { this.removed = true; }
    setAttribute(k: string, v: string) { this.attrs[k] = v; } getAttribute(k: string) { return this.attrs[k] ?? null; }
    appendChild() {} get firstChild() { return null; } style = {};
  }
  const boot = new FakeEl(); boot.id = "caretip-html-boot";
  const tagline = new FakeEl(); tagline.id = "caretip-html-boot-tagline";
  const html = new FakeEl();
  let routeReady = false;
  const document = {
    documentElement: html,
    readyState: "complete",
    getElementById: (id: string) => (id === "caretip-html-boot" && !boot.removed ? boot : id === "caretip-html-boot-tagline" ? tagline : null),
    querySelector: (sel: string) => (sel.includes("data-caretip-route-ready") && routeReady ? {} : null),
    createElement: () => new FakeEl(),
    addEventListener: () => undefined,
  };
  const window: Record<string, unknown> = { document, location: { pathname, search: "" }, navigator: { language: "de-DE" }, localStorage: { getItem: () => null }, performance: { mark: () => undefined } };
  window.window = window;
  const sandbox = { globalThis: window, window, Element: FakeEl, Node: FakeNode, document, location: window.location, navigator: window.navigator };
  vm.createContext(sandbox);
  vm.runInContext(read("public/boot-locale.js"), sandbox);
  return { boot, html, setReady: (v: boolean) => (routeReady = v) };
}
{
  const { boot } = runBootLocale("/rating");
  (boot as unknown as { remove(): void }).remove();
  check(!boot.removed, "W1", "guest path, route not ready, no exit started: the boot is still retained (original protection kept)");
}
{
  const { boot, html } = runBootLocale("/rating");
  boot.classList.add("caretip-html-boot--exiting");
  (boot as unknown as { remove(): void }).remove();
  html.classList.remove("caretip-html-boot-active");
  check(boot.removed && !html.classList.contains("caretip-html-boot-active"), "W2",
    "once the app has started the exit (cap / commit), removal is honoured — no invisible boot left on top");
}
{
  const { boot, setReady } = runBootLocale("/cafe-lindenhof/anna");
  setReady(true);
  (boot as unknown as { remove(): void }).remove();
  check(boot.removed, "W3", "route ready: removal allowed as before");
}
const bridge = read("src/app/lib/htmlMarketingBootBridge.ts");
check(/if \(boot && !boot\.isConnected\) bootRemovedListeners\.forEach/.test(bridge), "W4", "wait screens are notified only when the boot really left");
for (const [file, label] of [["src/app/pages/customer/CustomerFlowShell.tsx", "CustomerFlowShell"], ["src/app/components/CareTipPageLoader.tsx", "CareTipPageLoader"]] as const) {
  const src = read(file);
  check(/useHtmlBootElementPresent\(\)/.test(src) && !/isHtmlBootElementPresent\(\)/.test(src), "W5", `${label} re-renders when the boot leaves`);
  check(/!softNav && globalOverlayShowing\)/.test(src), "W6", `${label} paints its own loader unless the global overlay is really showing (never an empty page)`);
}

// ── B: cookie bar never covers the payment button ────────────────────────────────────────────────
check(/--caretip-cookie-bar-space/.test(read("src/app/components/cookie/CookieConsentBanner.tsx")), "B1", "open cookie bar publishes the space it takes");
check(/bottom-\[var\(--caretip-cookie-bar-space,0px\)\]/.test(read("src/app/pages/customer/customerFlowUi.ts")), "B2", "the journey's pay bar sits above it");

// ── L: copy ──────────────────────────────────────────────────────────────────────────────────────
for (const lang of ["en", "de"]) {
  const tf = (JSON.parse(read(`src/i18n/locales/${lang}.json`)) as { tipFlow: Record<string, Record<string, unknown>> }).tipFlow;
  const ee = tf.entryError as Record<string, unknown>;
  const titles = ee?.notFoundTitle as Record<string, string> | undefined;
  check(Boolean(titles?.teamMember && titles.venue && titles.table && titles.location && ee.notFoundBody && ee.inactiveTitle && ee.inactiveBody && ee.connectionTitle && ee.connectionBody && ee.unavailableTitle && ee.unavailableBody && ee.retry), "L1", `${lang}: guest error copy complete`);
  check(Boolean(tf.tipAmount?.rangeHint && tf.payment?.checkoutTimeout), "L2", `${lang}: range hint + checkout timeout copy`);
  const all = JSON.stringify(ee);
  check(!/verification|onboarding/i.test(all), "L3", `${lang}: guest copy has no merchant wording`);
}
const de = JSON.parse(read("src/i18n/locales/de.json")) as { tipFlow: { qrLanding: { tipCta: string } } };
check(de.tipFlow.qrLanding.tipCta === "Trinkgeld geben", "L4", `German team-card button is German ("${de.tipFlow.qrLanding.tipCta}", was "Tip")`);

// ── R: recommendations (availability up front, idempotent retries, reassurance, no layout jump) ──
{
  const { tipAttemptIdempotencyKey, endTipAttempt } = await import("../src/app/lib/startGuestTipCheckout");
  const parts = ["b1", "e1", 1000, "l1", null, null, "de"];
  const k1 = tipAttemptIdempotencyKey(parts);
  check(/^[A-Za-z0-9_-]{16,64}$/.test(k1), "R1", "attempt key matches the server's accepted format");
  check(tipAttemptIdempotencyKey(parts) === k1, "R2", "retrying the same attempt reuses its key (server returns the same session)");
  const k2 = tipAttemptIdempotencyKey(["b1", "e1", 1500, "l1", null, null, "de"]);
  check(k2 !== k1, "R3", "a different amount is a new attempt (new key)");
  endTipAttempt();
  check(tipAttemptIdempotencyKey(["b1", "e1", 1500, "l1", null, null, "de"]) !== k2, "R4", "after the hand-off to Stripe, tipping again is a new attempt");
}
const checkoutSrc = read("src/app/lib/startGuestTipCheckout.ts");
check(/idempotencyKey,\s*\n\s*\},\s*\n\s*\{ signal: deadline\.signal \}/.test(checkoutSrc) && /\/\/ Handed to Stripe[^\n]*\n\s*endTipAttempt\(\);/.test(checkoutSrc), "R5",
  "checkout sends the attempt key and ends the attempt only after a successful hand-off");
check(/getGuestTipAvailability\(availabilityEmployeeId, businessId/.test(tipPage) && /tipsUnavailable \? \(/.test(tipPage) &&
  /selectedAmount && !processing && !tipsUnavailable/.test(tipPage), "R6", "tip page asks availability up front and shows a notice instead of amounts when tips cannot start");
const apiSrc = read("src/app/lib/api.ts");
check(/p\.startsWith\("\/api\/payments\/tip-availability"\)/.test(apiSrc) && /return res && typeof res\.acceptingTips === "boolean" \? res : null;/.test(apiSrc), "R7",
  "availability is a public guest call; an unknown answer leaves the page as before (checkout decides)");
const ratingSrc = read("src/app/pages/customer/RatingPage.tsx");
check(/CONFIRM_SLOW_NOTICE_MS = 10_000/.test(ratingSrc) && /tipFlow\.completion\.confirmSlow/.test(ratingSrc), "R8", "payment confirmation reassures the guest after 10s");
const qrLanding = read("src/app/pages/customer/QRLandingPage.tsx");
check(/poolLoading && !htmlBootPresent/.test(qrLanding) && /guest-team-skeleton/.test(qrLanding), "R9",
  "team placeholder re-renders when the boot leaves and has the list's footprint (no footer jump, CLS 0.15 → 0.03)");

// ── P: premium polish contracts ──────────────────────────────────────────────────────────────────
const picker = read("src/app/pages/customer/CustomerTeamPicker.tsx");
check(/className="guest-grid__tip"\s*\n\s*aria-label=\{tipButtonAria\(emp\.name\)\}/.test(picker) && /<li key=\{emp\.id\} className="guest-grid__card">/.test(picker) &&
  /variant="square"/.test(picker) && /cf\.employeeGridPhoto/.test(picker) && /guest-skel--card/.test(qrLanding), "P1",
  "team is the photo-card grid (photo/initial, name, role, labelled Tip button); placeholder has the same card shape");
check(/data-letter-avatar=""/.test(read("src/app/components/ui/letter-avatar.tsx")), "P2", "initials carry a styling hook (no visual change outside the guest pages)");
const css = read("src/styles/caretip-customer-flow-premium.css");
check(/\.customer-flow \[data-letter-avatar\],\s*\n\.tip-thanks \[data-letter-avatar\]/.test(css) && /--guest-accent: #eb992c;/.test(css), "P3", "soft initials scoped to guest pages; brand orange unchanged (#eb992c)");
check(/className="guest-pay-cta__amount"/.test(tipPage) && /tipFlow\.qrLanding\.secureFooter/.test(tipPage), "P4", "the pay button shows the amount, with the secure-payment line under it");
check(/prefers-reduced-motion: reduce\) \{\s*\n\s*\.guest-grid__card,/.test(css), "P5", "motion respects reduced-motion");
for (const lang of ["en", "de"]) {
  const tf = (JSON.parse(read(`src/i18n/locales/${lang}.json`)) as { tipFlow: { tipAmount: { unavailable?: Record<string, string> }; completion: { confirmSlow?: string } } }).tipFlow;
  const u = tf.tipAmount.unavailable;
  check(Boolean(u?.staffTitle?.includes("{{name}}") && u.staffBody && u.venueTitle && u.venueBody && tf.completion.confirmSlow), "P6", `${lang}: availability notice + reassurance copy`);
}

// ── Q: QR compatibility (routes and generated URLs unchanged) ────────────────────────────────────
const routes = read("src/app/routes.tsx");
for (const p of ["/staff/:slug", "/qr/business/:businessId", "/qr/employee/:employeeId", "/qr/location/:locationId", "/qr/table/:tableId", "/qr-landing/:businessId?", "/table/:qrSlug", "/tip-amount", "/payment", "/success", "/rating", "/tip-complete", "/:businessSlug/:employeeSlug", "/:businessSlug", "/business/:businessSlug"]) {
  check(routes.includes(`'${p}'`), "Q1", `route still served: ${p}`);
}
const urls = read("src/app/lib/appPublicUrl.ts");
for (const fn of ["publicEmployeeTipUrl", "publicBusinessTipUrl", "qrEmployeeLegacyUrl", "qrLocationUrl", "qrTableUrl", "qrBusinessUrl", "qrLandingUrl", "tableBySlugUrl"]) {
  check(new RegExp(`export function ${fn}\\(`).test(urls), "Q2", `QR URL builder unchanged: ${fn}`);
}

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} [${r.id}] ${r.detail}`);
if (failed.length) {
  console.log(`\nqr-journey-runtime: ${failed.length} failure(s)`);
  process.exit(1);
}
console.log(`\nqr-journey-runtime: ok (${results.length} checks)`);
process.exit(0);
