/**
 * Google Sign-In (GIS) mount / hit-test lifecycle — source regression for the
 * Firefox Android multi-tap bug (near-invisible iframe overlay + parent
 * transform + delayed/conditional remount).
 * Run: npm run test:google-signin-gsi
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const results: string[] = [];
const pass = (m: string) => results.push(`PASS: ${m}`);
const fail = (m: string) => results.push(`FAIL: ${m}`);

const root = path.dirname(fileURLToPath(new URL(".", import.meta.url)));

function read(rel: string): string {
  return readFileSync(path.join(root, rel), "utf8");
}

const row = read("src/app/components/auth/OAuthProviderRow.tsx");
const authButton = read("src/app/components/auth/AuthGoogleLoginButton.tsx");
const gsiButton = read("src/app/components/auth/GoogleGsiButton.tsx");
const gsiClient = read("src/app/lib/googleGsiClient.ts");
/** The sign-in button and the component that calls Google's renderButton, read together. */
const googleButton = `${authButton}\n${gsiButton}\n${gsiClient}`;
const css = read("src/styles/caretip-oauth-circles.css");
const authCss = read("src/styles/caretip-auth.css");
const app = read("src/app/App.tsx");
const oauthScope = read("src/app/components/auth/AuthGoogleOAuthScope.tsx");
const verifier = read("backend/src/services/oauth/googleVerifier.ts");

if (!row.includes("gsiMounted") && !row.includes("setGsiMounted")) {
  pass("GoogleLogin is not delayed behind a post-paint gsiMounted gate");
} else {
  fail("OAuthProviderRow must not delay GIS behind gsiMounted");
}

if (
  row.includes("if (!showGoogle) return null;") &&
  row.includes("<AuthGoogleLoginButton") &&
  authButton.includes("<GoogleGsiButton") &&
  !row.includes("gsiMounted && showGoogle && !disabled")
) {
  pass("GoogleLogin stays mounted while Google is configured (not torn down on disabled)");
} else {
  fail("GoogleLogin must remain mounted whenever Google is configured");
}

if (!/setTimeout\s*\(/.test(row) && !row.includes("dispatchEvent") && !/\.click\s*\(/.test(row)) {
  pass("OAuthProviderRow has no synthetic click / timeout GIS hacks");
} else {
  fail("OAuthProviderRow must not synthesize GIS clicks or use arbitrary delays");
}

if (row.includes("onSuccess={onGoogleSuccess}") && row.includes("useCallback")) {
  pass("GIS onSuccess is a stable callback (not an inline function)");
} else {
  fail("GIS onSuccess must be wrapped in useCallback");
}

if (
  gsiButton.includes('type: "standard"') &&
  authButton.includes('text="continue_with"') &&
  gsiButton.includes('shape: "rectangular"') &&
  gsiButton.includes("renderGoogleGsiButton(host") &&
  /Math\.min\(GSI_MAX_WIDTH, Math\.max\(GSI_MIN_WIDTH/.test(authButton)
) {
  pass("GIS renders the standard Continue with Google button within its 200–400px width limits");
} else {
  fail("GoogleLogin must be the standard rectangular button with a clamped pixel width");
}

// Neutral button: Google personalizes the large button ("Continue as <name>" + email + photo) for
// returning visitors and offers no opt-out; medium/small buttons are documented as never personalized.
const settingsSection = read("src/app/components/business/settings/LinkedOAuthAccountsSection.tsx");
if (
  /const GSI_SIZE = "(medium|small)" as const;/.test(authButton) &&
  authButton.includes("size={GSI_SIZE}") &&
  !/size="large"/.test(authButton + settingsSection)
) {
  pass("GIS renders the medium button, which Google never personalizes with the visitor's account");
} else {
  fail('GoogleLogin must use size "medium" (or "small"): the large button shows the returning user\'s name, email and photo');
}

if (
  gsiClient.includes("auto_select: false") &&
  !/\.prompt\(/.test(gsiClient + gsiButton) &&
  !googleButton.includes("login_hint") &&
  !googleButton.includes("use_fedcm_for_button") &&
  !/useGoogleOneTapLogin|google\.accounts\.id\.prompt/.test(row + googleButton)
) {
  pass("No One Tap, auto-select or login_hint: no account is shown or picked before the user clicks");
} else {
  fail("Google sign-in must not enable One Tap, auto_select or login_hint");
}

// One border, Google's own. CareTip's frame draws nothing around the button: a CareTip outline plus
// cropping relied on Google's iframe sitting at one exact offset, which Google changes by state (e.g. a
// visitor with a Google session), and both outlines then showed as a double line.
const frameRules = [...css.matchAll(/([^{}]*\.caretip-oauth-google-button__frame(?![\w-])[^{}]*)\{([^}]*)\}/g)]
  .filter(([, sel]) => !sel.includes("__placeholder"))
  .map(([, , body]) => body)
  .join("\n");
if (
  !/(^|[^-])border(-top|-bottom|-left|-right)?\s*:/.test(frameRules) &&
  !/overflow\s*:\s*hidden/.test(frameRules) &&
  !/(^|[^-])background(-color)?\s*:/.test(frameRules) &&
  !/box-shadow\s*:/.test(frameRules) &&
  !/\.caretip-oauth-google-button__frame(::(after|before)|:focus)/.test(css) &&
  !/BLEED/.test(googleButton)
) {
  pass("Google button shows only Google's own border (CareTip's frame draws no outline, background or crop)");
} else {
  fail("The Google frame must not draw a border, background, box-shadow or ::after/::before, nor crop Google's button");
}

// Google positions its own iframe (inline size + margins that centre the button). An !important author
// rule beats that inline style, so none may target Google's iframe.
const iframeOverride = /\.caretip-oauth-(google-button|gsi-host)[^{}]*iframe[^{}]*\{[^}]*(margin|min-height|height)\s*:[^;]*!important/;
if (!iframeOverride.test(css) && /\.caretip-auth-oauth iframe:not\(\.caretip-oauth-gsi-host iframe\)/.test(authCss) && !/\.caretip-auth-oauth iframe\s*[{,]/.test(authCss)) {
  pass("Google's iframe keeps Google's own size and margins (no !important overrides)");
} else {
  fail("No CSS may force margin/height on Google's button iframe; caretip-auth.css iframe rules must exclude .caretip-oauth-gsi-host");
}

if (!row.includes("caretip-oauth-circle__gsi") && !row.includes("OAUTH_LOGO_SRC.google")) {
  pass("No branded logo overlay sits on top of the GIS iframe");
} else {
  fail("The Google button must not be covered by a logo overlay");
}

if (css.includes("opacity: 0.02") || css.includes("opacity: 0.011") || /opacity:\s*0\s*;/.test(css)) {
  fail("GIS button must not use near-zero opacity (Firefox treats it as inactive)");
} else {
  pass("GIS button is not hidden behind near-zero opacity");
}

// No blink on return visits: Google's script is added once per page and kept; a later mount sees it
// at once instead of waiting for a fresh copy to load (the old wrapper re-added it on every mount).
if (
  /if \(isGoogleGsiReady\(\)\) return Promise\.resolve\(true\);/.test(gsiClient) &&
  /useState\(isGoogleGsiReady\)/.test(gsiButton) &&
  !/return \(\) => \{[^}]*remove/.test(oauthScope + gsiButton)
) {
  pass("Google's script loads once per page session and is never removed on unmount");
} else {
  fail("Google's script must load once per page and be reused (no re-add/remove per visit)");
}

// One visible change: a cover hides Google's draft→final swap and fades once. Only the cover fades;
// Google's button is never transparent.
if (
  /caretip-oauth-google-button__cover/.test(authButton) &&
  /opacity: painted \? 0 : 1/.test(authButton) &&
  /onPainted=\{\(\) => setPainted\(true\)\}/.test(authButton) &&
  /PAINT_FALLBACK_MS/.test(gsiButton) &&
  !/opacity/.test(gsiButton) &&
  /\.caretip-oauth-google-button__cover \{[^}]*pointer-events: none/.test(css)
) {
  pass("Cover over Google's button fades once Google's real button painted (button itself stays opaque, clicks pass through)");
} else {
  fail("Google's draft/final swap must be covered and revealed once; never fade Google's own button");
}

const googleSlotCss = css.slice(css.indexOf(".caretip-oauth-google-slot {"));
if (
  /\.caretip-oauth-google-slot \{[^}]*transform: none/.test(css) &&
  !/\.caretip-oauth-google[^{]*:(hover|active)/.test(googleSlotCss)
) {
  pass("Google button is excluded from :hover/:active transforms that shift the GIS iframe");
} else {
  fail("Google button must not apply :active/:hover transforms over the GIS iframe");
}

if (css.includes("touch-action: manipulation")) {
  pass("Google button keeps touch-action: manipulation");
} else {
  fail("Google button must keep touch-action: manipulation");
}

if (authCss.includes(".caretip-auth-oauth iframe:not(.caretip-oauth-gsi-host iframe)") && authCss.includes("min-height: 3rem !important")) {
  pass("caretip-auth.css keeps its generic oauth iframe rules for other iframes only");
} else {
  fail("Unexpected caretip-auth.css oauth iframe drift");
}

if (app.includes("GoogleOAuthProvider") || app.includes("AuthGoogleOAuthScope") || app.includes("loadGoogleGsi")) {
  fail("Google's script must not load from the public landing App tree");
} else {
  pass("Public App tree does not mount GIS on caretip.de first paint");
}

if (
  oauthScope.includes("loadGoogleGsi") &&
  row.includes("AuthGoogleOAuthScope") &&
  row.includes("AuthGoogleLoginButton") &&
  row.includes("onSocialCredential") &&
  gsiClient.includes("id.renderButton(parent, options)")
) {
  pass("GIS still flows Google's renderButton → onSocialCredential (no custom fake button)");
} else {
  fail("Do not replace the official GIS button with a custom control");
}

if (
  verifier.includes("verifyIdToken") &&
  verifier.includes("audience") &&
  !row.includes("localStorage.setItem")
) {
  pass("Backend Google ID-token verification remains the source of identity");
} else {
  fail("Must not weaken backend Google credential verification");
}

const failed = results.filter((r) => r.startsWith("FAIL:"));
for (const line of results) console.log(line);
if (failed.length) {
  console.error(`\n${failed.length} Google GIS lifecycle check(s) failed`);
  process.exit(1);
}
console.log("\nAll google-signin-gsi lifecycle checks passed");
