# API hostname migration: `caretip.onrender.com` → `api.caretip.de`

Last reviewed 2026-11-27. Canonical API host: **`https://api.caretip.de`** (a Render custom domain on the
same web service). The Render-generated `https://caretip.onrender.com` still answers and must keep
answering until every retirement criterion in section 7 is met. Cloudflare comes after this migration
(`docs/ops/ddos-resilience.md`, section 5).

## 1. Current architecture (verified 2026-11-27)

| Component | API host | How verified |
|---|---|---|
| Web app (Netlify, `caretip.de`) | `VITE_API_URL=https://api.caretip.de` | Live production bundle (read-only fetch) |
| Web legacy session move | `VITE_LEGACY_API_URL=https://caretip.onrender.com` | Live production bundle |
| Web `/api/*` proxy (OAuth callbacks, same-origin calls) | `public/_redirects` → `https://api.caretip.de/api/:splat` | Repository |
| Web CSP `connect-src` | `https://*.caretip.de`, `wss://*.caretip.de`, plus exact legacy `https://`/`wss://caretip.onrender.com` | Live response header + `scripts/spa-csp-policy.mjs` |
| Mobile app (Expo) | **Was** `caretip.onrender.com` (production + preview); now `api.caretip.de` in the repository | Repository; not yet built or released |
| Render Cron Jobs (`render.yaml`) | `CARE_TIP_API_ORIGIN=https://api.caretip.de` | Repository only; **dashboard values not verified** |
| Backend public URL (`resolvePublicApiBaseUrl`) | `PUBLIC_API_BASE_URL`, else Render's `RENDER_EXTERNAL_URL` (`*.onrender.com`) | Repository; Render value not verified |
| Both hosts | `GET /api/health` → 200 on `api.caretip.de`, `caretip.onrender.com`, `caretip.de` (proxy) | Live, read-only |

Host-independent (no change needed): CORS and Socket.IO origins (the frontend origins `caretip.de` /
`www.caretip.de`, never the API host), Stripe Checkout/Connect return URLs and email links
(`FRONTEND_URL`), web Google and Facebook OAuth (callbacks on the page origin, proxied by Netlify), web
Apple sign-in (popup, return URL = page origin).

## 2. Old-host references and their classification

| Reference | Class | Action |
|---|---|---|
| `mobile/constants/config.ts` `PRODUCTION_API_URL`, `mobile/eas.json` (preview, production) | 1 Active production | **Changed** to `api.caretip.de`; needs a mobile release (section 4) |
| Apple Services ID Return URL `…onrender.com/api/auth/apple/native-callback` (Android Sign in with Apple, built from the mobile API URL) | 1 Active production | Add the `api.caretip.de` URL **before** the mobile release (section 5) |
| Netlify `VITE_LEGACY_API_URL` + `src/app/lib/legacySessionMigration.ts` | 2 Legacy compatibility | Keep; remove at retirement step R1 |
| CSP exact `https://`/`wss://caretip.onrender.com` (`scripts/spa-csp-policy.mjs` → `public/_headers`, `vercel.json`; `scripts/csp-verify.mjs`) | 2 Legacy compatibility | **Removed from the repository 2026-11-27** (R1); `csp-verify` now forbids the host. Live once Netlify deploys it |
| Backend `resolvePublicApiBaseUrl` fallback to `RENDER_EXTERNAL_URL` | 2 (latent) | Set `PUBLIC_API_BASE_URL` on Render (section 5); startup now warns while unset |
| Backend `FACEBOOK_OAUTH_REDIRECT_URI` override (Render env, if set) | 2 (latent) | **Fixed 2026-11-28:** a production override on `*.onrender.com` or `RENDER_EXTERNAL_URL` is now always ignored. Before, it was ignored only while `PUBLIC_API_BASE_URL` was unset, so setting that variable would have sent web Facebook sign-in to the Render host. Owner: delete the variable on Render if it names an API host |
| Cron runner default (`backend/scripts/render-category-retention-http.{mjs,sh}`) | 2 | **Changed** to `api.caretip.de` (used only when `CARE_TIP_API_ORIGIN` is unset) |
| `render.yaml` cron jobs: `ORIGIN_PROTECTION_SECRET` | Config | **Declared 2026-11-28** (`sync: false`, value only in the Dashboard) on every Blueprint job; `test:api-hostname-migration` keeps it so |
| Cloudflare DNS `api.caretip.de` CNAME → `caretip.onrender.com` (proxied) | Required | Keep: it is how Cloudflare reaches Render; disabling the Render subdomain (R3) does not affect it |
| Old mobile builds already installed | 2 | Keep the old host until adoption (section 4) |
| `refreshToken.service.ts` (SameSite=None on non-first-party hosts) | 2 | Keep; harmless after retirement |
| `backend/scripts/first-party-api-domain-runtime.ts`, `scripts/first-party-api-domain-frontend-runtime.ts`, `scripts/authed-file-url-runtime.ts`, `src/app/lib/pageOriginAuthRefresh.runtime.ts`, `mobile/scripts/share-service-runtime.ts` | 3 Test | Keep (they test legacy handling) |
| Live/one-off verification scripts: `backend/scripts/employee-stripe-phase-*`, `stripe-payout-*`, `e2e-euro90-*`, `marie-testerin-remediation-e2e.ts`, `stripe-full-e2e-production-readiness.ts` | 5 Safe to remove/update after migration | Not run; no runtime effect. Update the host before reusing any of them |
| `.env.example`, `docs/ops/*.md`, `scripts/sanitize-docs-secrets.mjs` | 4 Documentation | `.env.example` and runbooks updated |

## 3. Session migration

**Web.** Refresh cookies are host-only (`caretip_refresh`, no `Domain`), `HttpOnly`, `Secure`, `Path=/`;
`SameSite=Lax` on `api.caretip.de` (first-party to `caretip.de`), `None` on the Render host. A browser whose
session lives on the old host has no cookie on the new one, so on its first refresh the SPA:
1. refreshes once against `VITE_LEGACY_API_URL` (rotates the old cookie, receives an access token);
2. calls `POST /api/auth/session/migrate` on `api.caretip.de` with that token, which revokes the old session
   and sets a new-host cookie.

Runs inside the cross-tab refresh lock (no duplicate refreshes), writes no token to storage (only a
completion marker), retries once after an uncertain move, and treats 401/403 as "no session". Logout also
revokes the old-host session while the move is pending. Sign-out-everywhere bumps the credential version
and revokes sessions in the database, so it covers both hosts. Cookies are not broadened (no `Domain`).

User impact: none while `VITE_LEGACY_API_URL` is set. After it is removed, a browser that still holds only
an old-host cookie must sign in once. Refresh sessions expire after 7 days without use
(`REFRESH_TOKEN_EXPIRES_DAYS`, default 7; 90-day absolute limit), so after a week of the move being live,
only browsers that have not opened CareTip since are affected, and those sessions had already expired.

**Important ordering:** remove `VITE_LEGACY_API_URL` *before* disabling the Render subdomain. If the old
host answers 404 while the variable is set, the legacy refresh fails as a transient error and those browsers
keep retrying instead of falling through to sign-in.

**Mobile.** The app stores the refresh token in SecureStore and sends it as a `Cookie` header itself; the
backend validates the token, not the host. Existing mobile sessions therefore keep working when the app
switches to `api.caretip.de`; no migration step exists or is needed.

## 4. Mobile release and adoption

Facts from the repository: version `1.0.0`, `runtimeVersion` `1.0.0`, Android `versionCode` 6, iOS
`buildNumber` 1; `eas.json` submits Android to the **internal** track and iOS still has the placeholder
`ascAppId`. This suggests no public store release yet; confirm in Google Play Console and App Store Connect.
No minimum-version or forced-upgrade mechanism exists.

Plan:
1. Register the new Apple Return URL (section 5) first: the new build's Android Apple sign-in uses
   `https://api.caretip.de/api/auth/apple/native-callback`.
2. Build and ship from the updated repository: `eas build --profile production` (Android and iOS), then submit.
   The profile's `env` block sets `EXPO_PUBLIC_APP_ENV=production` and `EXPO_PUBLIC_API_URL`.
   `eas build --profile preview` for internal testers uses the same API host.
3. Over-the-air (`eas update --channel production`) can reach existing installs on runtime `1.0.0` without a
   store release, **but `eas.json` build `env` is not applied to updates**: every `EXPO_PUBLIC_*` value
   (`EXPO_PUBLIC_APP_ENV=production`, `EXPO_PUBLIC_API_URL`, Google/Facebook/Apple IDs) must come from the
   shell or EAS environment variables at update time, or the bundle falls back to development settings.
   Prefer a store build unless those variables are configured in EAS.
4. Old builds keep working against the old host until it is disabled; after that every request from them
   fails (404). Retire only when the legacy-host monitor shows no `mobile_app` traffic (section 7).
5. If the app is already public: wait at least two store-release cycles and add a minimum-version check
   before retiring (separate work; none exists today). If it is internal only: confirm every tester has
   installed the new build.

## 5. External configuration checklist (manual; nothing below has been changed)

| Service | Verify now | Change to | Test | Expected | Rollback |
|---|---|---|---|---|---|
| **Stripe Live platform webhook** | Dashboard → Developers → Webhooks: endpoint URL and events (`docs/ops/payment-integrity-runbook.md`, section "destinations") | Edit the **existing** endpoint's URL to `https://api.caretip.de/api/webhooks/stripe` (signing secret is unchanged by a URL edit) | On the endpoint, **Resend** one recent successfully delivered event | 200; no second ledger effect (events are deduplicated by id) | Edit the URL back |
| **Stripe Live Connect webhook** | Same, "Connected accounts" endpoint | `https://api.caretip.de/api/webhooks/stripe-connect` | Resend a recent `account.updated` | 200 | Edit the URL back |
| Stripe (if creating new endpoints instead) | — | New endpoints get **new** secrets; the API verifies one secret per endpoint (`STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET`) | — | Avoid: the old and new endpoint cannot both verify | — |
| **Apple** (Certificates, Identifiers & Profiles → Services IDs → the web Services ID → Sign in with Apple → Configure) | Return URLs include `https://caretip.onrender.com/api/auth/apple/native-callback` and the web origins `https://caretip.de` (and `www` if used) | **Add** `https://api.caretip.de/api/auth/apple/native-callback` (and the domain `api.caretip.de`); keep the old URL | New Android build: Sign in with Apple | Returns to the app signed in | Remove the added URL |
| **Google Cloud** (APIs & Services → Credentials → web OAuth client) | Origins `https://caretip.de`, `https://www.caretip.de`; redirect `https://caretip.de/api/auth/google/redirect` (and `www`) | No change expected; any `onrender.com` entry is legacy | Web Google sign-in (mobile-web redirect mode) | Signed in | — |
| **Meta** (App → Facebook Login → Settings) | Valid OAuth Redirect URIs `https://caretip.de/api/auth/facebook/callback` (and `www`); App Domains `caretip.de` | No change expected; `onrender.com` entries are legacy | Web Facebook sign-in | Signed in | — |
| **Render web service** env | `PUBLIC_API_BASE_URL` | `https://api.caretip.de` | Deploy log: no `PUBLIC_API_BASE_URL is not set` warning | Warning absent | Remove the variable |
| **Render web service** env | `FACEBOOK_OAUTH_REDIRECT_URI` (should normally be unset) | Delete it if it names `caretip.onrender.com` or `api.caretip.de` | Web Facebook sign-in | Redirect to `https://caretip.de/api/auth/facebook/callback` | Re-add |
| **Render Cron Jobs** (every live job, incl. manually created ones such as `dispute-reconciliation-tick`) | Each job's `CARE_TIP_API_ORIGIN` | `https://api.caretip.de` | Next run log | `ok:true`, HTTP 200 | Old value |
| Render custom domain | Settings → Custom Domains: `api.caretip.de` verified, certificate issued | — | `curl -I https://api.caretip.de/health` | 200, valid cert | — |
| **Netlify** | `VITE_API_URL=https://api.caretip.de` (verified live), `VITE_LEGACY_API_URL` (verified live) | Unchanged until R1 | — | — | — |
| **IT-Recht Kanzlei** legal webhook | Which URL is registered in their portal | `https://api.caretip.de/api/legal/webhook` if it uses the Render host | Their "send test" / next push | 200 in logs | Old URL |
| External uptime monitors (if any) | Monitored URL | `https://api.caretip.de/health` | Monitor green | — | Old URL |

Do not change `caretip-scheduled-bank-payout-tick` (stays suspended) or any `DATA_LIFECYCLE_*` value while
checking the cron jobs.

## 6. Measuring old-host traffic

The API logs, at most once per minute per instance while there is any, a summary of requests that arrived
on a `*.onrender.com` host since its previous summary; the number of seconds is the measured window, which
is longer than 60 after quiet periods (`backend/src/lib/legacyHostMonitor.ts`):

    [legacy-host] caretip.onrender.com 60s: mobile_app=3 stripe_webhook=1 (total 4)

Categories: `mobile_app`, `web_session_move`, `stripe_webhook`, `internal_job`, `oauth_callback`,
`legal_webhook`, `media`, `health`, `other`. No address, user, token or header value is logged. Search the
Render logs for `[legacy-host]`. Socket.IO connections are not counted (their clients also make API calls).

## 7. Retirement criteria and sequence

Criteria (all must hold):
- C1 `PUBLIC_API_BASE_URL` set; the startup warning is absent.
- C2 Both Stripe Live endpoints point at `api.caretip.de` with 2xx deliveries for 7 days.
- C3 Every cron job uses `api.caretip.de` (one successful run each).
- C4 New Apple Return URL registered; new mobile build released and adopted (section 4).
- C5 `[legacy-host]` shows zero `mobile_app`, `stripe_webhook`, `internal_job`, `oauth_callback`,
  `legal_webhook`, `media` and `other` for **14 consecutive days** (`health` alone is acceptable).
- C6 `web_session_move` at zero for 7 days, and `VITE_LEGACY_API_URL` live for at least 7 days.

Sequence:
- R1 (after C6) Remove `VITE_LEGACY_API_URL` in Netlify and the CSP legacy entries (`scripts/spa-csp-policy.mjs`,
  `public/_headers`, `vercel.json`, `scripts/csp-verify.mjs`); deploy. Status 2026-11-27: variable removed in
  Netlify by the owner, CSP removed in the repository (not yet deployed). Both must reach production in the
  same build: confirm the deployed bundle no longer contains `VITE_LEGACY_API_URL`. The legacy session-move
  code stays; it is inert while the variable is unset.
- R2 Wait 7 days; confirm no sign-in regressions.
- R3 (after C1–C5) Disable the Render subdomain: Render → web service → Settings → Custom Domains →
  Render Subdomain → Disabled (or `renderSubdomainPolicy: disabled`). It then answers 404.
- R4 Watch Sentry, 5xx alerts and sign-in for 48 hours.
- R5 After 30 days: remove the legacy Apple Return URL and any `onrender.com` Google/Meta entries.

## 8. Rollback

- Old host: Render → Settings → Custom Domains → Render Subdomain → Enabled (immediate; old mobile builds,
  webhooks and jobs work again).
- Web legacy move: re-add `VITE_LEGACY_API_URL=https://caretip.onrender.com` in Netlify and revert the CSP
  change, then redeploy. Re-enable the subdomain first.
- Stripe: edit the endpoint URL back. Apple/Google/Meta: re-add the removed entries.
- Mobile: a release cannot be recalled; keep the old host enabled until C4/C5 hold again.

## 9. Cloudflare origin protection (implemented in code 2026-11-27; not active in production)

Cloudflare proxies `api.caretip.de`, but the origin is still reachable without it: through
`caretip.onrender.com`, and through Render's edge with `Host: api.caretip.de`. Render inbound IP rules
need the Scale/Enterprise plan, so the API checks a secret header that only Cloudflare adds
(`backend/src/lib/originProtection.ts`).

**Settings (Render web service):**

| Variable | Value |
|---|---|
| `ORIGIN_PROTECTION_MODE` | `off` (default; deploying the code changes nothing), `report` (count would-be rejections, block nothing), `enforce` (403) |
| `ORIGIN_PROTECTION_SECRET` | ≥ 32 random characters, unique (`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`) |
| `ORIGIN_PROTECTION_SECRET_PREVIOUS` | Only during rotation; both are accepted |

`enforce` with a missing, short or reused secret, or any unrecognised mode value, **stops startup**.
`report` with a bad secret warns and behaves as `off`. The startup log shows only a fingerprint:
`[origin-protection] mode=enforce header=x-caretip-origin-secret secrets=1 fingerprint=1a2b3c4d`.

**What it checks.** Every Express request (mounted before webhooks, CORS, body parsing, rate limits and
routes, so a rejected request costs almost nothing) and every new Socket.IO session (engine.io
`allowRequest`, polling and direct WebSocket). Constant-time comparison; repeated headers rejected; the header
is deleted after the check (no route, log or Sentry event sees it; Sentry also filters it by name).
Rejections: `403 {"message":"Forbidden"}`, `Cache-Control: no-store`.

**Exemption (only one):** `GET`/`HEAD` of exactly `/health` and `/api/health`, for Render's health checker,
which connects to the instance directly. Without `HEALTH_CHECK_SECRET` both return only a status; no writes;
`/api/health` shares one database probe per 5 s. **The Render health check path must be one of these two**
(check Settings → Health Check Path before enforcing).

**Cron jobs send the header themselves (2026-11-27).** Report mode showed `missing:internal_job@api_host`:
Render Cron Job requests to `api.caretip.de` reached the origin without Cloudflare's header (they did not
pass through the zone's Transform Rule). The runner (`backend/scripts/render-category-retention-http.mjs`,
and the `.sh` fallback) now sends `x-caretip-origin-secret` from the cron service's own
`ORIGIN_PROTECTION_SECRET` (same value as the web service) next to `x-cron-secret`, and **refuses to run
without it** (exit 1, nothing sent). Deployment order: (1) set `ORIGIN_PROTECTION_SECRET` on every cron job
(the old runner ignores it); (2) only then deploy the new runner. Reversing the order makes every job fail
until the variable is set. Rotation: update the cron jobs together with Cloudflare (the API accepts
`ORIGIN_PROTECTION_SECRET_PREVIOUS` meanwhile).

**No other exemption is needed:** Stripe (platform and Connect), cron jobs (`CARE_TIP_API_ORIGIN`), the mobile
app, the Apple form-post callback, the IT-Recht webhook and Netlify's `/api/*` proxy all address
`api.caretip.de` and therefore pass through Cloudflare, which adds the header. Each keeps its own
verification behind it (Stripe signatures per endpoint secret, `x-cron-secret`, provider tokens, sessions).
Anything still calling `caretip.onrender.com` directly is rejected by `enforce`: enforcement therefore
requires the retirement criteria C2–C5 (section 7) first.

**Client address.** For a verified request the API uses `CF-Connecting-IP` (Cloudflare always sets it and
overwrites client values) as the client address; never for unverified requests. Until `report` or `enforce`
is on, behind Cloudflare the API may see Cloudflare edge addresses as clients, so users can share
rate-limit and lockout buckets. Turning on `report` already fixes this for proxied traffic.

**Cloudflare configuration (dashboard, `caretip.de` zone):**
1. Rules → Transform Rules → **Modify Request Header** → Create rule "CareTip origin secret".
   When: custom expression `(http.host eq "api.caretip.de")`. Then: **Set static**, header
   `X-CareTip-Origin-Secret`, value = the secret. ("Set" overwrites any client-sent value; it also applies to
   WebSocket upgrade requests.)
2. SSL/TLS: Full (strict); Network: WebSockets on.
3. No Cache Rules for `api.caretip.de` (defaults do not cache API responses).
4. Do not put JavaScript or managed challenges in front of non-browser callers: `/api/webhooks/*`,
   `/api/webhook/*`, `/api/internal/jobs/*`, `/api/legal/webhook`, `/api/auth/apple/native-callback`, and the
   mobile app's API traffic. Bot Fight Mode cannot exempt paths; keep it off for this zone. Rate rules should
   block (429), not challenge.

**Activation (in order):**
1. Generate the secret; store it in the password manager only.
2. Cloudflare: create the Transform Rule (harmless while the API mode is `off`: the header is stripped).
3. Render: set `ORIGIN_PROTECTION_SECRET`, `ORIGIN_PROTECTION_MODE=report`; deploy. Confirm the startup
   fingerprint line.
4. Verify: `curl -s -H "x-health-secret: $HEALTH_CHECK_SECRET" https://api.caretip.de/health` →
   `proxy.originVerified: true` and `proxy.cfConnectingIpMatchesResolved: true`. The same request to
   `https://caretip.onrender.com/health` → `originVerified: false`.
5. Watch `[origin-protection] mode=report` log lines for 7 days. Expected: only `@render_host` entries
   (legacy direct traffic) and `exempt_health`. Any `missing:*@api_host` means a request reached the origin
   for `api.caretip.de` without Cloudflare's header (rule gap or bypass): fix before enforcing. Any
   `stripe_webhook`, `internal_job`, `mobile_app` or `oauth_callback` entries mean a legitimate caller still uses
   the Render host (section 5).
6. Render: `ORIGIN_PROTECTION_MODE=enforce`; deploy. Verify: `curl -s -o /dev/null -w "%{http_code}"
   https://caretip.onrender.com/api/me/settings` → 403; the web app, sign-in, live updates, a Stripe test of a
   recent delivery (Resend) and the next cron runs work through `api.caretip.de`.

**Rollback:** set `ORIGIN_PROTECTION_MODE=report` (or `off`) on Render and redeploy/restart (minutes). Never
delete or change the Cloudflare rule while the API is in `enforce`: every request would be rejected.

**Rotation:** Render: new value in `ORIGIN_PROTECTION_SECRET`, old one in `ORIGIN_PROTECTION_SECRET_PREVIOUS`;
deploy. Cloudflare: change the rule value. After a clean report window, remove `_PREVIOUS`; deploy. Rotate
immediately if the secret may have leaked.

**Limitations:** the secret is a shared bearer value (anyone with Cloudflare or Render access can read it);
Cloudflare Authenticated Origin Pulls are not usable on Render; rejected requests still reach Render's edge
and use connections (volumetric floods against the origin remain Render's to absorb); the health endpoints
stay reachable directly; Netlify-proxied requests carry Netlify's address unless
`NETLIFY_PROXY_SIGNATURE_SECRET` is configured (unchanged).
