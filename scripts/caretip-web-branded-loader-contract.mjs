/**
 * Static contract: CareTip web-app branded startup loader stays one coherent system.
 * Run: node scripts/caretip-web-branded-loader-contract.mjs
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

const results = [];
const pass = (m) => results.push(`PASS: ${m}`);
const fail = (m) => results.push(`FAIL: ${m}`);

const html = read("index.html");
const polish = read("src/styles/caretip-ux-polish.css");
const globals = read("src/styles/globals.css");
const mark = read("src/app/components/CareTipPageLoader.tsx");
const screen = read("src/app/components/AppBrandedLoadingScreen.tsx");
const manager = read("src/app/context/AppLoadingManager.tsx");
const bridge = read("src/app/lib/htmlMarketingBootBridge.ts");
const bootLocale = read("public/boot-locale.js");
const main = read("src/main.tsx");
const en = read("src/i18n/locales/en.json");
const de = read("src/i18n/locales/de.json");

if (
  html.includes('id="caretip-html-boot"') &&
  html.includes('id="caretip-html-boot-coin"') &&
  html.includes("caretip-html-boot__coin-slab") &&
  html.includes("caretip-html-boot__coin-face--front") &&
  html.includes("caretip-html-boot__coin-face--back") &&
  html.includes("caretip-html-boot__tagline") &&
  !html.includes("caretip-html-boot__progress") &&
  !html.includes("caretip-html-boot__indeterminate")
) {
  pass("HTML cold-boot uses the CareTip coin mark + tagline (no progress line)");
} else fail("HTML cold-boot coin/tagline missing or the old progress line is back");

const htmlWithoutNoscript = html.replace(/<noscript>[\s\S]*?<\/noscript>/gi, "");
if (
  html.includes("caretip-html-boot-active") &&
  /#caretip-html-boot\s*\{[^}]*display:\s*flex/.test(html) &&
  !/#caretip-html-boot\s*\{[^}]*display:\s*none/.test(htmlWithoutNoscript) &&
  !/<div id="caretip-html-boot"[^>]*\shidden[\s>]/.test(html) &&
  !/<script>\s*\(function \(\)/.test(html)
) {
  pass("HTML cold-boot is CSS-visible without inline JS (CSP script-src 'self')");
} else fail("HTML cold-boot still hidden until inline script");

const taglineFilledByBootLocale =
  html.includes('id="caretip-html-boot-tagline"></p>') ||
  html.includes('id="caretip-html-boot-tagline">\n        </p>');
if (
  !html.includes("caretip-html-boot-message") &&
  !html.includes("caretip-html-boot-sub") &&
  !html.includes("caretip-html-boot__brand") &&
  (html.includes("Einen Moment bitte") || taglineFilledByBootLocale)
) {
  pass("HTML cold-boot has a single getting-ready sentence (no brand word + extra lines)");
} else fail("HTML cold-boot still has extra copy besides the tagline");

if (html.includes('role="status"') && html.includes('aria-busy="true"') && html.includes("caretip-html-boot-tagline")) {
  pass("HTML boot has loading semantics + one visible sentence");
} else fail("HTML boot a11y semantics incomplete");

if (
  bootLocale.includes("resolveBootTagline") &&
  bootLocale.includes("settingUpWorkspace") &&
  bootLocale.includes("applyHtmlBootCopy")
) {
  pass("HTML boot tagline is path-aware (guest / onboarding / default)");
} else fail("HTML boot path-aware tagline missing");

const RETIRED_LOADER_PARTS = [
  "__steps",
  "__shine",
  "__lift",
  "__track",
  "__progress",
  "__indeterminate",
  "loader-orbit",
  "loader-breathe",
  "loader-sweep",
  "loader-step",
  "loader-glide",
];
const reducedMotionBlock = (css) => (css.match(/@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\n\}/g) ?? []).join("\n");
if (
  polish.includes("app-branded-loader__coin-slab") &&
  polish.includes("@keyframes caretip-coin-turn") &&
  polish.includes("caretip-coin-turn 1.7s cubic-bezier(0.65, 0, 0.35, 1) infinite") &&
  polish.includes("linear-gradient(180deg, #fdab3e, #eb992c)") &&
  polish.includes("backface-visibility: hidden") &&
  reducedMotionBlock(polish).includes("caretip-coin-calm") &&
  polish.includes("muted-foreground") &&
  !polish.includes("app-branded-loader__spinner") &&
  !RETIRED_LOADER_PARTS.some((part) => polish.includes(`app-branded-loader${part}`) || polish.includes(`caretip-brand${part}`))
) {
  pass("React CSS: one coin turn in the icon gradient + reduced-motion fade (no progress line, gloss, orbit or steps)");
} else fail("React branded loader CSS incomplete or retired effects are back");

const walletPathOf = (src) => /d=\{?"(M322\.878 158\.649[^"]+)"/.exec(src)?.[1] ?? /"(M322\.878 158\.649[^"]+)"/.exec(src)?.[1] ?? null;
const htmlWallet = walletPathOf(html);
const markWallet = walletPathOf(mark);
if (
  html.includes("caretip-coin-turn 1.7s cubic-bezier(0.65, 0, 0.35, 1) infinite") &&
  html.includes("linear-gradient(180deg, #fdab3e, #eb992c)") &&
  html.includes("29.4% {\n          transform: rotateY(0deg);".replace(/\n/g, html.includes("\r\n") ? "\r\n" : "\n")) &&
  polish.includes("29.4% {\n    transform: rotateY(0deg);".replace(/\n/g, polish.includes("\r\n") ? "\r\n" : "\n")) &&
  reducedMotionBlock(html.replace(/^ {6}/gm, "")).includes("caretip-coin-calm") &&
  htmlWallet !== null &&
  htmlWallet === markWallet &&
  !RETIRED_LOADER_PARTS.some((part) => html.includes(`caretip-html-boot${part}`) || html.includes(`html-boot-${part.replace(/^loader-/, "")}`))
) {
  pass("HTML cold boot mirrors the React coin (same turn, gradient, wallet path, clock and reduced motion)");
} else fail("HTML cold-boot coin out of sync with the React loader");

if (
  bootLocale.includes("syncBootCoinClock") &&
  bootLocale.includes("var COIN_PAGE_CLOCK_START_MS = 400;") &&
  bootLocale.includes("animation.startTime = COIN_PAGE_CLOCK_START_MS") &&
  mark.includes("pinCoinToPageClock") &&
  mark.includes("const COIN_PAGE_CLOCK_START_MS = 400;") &&
  mark.includes("animation.startTime = COIN_PAGE_CLOCK_START_MS") &&
  mark.includes("if (!isAppShellInteractive()) pinCoinToPageClock(ref.current)") &&
  !html.includes("--caretip-coin-delay") &&
  !polish.includes("--caretip-coin-delay")
) {
  pass("HTML boot and React coin share one clock (hand-off continues the turn)");
} else fail("Coin clock not shared between boot-locale.js and CareTipCoinMark");

if (globals.includes("prefers-reduced-motion") && globals.includes(".app-setup-loading--exiting")) {
  pass("Overlay fade respects reduced-motion");
} else fail("Overlay reduced-motion missing");

if (
  mark.includes("CareTipBrandedLoaderMark") &&
  mark.includes("<CareTipCoinMark />") &&
  mark.includes("app-branded-loader__coin-slab") &&
  !mark.includes("app-branded-loader__progress") &&
  !mark.includes("app-branded-loader__indeterminate") &&
  !mark.includes("app-branded-loader__steps") &&
  !mark.includes("app-branded-loader__shine") &&
  mark.includes("common.gettingReady") &&
  mark.includes("app-branded-loader__tagline") &&
  !mark.includes("app-branded-loader__brand") &&
  !mark.includes("LoadingSpinner")
) {
  pass("Shared CareTipBrandedLoaderMark uses the coin mark + one getting-ready sentence");
} else fail("CareTipBrandedLoaderMark contract failed");

if (screen.includes("CareTipBrandedLoaderMark") && manager.includes("AppBrandedLoadingScreen")) {
  pass("AppLoadingManager hosts AppBrandedLoadingScreen (single React overlay)");
} else fail("React overlay host wiring missing");

if (
  screen.includes("tagline={status}") &&
  screen.includes("app-setup-loading--instant") &&
  !screen.includes("max-w-sm text-center text-sm font-medium")
) {
  pass("AppBrandedLoadingScreen uses one tagline and an opaque instant cover");
} else fail("AppBrandedLoadingScreen still stacks a second loading message or fades in over page copy");

// —— Loader UX (timing, exit, patience) ——
const themeInit = read("public/theme-init.js");
const timing = read("src/app/lib/appLoadingTiming.ts");
const managerSrc = manager;
if (
  !html.includes("html:not([data-boot-copy]) .caretip-html-boot__mark") &&
  html.includes("html[data-boot-google-return] .caretip-html-boot__mark") &&
  themeInit.includes('"/auth/google/complete"') &&
  themeInit.includes('setAttribute("data-boot-google-return", "")') &&
  /\.caretip-html-boot__mark \{\s*animation: caretip-boot-fade-in/.test(html)
) {
  pass("Boot coin is visible from the first paint (no script wait); only the Google return page hides it");
} else fail("Boot coin still waits for a script, or the Google return page is not protected");

if (
  /\.caretip-html-boot__tagline \{[^}]*min-height: calc\(0\.875rem \* 1\.45\)/.test(html) &&
  /\.caretip-html-boot__tagline \{[^}]*color: hsl\(0 0% 22%\)/.test(html) &&
  /html\.dark \.caretip-html-boot__tagline \{\s*color: hsl\(215 14% 72%\)/.test(html)
) {
  pass("Boot tagline keeps its line before the text arrives and matches the React tagline colours");
} else fail("Boot tagline shifts the coin or its colours differ from the React loader");

if (
  managerSrc.includes("dismissHtmlBootAfterExitFade();") &&
  bridge.includes(".finished.then(finish, finish)") &&
  !/beginHtmlBootBridgeExit\(\);\s*dismissHtmlMarketingBootBridge\(\);/.test(managerSrc)
) {
  pass("Boot screen crossfades out (removed after its fade, never in the same task)");
} else fail("Boot screen is still removed in the same task as its fade starts (hard cut)");

if (
  bootLocale.includes("var BOOT_SLOW_MS = 6000;") &&
  bootLocale.includes("var BOOT_STALLED_MS = 15000;") &&
  bootLocale.includes("enterBootProblemState") &&
  bootLocale.includes("__caretipOnBootLoadFailed") &&
  themeInit.includes("__caretipBootLoadFailed = true") &&
  html.includes('id="caretip-html-boot-retry"') &&
  /\.caretip-html-boot--stalled \.caretip-html-boot__coin-slab/.test(html) &&
  bootLocale.includes('slow: "Dauert etwas länger als gewohnt…"') &&
  bootLocale.includes('slow: "Taking a little longer than usual…"') &&
  bootLocale.includes('reload: "Neu laden"') &&
  bootLocale.includes('reload: "Reload"')
) {
  pass("Boot screen says when a wait is long and offers a reload when the app does not arrive");
} else fail("Boot screen patience (slow sentence, stalled state, reload) missing");

if (
  en.includes('"loadingSlow": "Taking a little longer than usual…"') &&
  de.includes('"loadingSlow": "Dauert etwas länger als gewohnt…"') &&
  mark.includes("useSlowWait(withTagline && !override)") &&
  mark.includes('"app-branded-loader--deferred"') &&
  polish.includes(".app-branded-loader--deferred .app-branded-loader__mark")
) {
  pass("React loader: slow sentence for long default waits; in-app waits fade in after 300 ms");
} else fail("React loader slow sentence or deferred in-app loader missing");

if (
  timing.includes("export const OVERLAY_SHOW_THRESHOLD_MS = 300;") &&
  timing.includes("export const SOFT_MIN_OVERLAY_VISIBLE_MS = 500;") &&
  timing.includes("shouldBypassOverlayShowThreshold(winnerKey, false) ? 0 : SOFT_MIN_OVERLAY_VISIBLE_MS")
) {
  pass("In-app overlay: 300 ms show threshold, 500 ms minimum once shown (hand-offs keep 0)");
} else fail("In-app overlay timing not as specified");

// A fading ancestor flattens the 3D coin and layers paint in source order: the rim must come first.
if (
  html.indexOf('class="caretip-html-boot__coin-edges"') < html.indexOf('caretip-html-boot__coin-face--back"') &&
  mark.indexOf('className="app-branded-loader__coin-edges"') < mark.indexOf('app-branded-loader__coin-face--back"') &&
  html.indexOf('caretip-html-boot__coin-face--back"') > 0
) {
  pass("Coin rim is drawn before its faces (no flat tile while the loader fades out)");
} else fail("Coin rim comes after a face: a fading loader shows a flat rim-coloured tile");

const contexts = read("src/app/lib/appLoadingContexts.ts");
if (
  contexts.includes('p.startsWith("/onboarding")') &&
  contexts.includes("common.creatingWorkspace")
) {
  pass("Cold-boot and route copy for /onboarding share Setting up your workspace");
} else fail("Onboarding boot copy is not aligned");

const onboarding = read("src/app/pages/BusinessOnboardingPage.tsx");
if (
  onboarding.includes("AuthBootstrapShell") &&
  onboarding.includes("onboardingHoldMessage") &&
  onboarding.includes("publishingOnboarding") &&
  onboarding.includes("GlobalAppLoadingHold")
) {
  pass("Onboarding page replaces the form during init/publish instead of stacking loaders");
} else fail("Onboarding page still stacks form copy under a second loader");

if (
  bridge.includes("caretip-html-boot-tagline") &&
  bridge.includes("setHtmlBootBridgeTagline") &&
  manager.includes("setHtmlBootBridgeTagline") &&
  !manager.includes("onlyAMoment") &&
  !manager.includes("setHtmlBootBridgeSub")
) {
  pass("HTML boot bridge updates the single tagline (no second onlyAMoment line)");
} else fail("HTML boot still tries to set a second sentence");

if (
  onboarding.includes("common.creatingWorkspace") &&
  mark.includes("taglineOverride") &&
  screen.includes("tagline={status}")
) {
  pass("Onboarding setup copy is a tagline override, not a stacked sentence");
} else fail("Onboarding workspace setup copy is not wired as a single tagline");

const authPage = read("src/app/components/AuthPage.tsx");
const mobileAuth = read("src/app/components/auth/mobileWeb/MobileWebAuthShell.tsx");
if (
  authPage.includes("auth.page.creatingAccountWait") &&
  !authPage.includes("common.creatingWorkspace") &&
  mobileAuth.includes("auth.page.creatingAccountWait") &&
  !mobileAuth.includes("common.creatingWorkspace")
) {
  pass("Signup form wait copy is account creation, not workspace setup");
} else fail("Signup still uses workspace-create copy on the auth form");

if (en.includes('"gettingReady": "Just a moment') && de.includes('"gettingReady": "Einen Moment bitte')) {
  pass("EN/DE default loading copy is calm product language");
} else fail("Default gettingReady copy missing");

if (
  !en.includes("Creating your workspace") &&
  !en.includes("Creating workspace") &&
  !de.includes("Ihr Workspace wird vorbereitet") &&
  !de.includes("Ihr Workspace wird erstellt")
) {
  pass("Old competing workspace sentences are gone from locale files");
} else fail("Locale files still contain competing Creating workspace copy");

if (bridge.includes("caretip-html-boot") && main.includes("dismissHtmlMarketingBootBridge")) {
  pass("Bootstrap failure dismisses HTML boot; bridge owns HTML fade-out");
} else fail("HTML boot bridge / failure path incomplete");

if (bootLocale.includes("installPublicLandingBootRetain") && bootLocale.includes("publicLandingRouteCommitted")) {
  pass("HTML boot node cannot be removed on / until landing (or error) DOM exists");
} else fail("Pre-React landing boot retain missing");

const splashPages = [
  "src/app/pages/SplashPage.tsx",
  "src/app/pages/BrandedSplashPage.tsx",
  "src/app/components/NewCareTipSplash.tsx",
];
for (const rel of splashPages) {
  try {
    read(rel);
    fail(`unexpected extra splash file present: ${rel}`);
  } catch {
    pass(`no competing splash page at ${rel}`);
  }
}

console.log(results.join("\n"));
const failed = results.filter((r) => r.startsWith("FAIL"));
if (failed.length) {
  console.error(`\n${failed.length} failure(s)`);
  process.exit(1);
}
console.log(`\nAll ${results.length} CareTip web branded-loader checks passed.`);
