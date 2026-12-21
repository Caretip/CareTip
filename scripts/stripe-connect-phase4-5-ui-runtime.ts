/**
 * Phase 4.5 — Stripe Connect UI/UX static + display-unit checks.
 * Run: npm run test:stripe-connect-phase4-5-ui
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatConnectPayoutAmount,
  sanitizePayoutFailureDisplay,
} from "../src/app/lib/connectPayoutDisplay";
import { classifyFetchError } from "../src/app/lib/listFilterUx";
import { ApiRequestError } from "../src/app/lib/apiError";
import { isAllowedStripeRedirectUrl } from "../src/app/lib/externalStripeRedirect";
import {
  stripeConnectCtaKey,
  stripeConnectShowsDashboardAccess,
} from "../src/app/lib/stripeConnectPresentation";
import type { ConnectStatus } from "../src/app/lib/api";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const results: string[] = [];
const pass = (m: string) => results.push(`PASS: ${m}`);
const fail = (m: string) => results.push(`FAIL: ${m}`);

function read(rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

function testAmountFormatting(): boolean {
  let ok = true;
  const eur = formatConnectPayoutAmount(12345, "eur", "en");
  if (!eur.includes("123.45") || !/€|EUR/i.test(eur)) {
    fail(`EUR cents must stay EUR, got ${eur}`);
    ok = false;
  }
  const usd = formatConnectPayoutAmount(500, "usd", "en");
  if (usd.includes("€") || !usd.includes("5.00")) {
    fail(`USD cents must not convert to EUR, got ${usd}`);
    ok = false;
  }
  if (ok) pass("payout amount uses payout currency (no EUR conversion)");
  return ok;
}

function testFailureSanitization(): boolean {
  let ok = true;
  if (sanitizePayoutFailureDisplay("sk_live_abc") !== null) {
    fail("secret-like failure text must be dropped");
    ok = false;
  }
  if (sanitizePayoutFailureDisplay("acct_123") !== null) {
    fail("acct_ failure text must be dropped");
    ok = false;
  }
  if (sanitizePayoutFailureDisplay("po_abc") !== null) {
    fail("po_ failure text must be dropped");
    ok = false;
  }
  const safe = sanitizePayoutFailureDisplay("Insufficient funds");
  if (safe !== "Insufficient funds") {
    fail(`safe failure text must pass through, got ${safe}`);
    ok = false;
  }
  if (ok) pass("payout failure display redacts Stripe ids/secrets");
  return ok;
}

function testClassifyFetchError(): boolean {
  let ok = true;
  if (classifyFetchError(new ApiRequestError("no", 401)) !== "permission") {
    fail("401 must classify as permission");
    ok = false;
  }
  if (classifyFetchError(new ApiRequestError("no", 403)) !== "permission") {
    fail("403 must classify as permission");
    ok = false;
  }
  if (classifyFetchError(new ApiRequestError("no", 404)) !== "api") {
    fail("404 must classify as api");
    ok = false;
  }
  if (classifyFetchError(new ApiRequestError("no", 504)) !== "network") {
    fail("504 must classify as network");
    ok = false;
  }
  if (ok) pass("list error classification maps 401/403/404/timeout");
  return ok;
}

function testNavigationBoundaries(): boolean {
  let ok = true;
  const billingNav = read("src/app/components/business/businessDashboardNav.ts");
  if (billingNav.includes("${BILLING_BASE}/payouts") || billingNav.includes("/dashboard/billing/payouts")) {
    fail("manager billing subnav must not include payouts");
    ok = false;
  }
  if (!billingNav.includes("stripeSubNavItems") || !billingNav.includes("STRIPE_CONNECT_HREF") || !billingNav.includes("STRIPE_PAYOUTS_HREF")) {
    fail("manager Stripe parent must include Connect and Payouts children");
    ok = false;
  }
  if (!billingNav.includes('id: "stripe"') || !billingNav.includes("/dashboard/stripe")) {
    fail("manager Stripe parent group missing");
    ok = false;
  }
  const lock = read("src/app/components/business/sidebar/sidebarNavLock.ts");
  if (!lock.includes('"/dashboard/stripe"')) {
    fail("Stripe nav must stay always-open (not subscription-locked)");
    ok = false;
  }
  const employeeNav = read("src/app/components/employee/employeeDashboardNav.ts");
  if (employeeNav.includes("/dashboard/stripe") || employeeNav.includes("dashboardNav.business.stripe")) {
    fail("employee nav must not include manager Stripe");
    ok = false;
  }
  const routes = read("src/app/routes.tsx");
  if (!routes.includes("BusinessStripePayoutsPage") || !routes.includes("BusinessStripeConnectPage")) {
    fail("manager Stripe Connect/Payouts routes missing");
    ok = false;
  }
  if (!routes.includes('Navigate to="/dashboard/stripe/payouts"')) {
    fail("legacy /dashboard/billing/payouts must redirect to Stripe payouts");
    ok = false;
  }
  if (
    !routes.includes("revenue/connect-payouts") ||
    !routes.includes('Navigate to="/platform-admin/revenue/scheduled-payout-operations"')
  ) {
    fail("admin connect-payouts must redirect to scheduled payout operations");
    ok = false;
  }
  const billingPanel = read("src/app/components/business/settings/BusinessSettingsBillingPanel.tsx");
  if (billingPanel.includes("BusinessStripeConnectCard")) {
    fail("Connect card must not remain on Billing → Subscription");
    ok = false;
  }
  const dashboard = read("src/app/pages/business/BusinessDashboard.tsx");
  if (!dashboard.includes("BusinessStripeConnectPrompt")) {
    fail("dashboard must surface Stripe Connect setup prompt");
    ok = false;
  }
  const onboarding = read("src/app/components/business/BusinessOnboardingFinishCta.tsx");
  if (!onboarding.includes("stripeNextHint")) {
    fail("onboarding finish must mention Stripe as the next setup step");
    ok = false;
  }
  if (ok) pass("Stripe parent nav; billing excludes payouts; employee Stripe nav absent");
  return ok;
}

function testNoMutationUi(): boolean {
  let ok = true;
  const files = [
    "src/app/components/business/settings/billing/ConnectPayoutsPanel.tsx",
    "src/app/pages/platform/revenue/PlatformConnectPayoutsPage.tsx",
    "src/app/components/connect/ConnectPayoutDetailDialog.tsx",
    "src/app/lib/api.ts",
  ];
  const banned = [
    "payouts.create",
    "createPayout(",
    "Pay Now",
    "Instant Payout",
    "Instant payout",
    "Withdraw",
    "externalAccounts",
    "cancelPayout",
  ];
  for (const file of files) {
    const src = read(file);
    for (const token of banned) {
      // "Withdraw" as a word or label (Withdraw, Withdrawal, Withdraw now), not inside an identifier such
      // as Stripe's dispute field fundsWithdrawnCents, which describes money Stripe took, not a payout action.
      const hit = token === "Withdraw" ? /(^|[^A-Za-z])Withdraw/.test(src) : src.includes(token);
      if (hit) {
        fail(`${file} must not contain ${token}`);
        ok = false;
      }
    }
  }
  const managerPanel = read("src/app/components/business/settings/billing/ConnectPayoutsPanel.tsx");
  if (managerPanel.includes("businessId")) {
    fail("manager payout panel must not send client businessId");
    ok = false;
  }
  if (ok) pass("Connect payout UI has no mutation / Pay Now / Withdraw");
  return ok;
}

function testGuestConnectMapping(): boolean {
  let ok = true;
  const errors = read("src/app/lib/errorMessages.ts");
  if (!errors.includes("CONNECT_NOT_READY")) {
    fail("ERROR_MAP must map CONNECT_NOT_READY");
    ok = false;
  }
  if (!errors.includes("This venue cannot accept tips right now.")) {
    fail("guest Connect failure copy missing");
    ok = false;
  }
  const payment = read("src/app/pages/customer/PaymentPage.tsx");
  if (!payment.includes("toUserFriendlyMessage")) {
    fail("PaymentPage must use toUserFriendlyMessage");
    ok = false;
  }
  if (ok) pass("guest Connect failure uses safe copy, not machine codes");
  return ok;
}

function testEmployeePayoutAction(): boolean {
  let ok = true;
  const nav = read("src/app/lib/notificationNavigation.ts");
  if (!nav.includes('if (type === "payout_paid" || type === "payout_completed") return "viewPayout"')) {
    fail("payout notifications must use viewPayout");
    ok = false;
  }
  if (
    !nav.includes('return "/employee/payments/history"') ||
    !nav.includes('return "/dashboard/stripe/payouts"')
  ) {
    fail("payout notifications must deep-link to Stripe payout history");
    ok = false;
  }
  if (ok) pass("payout notifications deep-link to payout history");
  return ok;
}

function testDetailAndOnboardingPresent(): boolean {
  let ok = true;
  const dialog = read("src/app/components/connect/ConnectPayoutDetailDialog.tsx");
  if (!dialog.includes("ConnectPayoutDetailDialog") || !dialog.includes("balanceLinesHint")) {
    fail("payout detail dialog missing");
    ok = false;
  }
  const connect = read("src/app/components/business/settings/billing/BusinessStripeConnectCard.tsx");
  if (connect.includes("disabledReason")) {
    fail("Connect card must not render disabledReason");
    ok = false;
  }
  if (!connect.includes("chargesOff") || !connect.includes("payoutsOff")) {
    fail("Connect card must surface charges/payouts disabled copy");
    ok = false;
  }
  if (
    !connect.includes("createConnectLoginLink") ||
    !connect.includes("startDashboard") ||
    !connect.includes('performExternalStripeRedirect(url, "expressDashboard")') ||
    !connect.includes("openDashboard")
  ) {
    fail("READY dashboard CTA must call Login Link helper, not Account Links");
    ok = false;
  }
  if (!connect.includes("createConnectAccountLink") || !connect.includes("startOnboarding")) {
    fail("Onboarding Account Link helper must remain");
    ok = false;
  }
  const dashboardFn = connect.slice(connect.indexOf("async function startDashboard"), connect.indexOf("if (loading && !data)"));
  if (dashboardFn.includes("createConnectAccountLink") || dashboardFn.includes('"connect"')) {
    fail("Open Stripe Dashboard must not reuse Account Link onboarding");
    ok = false;
  }
  const onboardFn = connect.slice(connect.indexOf("async function startOnboarding"), connect.indexOf("async function startDashboard"));
  if (!onboardFn.includes("createConnectAccountLink") || onboardFn.includes("createConnectLoginLink")) {
    fail("Update Stripe details / onboarding must keep Account Links");
    ok = false;
  }
  const connectPage = read("src/app/pages/business/stripe/BusinessStripePages.tsx");
  const connectFn = connectPage.slice(
    connectPage.indexOf("export function BusinessStripeConnectPage"),
    connectPage.indexOf("export function BusinessStripePayoutsPage"),
  );
  if (connectFn.includes("EmployeeStripeConnectionsCard") || connectFn.includes("getEmployeeStripeConnections")) {
    fail("Connect page must not duplicate employee Stripe connections; that roster lives on CareTip Payouts");
    ok = false;
  }
  const api = read("src/app/lib/api.ts");
  if (
    !api.includes('apiPath("/api/me/connect/login-link")') ||
    !api.includes("export async function createConnectLoginLink") ||
    !api.includes('apiPath("/api/me/connect/account-link")')
  ) {
    fail("Frontend must keep separate account-link and login-link helpers");
    ok = false;
  }
  if (api.includes("connect.stripe.com") && api.includes("createConnectLoginLink") && /createConnectLoginLink[\s\S]{0,400}connect\.stripe\.com/.test(api) === false) {
    // login helper should not hardcode Stripe hosts
  }
  const loginHelper = api.slice(api.indexOf("createConnectLoginLink"), api.indexOf("createConnectLoginLink") + 500);
  if (loginHelper.includes("connect.stripe.com") || loginHelper.includes("stripe.com/express")) {
    fail("Frontend Login Link helper must not hardcode Stripe Dashboard URLs");
    ok = false;
  }
  const statusCache = read("src/app/lib/stripeConnectStatusCache.ts");
  if (statusCache.includes("createConnectLoginLink") || statusCache.includes("login-link")) {
    fail("Connect status fetch must not generate Login Links");
    ok = false;
  }
  const admin = read("src/app/pages/platform/revenue/PlatformConnectPayoutsPage.tsx");
  if (!admin.includes("filterCurrency") || !admin.includes("createdFrom") || !admin.includes("fetchPlatformConnectPayout")) {
    fail("admin payouts page missing currency/date filters or detail fetch");
    ok = false;
  }
  if (ok) pass("detail dialog, Connect onboarding copy, admin filters present");
  return ok;
}

function testConnectReturnUrlsAndFee(): boolean {
  let ok = true;
  const connectSvc = read("backend/src/services/stripeConnect.service.ts");
  if (!connectSvc.includes("/dashboard/stripe/connect?connect=return") || !connectSvc.includes("/dashboard/stripe/connect?connect=refresh")) {
    fail("Account Link return/refresh must land on Stripe Connect page");
    ok = false;
  }
  if (connectSvc.includes("/dashboard/billing/subscription?connect=")) {
    fail("Account Link must not return to Billing subscription");
    ok = false;
  }
  const fees = read("backend/src/config/fees.ts");
  if (
    !fees.includes("export const CARETIP_FEE_PERCENT = 10") ||
    !fees.includes("CARETIP_FEE_FIXED_CENTS_EUR = 49")
  ) {
    fail("CareTip fee must remain 10 percent + €0.49");
    ok = false;
  }
  const dest = read("backend/src/services/connectTipDestination.service.ts");
  if (!dest.includes("CONNECT_NOT_READY") || !dest.includes("destination")) {
    fail("destination-charge Connect gate must remain");
    ok = false;
  }
  if (ok) pass("Connect return URLs, 10% + €0.49 fee, destination charges unchanged");
  return ok;
}

function testConnectRedirectAllowlist(): boolean {
  let ok = true;
  const src = read("src/app/lib/externalStripeRedirect.ts");
  if (/\*\.stripe\.com/.test(src) || src.includes('endsWith(".stripe.com")') || src.includes("endsWith('.stripe.com')")) {
    fail("Connect redirect must not use a Stripe subdomain wildcard");
    ok = false;
  }
  if (!src.includes("accounts.stripe.com") || !src.includes("connect.stripe.com")) {
    fail("Connect allowlist must include exact V2 accounts.stripe.com and V1 connect.stripe.com");
    ok = false;
  }
  if (src.includes("checkout.stripe.com") && src.includes('kind === "connect"') === false) {
    // checkout host must remain for checkout kind only; presence in file is expected
  }

  const allowed = [
    "https://accounts.stripe.com/r/acct_1Nv0FGQ9RKHgCVdK#alu_test",
    "https://connect.stripe.com/setup/s/test_v1_link",
  ];
  for (const url of allowed) {
    if (!isAllowedStripeRedirectUrl(url, "connect")) {
      fail(`Connect must allow official host ${new URL(url).hostname}`);
      ok = false;
    }
  }

  const rejected: Array<[string, string]> = [
    ["https://evil.stripe.com/r/acct_x", "attacker-controlled stripe subdomain"],
    ["https://accounts.stripe.com.evil.example/r/acct_x", "suffix lookalike host"],
    ["https://stripe.com/connect", "apex stripe.com"],
    ["http://accounts.stripe.com/r/acct_x", "non-HTTPS"],
    ["https://checkout.stripe.com/c/pay/cs_test", "checkout host on connect kind"],
    ["https://billing.stripe.com/p/session/test", "portal host on connect kind"],
    ["https://example.com/phish", "arbitrary external host"],
  ];
  for (const [url, why] of rejected) {
    if (isAllowedStripeRedirectUrl(url, "connect")) {
      fail(`Connect must reject ${why}: ${url}`);
      ok = false;
    }
  }

  if (
    !isAllowedStripeRedirectUrl("https://checkout.stripe.com/c/pay/cs_test", "checkout") ||
    isAllowedStripeRedirectUrl("https://accounts.stripe.com/r/acct_x", "checkout")
  ) {
    fail("Checkout redirect allowlist must stay checkout.stripe.com only");
    ok = false;
  }
  if (
    !isAllowedStripeRedirectUrl("https://billing.stripe.com/p/session/test", "portal") ||
    isAllowedStripeRedirectUrl("https://accounts.stripe.com/r/acct_x", "portal")
  ) {
    fail("Portal redirect allowlist must stay billing.stripe.com only");
    ok = false;
  }

  if (
    !isAllowedStripeRedirectUrl("https://stripe.com/express/Ln7FfnNpUcCU", "expressDashboard") ||
    !isAllowedStripeRedirectUrl("https://connect.stripe.com/express/acct_test", "expressDashboard")
  ) {
    fail("Express Dashboard redirect must allow stripe.com/express and connect.stripe.com/express");
    ok = false;
  }
  if (
    isAllowedStripeRedirectUrl("https://stripe.com/express/Ln7FfnNpUcCU", "connect") ||
    isAllowedStripeRedirectUrl("https://stripe.com/docs", "expressDashboard") ||
    isAllowedStripeRedirectUrl("https://dashboard.stripe.com/acct_x", "expressDashboard") ||
    isAllowedStripeRedirectUrl("https://stripe.com/connect", "expressDashboard")
  ) {
    fail("Express Dashboard allowlist must not accept onboarding/docs/full dashboard hosts");
    ok = false;
  }

  if (ok) pass("Connect redirect allows exact V1/V2 Stripe hosts; rejects wildcards and other kinds");
  return ok;
}

function sampleConnectStatus(overrides: Partial<ConnectStatus>): ConnectStatus {
  return {
    status: "not_connected",
    stripeConfigured: true,
    hasAccount: false,
    chargesEnabled: false,
    payoutsEnabled: false,
    detailsSubmitted: false,
    requirementsDueCount: 0,
    disabledReason: null,
    updatedAt: null,
    readyForPayouts: false,
    ...overrides,
  };
}

function testDashboardPresentationAndCopy(): boolean {
  let ok = true;
  const ready = sampleConnectStatus({
    status: "ready",
    hasAccount: true,
    chargesEnabled: true,
    payoutsEnabled: true,
    detailsSubmitted: true,
    readyForPayouts: true,
  });
  const incomplete = sampleConnectStatus({
    status: "onboarding_incomplete",
    hasAccount: true,
  });
  const disconnected = sampleConnectStatus({ status: "not_connected" });

  if (stripeConnectCtaKey(ready) !== null || !stripeConnectShowsDashboardAccess(ready)) {
    fail("READY must hide onboarding CTA and show dashboard access");
    ok = false;
  }
  if (
    stripeConnectCtaKey(incomplete) !== "business.billing.connect.continue" ||
    stripeConnectShowsDashboardAccess(incomplete)
  ) {
    fail("incomplete must keep onboarding CTA and hide dashboard");
    ok = false;
  }
  if (
    stripeConnectCtaKey(disconnected) !== "business.billing.connect.connect" ||
    stripeConnectShowsDashboardAccess(disconnected)
  ) {
    fail("not-connected must keep Connect CTA and hide dashboard");
    ok = false;
  }

  const en = JSON.parse(read("src/i18n/locales/en.json")) as {
    business: { billing: { connect: Record<string, string> } };
  };
  const de = JSON.parse(read("src/i18n/locales/de.json")) as {
    business: { billing: { connect: Record<string, string> } };
  };
  const enC = en.business.billing.connect;
  const deC = de.business.billing.connect;
  if (
    enC.openDashboard !== "Open Stripe Dashboard" ||
    deC.openDashboard !== "Stripe-Dashboard öffnen" ||
    !enC.openDashboardError ||
    !deC.openDashboardError ||
    /full stripe dashboard/i.test(enC.openDashboard) ||
    /full stripe dashboard/i.test(enC.statusReadyBody) ||
    /Express/i.test(enC.openDashboard) ||
    /Express/i.test(deC.openDashboard) ||
    /login_link/i.test(enC.openDashboard)
  ) {
    fail("EN/DE dashboard copy missing or uses internal Stripe terms");
    ok = false;
  }
  if (!enC.manage || !deC.manage || !enC.viewPayouts || !deC.viewPayouts) {
    fail("Update details / payout history copy missing");
    ok = false;
  }

  if (ok) pass("READY dashboard CTA presentation + EN/DE copy");
  return ok;
}

function testPayoutHistoryUx(): boolean {
  let ok = true;
  const badges = read("src/app/components/connect/ConnectPayoutBadges.tsx");
  if (badges.includes("text-success") || badges.includes("bg-success")) {
    fail("Payout status must not use low-contrast --success token");
    ok = false;
  }
  if (!badges.includes("font-semibold text-foreground") || !badges.includes("rounded-full")) {
    fail("Paid status must be readable text with a non-color-only marker");
    ok = false;
  }
  const panel = read("src/app/components/business/settings/billing/ConnectPayoutsPanel.tsx");
  if (panel.includes("ConnectPayoutReconBadge") || panel.includes("colReconciliation")) {
    fail("Manager payout table must not promote CareTip sync as a primary column");
    ok = false;
  }
  if (
    !panel.includes("createConnectLoginLink") ||
    !panel.includes('performExternalStripeRedirect(url, "expressDashboard")') ||
    !panel.includes("viewInStripe")
  ) {
    fail("Payout page must offer Stripe Dashboard via Login Link on click");
    ok = false;
  }
  if (panel.includes("createConnectLoginLink()") && panel.includes("useEffect") && /useEffect\([\s\S]*createConnectLoginLink/.test(panel)) {
    fail("Login Links must not be generated on payout page load");
    ok = false;
  }
  const en = JSON.parse(read("src/i18n/locales/en.json")) as {
    business: { billing: { payouts: Record<string, string> } };
  };
  const de = JSON.parse(read("src/i18n/locales/de.json")) as {
    business: { billing: { payouts: Record<string, string> } };
  };
  if (en.business.billing.payouts.viewInStripe !== "View detailed payouts in Stripe") {
    fail("EN viewInStripe copy missing");
    ok = false;
  }
  if (de.business.billing.payouts.viewInStripe !== "Auszahlungsdetails in Stripe anzeigen") {
    fail("DE viewInStripe copy missing");
    ok = false;
  }
  const detail = read("src/app/components/connect/ConnectPayoutDetailDialog.tsx");
  if (!detail.includes("ConnectPayoutReconBadge") || !detail.includes("reconExplainI18nKey")) {
    fail("Payout detail must retain reconciliation meaning");
    ok = false;
  }
  if (ok) pass("Payout history status contrast, demoted sync, Stripe Dashboard CTA");
  return ok;
}

function testConnectPagePayoutOwnership(): boolean {
  let ok = true;
  const pages = read("src/app/pages/business/stripe/BusinessStripePages.tsx");
  if (pages.includes("BusinessRecentPayoutsPreview") || pages.includes("listMyConnectPayouts")) {
    fail("Connect page must not duplicate recent payouts");
    ok = false;
  }
  if (pages.includes("EmployeeStripeConnectionsCard")) {
    fail("Connect page must not render EmployeeStripeConnectionsCard");
    ok = false;
  }
  if (!pages.includes("ConnectPayoutsPanel")) {
    fail("Payouts page must render ConnectPayoutsPanel for Stripe payout history");
    ok = false;
  }
  if (pages.includes("BusinessPayoutsCareTipView")) {
    fail("Payout page must not embed duplicate tip distribution / CareTip tab UI");
    ok = false;
  }
  if (!pages.includes("/dashboard/tips/tip-distribution")) {
    fail("Legacy ?view=caretip must redirect to canonical tip distribution route");
    ok = false;
  }
  const caretip = read(
    "src/app/components/business/settings/billing/BusinessPayoutsCareTipView.tsx",
  );
  if (caretip.includes("listMyConnectPayouts") || caretip.includes("activityTitle")) {
    fail("CareTip employee connections must not render business payout history");
    ok = false;
  }
  if (
    !caretip.includes("getEmployeeStripeConnections") ||
    caretip.includes("getBusinessStats")
  ) {
    fail("Employee connections on CareTip Payouts must use the dedicated snapshot endpoint");
    ok = false;
  }
  const svc = read("backend/src/services/employeeStripeConnections.service.ts");
  if (svc.includes("stripe.accounts") || svc.includes("stripe.payouts") || svc.includes("acct_")) {
    fail("Employee connections snapshot must not call Stripe or expose full account ids");
    ok = false;
  }
  if (!svc.includes("stripeAccountSuffix") || !svc.includes("toEmployeePayoutConnectionState")) {
    fail("Employee connections must reuse authoritative status + suffix helpers");
    ok = false;
  }
  const panel = read("src/app/components/business/settings/billing/ConnectPayoutsPanel.tsx");
  if (!panel.includes("listMyConnectPayouts") || !panel.includes("activityTitle")) {
    fail("Payouts page must remain the owner of payout history");
    ok = false;
  }
  if (!panel.includes("businessPayoutMetricsMode") || !panel.includes("setupTitle")) {
    fail("Business payouts must use setup state when Stripe is unconnected");
    ok = false;
  }
  if (ok) pass("Connect owns business Stripe + routing; CareTip Payouts owns employee connections");
  return ok;
}

function testStripeConnectionMessaging(): boolean {
  let ok = true;
  const en = JSON.parse(read("src/i18n/locales/en.json")) as {
    employee: { dashboard: Record<string, string>; payouts: { dashboard: Record<string, string> } };
    business: {
      fixConnect: Record<string, string>;
      stripe: { payoutsWorkspace: { business: Record<string, string> } };
    };
  };
  const de = JSON.parse(read("src/i18n/locales/de.json")) as typeof en;
  if (/cannot send you tips/i.test(en.employee.dashboard.fixConnectDesc ?? "")) {
    fail("Employee dashboard must not claim guests cannot tip when Stripe is unconnected");
    ok = false;
  }
  if (!/Guests can tip/i.test(en.employee.dashboard.fixConnectDesc ?? "")) {
    fail("Employee dashboard must state guests can tip before employee Stripe setup");
    ok = false;
  }
  // Business: guests cannot tip until the venue's Stripe account is ready (destination-charge gate
  // in assertBusinessReadyForConnectTipDestination), in every payout mode. Keep the copy short.
  const bizKeys = ["title", "description", "titleIncomplete", "descriptionIncomplete", "action", "actionComplete"];
  for (const [lang, msgs] of [["en", en], ["de", de]] as const) {
    for (const key of bizKeys) {
      const value = msgs.business.fixConnect[key] ?? "";
      if (!value) {
        fail(`${lang} business.fixConnect.${key} missing`);
        ok = false;
      } else if (value.length > 80) {
        fail(`${lang} business.fixConnect.${key} must stay short (<= 80 chars)`);
        ok = false;
      }
    }
    for (const key of ["fixConnectTitle", "fixConnectDesc", "fixConnectTitleIncomplete", "fixConnectDescIncomplete"]) {
      const value = msgs.employee.dashboard[key] ?? "";
      if (!value || value.length > 80) {
        fail(`${lang} employee.dashboard.${key} must exist and stay short (<= 80 chars)`);
        ok = false;
      }
    }
  }
  if (!/Guests can tip once/i.test(en.business.fixConnect.description ?? "")) {
    fail("Business fixConnect must say guests can tip only once the venue is connected");
    ok = false;
  }
  if (!en.employee.payouts.dashboard.setupTitle || !en.business.stripe.payoutsWorkspace.business.setupTitle) {
    fail("Unconnected payout setup titles missing");
    ok = false;
  }
  const employeeMetrics = read("src/app/components/employee/EmployeePayoutDashboardMetrics.tsx");
  if (!employeeMetrics.includes("employeePayoutMetricsMode") || !employeeMetrics.includes("setupTitle")) {
    fail("Employee payout metrics must use setup state when unconnected");
    ok = false;
  }
  const employeePrompt = read("src/app/components/employee/EmployeeStripeConnectPrompt.tsx");
  if (!employeePrompt.includes("employeeStripeConnectPromptActive")) {
    fail("Employee Stripe prompt must remain Mode B aware (employeeStripeConnectPromptActive)");
    ok = false;
  }
  const businessPrompt = read("src/app/components/business/BusinessStripeConnectPrompt.tsx");
  for (const [name, src, linkFn] of [
    ["Employee", employeePrompt, "createEmployeeConnectAccountLink"],
    ["Business", businessPrompt, "createConnectAccountLink"],
  ] as const) {
    if (!src.includes(linkFn) || !src.includes(`performExternalStripeRedirect(url, "connect")`)) {
      fail(`${name} Stripe prompt button must open Stripe directly (Account Link + allow-listed redirect)`);
      ok = false;
    }
  }
  if (!businessPrompt.includes("getEmployeeTipPayoutMode")) {
    fail("Business Stripe prompt fingerprint must include payout mode");
    ok = false;
  }
  if (ok) pass("Stripe connection messaging matches Mode A/B + unconnected payout setup");
  return ok;
}

let failed = 0;
failed += testAmountFormatting() ? 0 : 1;
failed += testFailureSanitization() ? 0 : 1;
failed += testClassifyFetchError() ? 0 : 1;
failed += testNavigationBoundaries() ? 0 : 1;
failed += testNoMutationUi() ? 0 : 1;
failed += testGuestConnectMapping() ? 0 : 1;
failed += testEmployeePayoutAction() ? 0 : 1;
failed += testDetailAndOnboardingPresent() ? 0 : 1;
failed += testConnectReturnUrlsAndFee() ? 0 : 1;
failed += testConnectRedirectAllowlist() ? 0 : 1;
failed += testDashboardPresentationAndCopy() ? 0 : 1;
failed += testPayoutHistoryUx() ? 0 : 1;
failed += testConnectPagePayoutOwnership() ? 0 : 1;
failed += testStripeConnectionMessaging() ? 0 : 1;

for (const line of results) console.log(line);
console.log(failed === 0 ? `\nOK: ${results.length} checks` : `\nFAILED: ${failed} check group(s)`);
process.exit(failed === 0 ? 0 : 1);
