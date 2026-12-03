# Platform Administrator Signup, Onboarding and Sign-in Flow

How a CareTip platform administrator comes into existence and gets platform access, as implemented (December 2026, admin security phases 1–2). Every step below was checked against the code and exercised in browser tests on an isolated stack.

**Vocabulary.** A *platform administrator* is a `User` with `role = SUPER_ADMIN` **and** `is_platform_admin = true`. There is no other admin tier. Business managers (`MANAGER`) and employees (`EMPLOYEE`) can never become administrators: no endpoint changes `role` or `is_platform_admin`, invitations refuse any address that already has an account, and seeds refuse to promote existing accounts.

**Two ways in, never public signup:**

| Path | Used for | Who sets the first password | Forced password change |
|---|---|---|---|
| Operator script (`admin:create`, `admin:seed-team`) | The **first** administrator, emergencies | The script (one-time password, shown once) | **Yes** |
| In-app invitation (two-person) | Every **later** administrator | The invitee, on the accept page | No (nobody else ever knew it) |

`/platform-admin/signup` only redirects to the sign-in page; `POST /api/auth/register` refuses `SUPER_ADMIN`, `isPlatformAdmin` and friends.

---

## A. First platform administrator (operator provisioning)

**Command**: `npm run admin:create -- <email>` from `backend/` (`admin:create:extra` for every later one). Exact procedure, variables and recovery: **[add-platform-admin.md](add-platform-admin.md)**.

`scripts/createAdmin.js`, step by step:

| Check | Behaviour |
|---|---|
| Environment source | `ADMIN_SEED_ENV_SOURCE=shell` reads no `.env` file; otherwise a `.env` file that would replace a shell value is refused, and non-local databases are refused. Keys that Prisma's import fills in from `.env` are refused too. |
| `ADMIN_SEED_CONFIRM_EMAIL` differs from the address | refuses (typo guard, not authentication) |
| password given as a command argument | always refused |
| non-local database **or** `NODE_ENV=production` without `ALLOW_ADMIN_SEED_IN_PRODUCTION=true`, `ADMIN_SEED_OPERATOR`, `ADMIN_SEED_REASON` | refuses |
| Database target (`src/lib/seedDatabaseTarget.ts`) | local: URL and connected server must both be loopback. Non-local, checked **before connecting**: exact hostname (`ADMIN_SEED_TARGET_HOST`) **and** exact Supabase project (`ADMIN_SEED_PROJECT_REF`, from the pooler user name `postgres.<ref>` or a `db.<ref>.supabase.co` host). |
| Another `SUPER_ADMIN` already exists | refuses unless `ALLOW_MULTIPLE_SUPER_ADMINS=true` (`admin:create:extra` sets it) |
| Email already used by a non-admin | refuses — never promotes an account |
| Email already an admin | refuses unless `ALLOW_ADMIN_PASSWORD_RESET=true` (then: new one-time password, `password_change_required`, all sessions revoked) |

**Initial password.** Generated (24 characters, crypto RNG, all character classes) and printed **once**, only after the database transaction committed. `ADMIN_INITIAL_PASSWORD` (≥ 12 chars) is accepted for local databases only. Only the bcrypt hash is stored.

**What is written, in one transaction.** `User` (`SUPER_ADMIN`, `is_platform_admin = true`, `is_active = true`, `email_verified = true`, **`password_change_required = true`**, MFA not enrolled), its `user_settings` row, and the audit row `platform.admin.created_by_script` with operator and reason. If any part fails, none of it exists.

**Delivery.** Give the one-time password to its owner over a separate channel (in person, password manager share) — never the same channel as the email address. Until the owner has signed in, the password alone can enrol MFA, so they should sign in straight away.

**Verify.** `npm run admin:posture` prints counts only (exit 0 needs at least two active admins with MFA — so it stays non-zero until a second admin exists). The `User` row shows `password_change_required = true`, `two_factor_enabled = false` until first sign-in.

**First onboarding** is section D below.

*`npm run admin:seed-team`* does the same for every address in `SEED_ADMIN_EMAILS` (unique one-time password each; existing admins keep their password unless `--reset-passwords`; a deactivated admin is never re-activated by a seed). `npm run db:seed` (demo data) only runs against a local database.

---

## B. Every later administrator: two-person invitation

Screen: **Super Admin → System → Administrators** (`/platform-admin/system/admins`).

Every platform request first passes the platform router chain (`backend/src/routes/platform.routes.ts`):
`authMiddleware` → `requireAdminRoleClaim` (canonical `SUPER_ADMIN` claim only) → `requirePlatformAdmin` (database: `SUPER_ADMIN`, platform flag, active, verified email; `password_change_required` → **403 `PASSWORD_CHANGE_REQUIRED`**) → `auditPlatformAccess` (completion entry) → `auditPlatformWriteIntent` (writes `platform.api.intent` **before** any POST/PATCH/PUT/DELETE; if it cannot be written → **503 `AUDIT_UNAVAILABLE`**, nothing changes).

| # | Step | Screen | API | Handler | Checks | Database | Failure |
|---|---|---|---|---|---|---|---|
| 1–3 | Admin A requests an invitation | "Invite an administrator": email → **Request invitation** → panel asks for **Reason** and **Your authenticator code** | `POST /api/platform/admins/invitations` `{email, reason, code}` (+ `mfaTotpRateLimit`) | `platformAdmins.controller.createInvitationRequest` → `adminLifecycle.service.requestAdminInvitation` | router chain; valid email; reason; **step-up**: A is a usable admin and the TOTP code is valid and unused (`proveActingAdminFactor` → `verifyAndConsumeTotp`); no account uses the email | `admin_lifecycle_requests` row `kind=invite`, `status=pending_approval`, `open_key=invite:<email>`, `expires_at=+72 h`; audit `platform.admin.invitation_requested` **in the same transaction** | 403 wrong/reused code · 400 invalid email / address already has an account · 409 an invitation for that email is already open · 429 rate limit · 503 audit unavailable |
| 4–5 | Admin B approves | "Open requests" row → **Approve** → **Your authenticator code** (A sees "Waiting for another administrator" instead) | `POST /api/platform/admin-lifecycle-requests/:id/approve` `{code}` | `approveLifecycleRequest` → `approveAdminLifecycleRequest` | request still `pending_approval` and unexpired; **B ≠ A** (`SELF_APPROVAL`); A still a usable admin; step-up for B | atomic claim → `status=invited`, `approved_by_id/at`, `invite_token_hash = sha256(token)`, `invite_expires_at=+72 h`; audit `platform.admin.invitation_approved` (same transaction). The plain token exists only in memory and in the email | 403 self-approval / wrong code / requester no longer admin · 409 already decided · 410 expired |
| 6 | Email generated and sent | toast "Request approved" | — | `sendAdminInvitationEmail` (Resend) | link built with `buildTrustedAppUrl` (only the configured `FRONTEND_URL` origin) | — | response `emailSent: false` → revoke (Reject) and request again; no link is ever shown to an admin |
| 7–8 | Invitee opens the link | `/platform-admin/accept-invitation#token=…` — the token is in the **URL fragment** (never sent to servers or in `Referer`); the page removes it from the address bar | `POST /api/auth/admin-invitations/inspect` `{token}` (`resetPasswordRateLimit`, `requireTrustedOrigin`) | `platformAdmins.controller.inspectInvitation` → `inspectAdminInvitation` | hash lookup; `status=invited`; not expired | none | 410 → "This invitation link is invalid, already used or expired" |
| 9 | Invitee sets their own password | "Set the password for <email>" + repeat | `POST /api/auth/admin-invitations/accept` `{token, password}` | `acceptInvitation` → `acceptAdminInvitation` | password policy; **atomic single-use claim** (status, expiry and hash in one `UPDATE`) | request → `completed`, hash cleared, `accepted_at`, `accepted_user_id`; new `User` (`SUPER_ADMIN`, flag, `email_verified=true` — the link proved the inbox, `password_change_required=false`, MFA not enrolled, bcrypt cost 12); `user_settings`; audit `platform.admin.invitation_accepted` (same transaction). **No session is issued.** | 400 weak password · 410 used / expired / revoked · 400 address taken meanwhile |
| 10–12 | First sign-in | admin sign-in page → QR enrolment → dashboard | sections C and D | | MFA enrolment is mandatory before any session exists | | |

**Expiry / revocation / reuse.** Requests expire 72 h after creation (`expired`); an approved link expires 72 h after approval. Any admin can **Reject** an open request or **Revoke invitation** for an approved one (link stops working at once: hash cleared). A used link returns 410. One open request per address (`open_key` unique).

---

## C. Administrator sign-in — the implemented order

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser (admin login page)
    participant API as CareTip API
    participant DB as PostgreSQL
    B->>API: POST /api/auth/login {email, password}
    API->>DB: lockout check, load user
    API->>API: active? not erased? SUPER_ADMIN has platform flag? password hash ok? email verified?
    API-->>B: {mfaRequired, mfaSetupRequired, pendingMfaToken (10 min)} — no cookie, no session
    alt first sign-in (no MFA yet)
        B->>API: POST /api/auth/login/mfa/setup {pendingMfaToken}
        API->>DB: store sealed temporary secret
        API-->>B: {otpauthUrl, qrDataUrl} → QR code shown
        B->>API: POST /api/auth/login/mfa/enable {pendingMfaToken, code}
        API->>DB: verify code against temp secret, enable MFA
    else MFA already enrolled
        B->>API: POST /api/auth/login/mfa/verify {pendingMfaToken, code}
        API->>DB: verify + consume TOTP step (failure counter)
    end
    API->>DB: create refresh_tokens row (session_kind=admin, 1 h idle, UA, IP prefix)
    API-->>B: access JWT (15 min, tv + sid) + Set-Cookie caretip_refresh (HttpOnly) + user {passwordChangeRequired?}
    B->>B: access token kept in memory only; PlatformAdminRoute
    alt passwordChangeRequired
        B->>B: "Set your own password" screen (platform API answers 403 PASSWORD_CHANGE_REQUIRED)
        B->>API: POST /api/auth/change-password
        API->>DB: new hash, flag cleared, ALL sessions revoked (token version bump)
        B->>B: signed out → sign in again (password + MFA verify)
    else
        B->>API: GET /api/platform/... (Bearer)
        API->>DB: authMiddleware + requireAdminRoleClaim + requirePlatformAdmin on every request
        API-->>B: dashboard data
    end
```

1. **Email + password** — `POST /api/auth/login` (`loginRateLimit`, `requireTrustedOrigin`: allow-listed `Origin`, or `X-CareTip-Client: 1` for native clients). `auth.controller.login` → `validateCredentialsWithLockout` → `auth.service.validateLoginCredentials`.
2. **Account checks, all before the password result is revealed** (same generic "invalid credentials" message and equalised timing for every failure): account exists, `is_active` and `account_status = active`; a `SUPER_ADMIN` **without** `is_platform_admin` is treated like a wrong password; no password hash (social-only) → same; bcrypt comparison; then email verification (`403 EMAIL_NOT_VERIFIED` — admins are always verified by provisioning). **Lockout:** 5 consecutive failures lock the email for 5 minutes, the next round for 10 minutes (`loginLockout.service`); a password reset lifts it.
3. **MFA is always required for platform admins** (`mfaLogin.service.needsMfaLoginChallenge`). The response carries a `pendingMfaToken` — a purpose-bound JWT valid 10 minutes that the API never accepts as an access token. **No cookie and no session exist yet.** The password-change requirement is **not** checked here; it applies after MFA (section D).
4. **MFA step.** First sign-in: `POST /login/mfa/setup` creates the secret, `POST /login/mfa/enable` confirms it with a code. Later sign-ins: `POST /login/mfa/verify`. Codes are single-use per 30-second step; 5 wrong codes in 15 minutes lock MFA verification for 15 minutes (`mfaAttemptLimit.service`). An expired or used challenge returns the page to the password step.
5. **Session issued** (`issueRefreshSessionForUser`): a `refresh_tokens` row (`session_kind=admin`, expires in **1 hour**, login start time inside the token, User-Agent and IP prefix for the session list), then `authResultForUserId` re-checks active status and that admins have MFA, and signs a **15-minute access JWT** carrying `tv` (the user's `auth_token_version`) and `sid` (the refresh row). The refresh token is set as cookie **`caretip_refresh`**: `HttpOnly`, `Secure` in production, `Path=/`, SameSite per host. The JSON user carries `passwordChangeRequired` when set.
6. **Frontend state.** The access JWT lives **in memory only** (`accessTokenStore` — never in localStorage or sessionStorage); the session survives reloads through the cookie and `POST /api/auth/refresh`. `PlatformAdminRoute` waits for session restore, sends a signed-out visitor to `/platform-admin/login`, a non-admin to `/unauthorized`, and an admin with a pending password change to the "Set your own password" screen instead of the workspace. These are conveniences only.
7. **Every protected request is authorised by the backend** regardless of the UI: `authMiddleware` (signature, token type, user active, `tv` unchanged, `sid` session not revoked or expired; for support-view tokens also the originating admin's access) → `requireAdminRoleClaim` → `requirePlatformAdmin` (database flags, verified email, no pending password change). Write requests additionally need the fail-closed intent audit entry.
8. **Refresh** — `POST /api/auth/refresh` with the cookie (and `X-CareTip-Client: 1`). The token rotates on every use; presenting an old token after the 60-second grace window is treated as theft: every session of the user is revoked and the token version bumped. Admin sessions extend by at most 1 hour per refresh and never beyond **12 hours** after sign-in; sessions started before December 2026 are classified on their next refresh.

**First vs later sign-ins:** first → `mfaSetupRequired: true` (QR enrolment) and, for script-provisioned admins only, the password-change screen afterwards. Later → TOTP verification only.

---

## D. First sign-in with a one-time password (script-provisioned admins)

1. **Generated** by the script (section A) and shown once to the operator, who hands it over.
2. **Password verified** → MFA challenge with `mfaSetupRequired: true` (no session yet).
3. **MFA enrolment comes first.** `setup` returns an `otpauth://` URL and a QR image; the page shows the QR. The secret is stored server-side **sealed** (encrypted) as a temporary secret and becomes active only after `enable` succeeds with a valid code. The secret is never logged or returned again.
4. **Session**: after `enable`, the API issues a normal admin session — but every platform route answers **403 `PASSWORD_CHANGE_REQUIRED`**, KYC documents and the admin socket are refused too, and the UI shows only "Set your own password".
5. **Password replacement**: `POST /api/auth/change-password` `{currentPassword: one-time, newPassword}`; refused if the new password equals the one-time password or breaks the policy. On success `password_change_required` is cleared and **all sessions are revoked** (token version bump), including the current one.
6. **Sign in again** with the new password + a TOTP code → full access.

**Browser closed halfway:**
- before MFA was enabled → the pending token simply expires (10 min); next sign-in starts enrolment again with a new secret;
- after MFA was enabled but before the new password → next sign-in asks for the one-time password + a TOTP code, then shows the password-change screen again;
- in every case nothing grants platform access until both steps are complete. A forgotten one-time password is recovered with "Forgot password" (the reset also clears the flag) or a new one-time password from the operator (`ALLOW_ADMIN_PASSWORD_RESET=true`).

---

## E. Later sign-ins

Password → TOTP verification → 15-minute access token + rotating refresh cookie (1 h idle, 12 h maximum) → dashboard. Failed passwords and failed codes are limited as in section C. Effects of account changes on the next request (checked from the database on every request, on every backend instance):

| Change | Effect |
|---|---|
| Deactivated (another admin, step-up) | all sessions and support views end at once; sign-in fails |
| Platform flag or role removed (database) | platform routes 403; support views end |
| Password changed or reset | all sessions end (token version bump); sign in with the new password |
| MFA reset (two-person for admins) | all sessions end; next sign-in enrols a new authenticator |
| Reactivated (two-person) | can sign in again; old sessions stay dead |

---

## F. Sign-out and session termination

| Action | Where | Effect |
|---|---|---|
| Sign out | sidebar **Sign out** → `POST /api/auth/logout` | this session's refresh chain revoked, cookie cleared, in-memory token dropped |
| Sign out one other session | **System → Settings → Your sessions → Sign out** → `POST /api/platform/sessions/me/:id/revoke` | that session dies on its next request |
| Sign out all other sessions | **Sign out N other sessions** → `POST /api/platform/sessions/me/revoke-others` | every other session revoked; current kept |
| Another admin signs you out everywhere | **Administrators → Sign out everywhere** (step-up + reason) → `POST /api/platform/admins/:id/sessions/revoke` | all sessions revoked and token version bumped |
| Expiry | automatic | 1 h without refresh, 12 h after sign-in at most; access tokens 15 min |
| Password change / MFA reset / deactivation | see section E | all sessions end |

Every revocation is a database change checked on each request, so it holds across all backend instances; open sockets are re-checked every 5 minutes.

---

## G. Troubleshooting

| Problem | How to identify | Safe recovery |
|---|---|---|
| Invitation link not received | Administrators page: request shows "invitation sent, not yet accepted"; approval toast/response said `emailSent: false`; Resend logs | Ask the invitee to check spam; otherwise **Revoke invitation** and request a new one (two admins again). Never send links by hand — none is ever shown. |
| Invitation link expired | Accept page: "invalid, already used or expired"; request status `expired` | Request a new invitation. |
| Invitation already used | Same message; the address now appears in the admin list | The invitee signs in normally; if it was not them, deactivate that admin and investigate the audit rows `platform.admin.invitation_*`. |
| Approval fails | Message on the panel: "different administrator must approve" (requester tried), "already decided", "expired", "requesting administrator no longer has platform access", or code rejected | Another admin approves; open a new request when expired or the requester left. |
| Initial password rejected | Login error "invalid email or password"; lockout after 5 tries | Check for copy errors (24 characters, no spaces); wait for the lockout; operator issues a new one-time password (`ALLOW_ADMIN_PASSWORD_RESET=true npm run admin:create -- <email>`) or the admin uses "Forgot password". |
| Password-change screen not appearing | The admin set their own password at invitation (expected — no forced change), or the flag is already cleared | Nothing to do. If platform pages return 403 `PASSWORD_CHANGE_REQUIRED` but no screen shows, sign out and in again (the flag comes with the sign-in response). |
| MFA QR code not loading | Login page shows the setup step without an image; `POST /login/mfa/setup` failing (503) or the 10-minute challenge expired | Start the sign-in again; if setup keeps failing, check the API logs (`auth.loginMfaSetup`) and the MFA encryption key configuration. |
| MFA code rejected | "invalid code"; after 5 failures "try again later" | Check the phone's time sync; wait for the next code (each code works once); after the 15-minute lock try again; lost device → two-person MFA reset (Administrators → Authenticator (MFA) resets). |
| Signed in but no dashboard | Lands on `/unauthorized` (not a platform admin in the database), on the password-change screen, or platform API 403 | Check the `User` row: `role = SUPER_ADMIN`, `is_platform_admin`, `is_active`, `email_verified`, `password_change_required`. Never grant access by editing these by hand outside the documented procedures. |
| Unexpectedly signed out | 1 h idle or 12 h maximum reached; another session changed the password; another admin used "Sign out everywhere"; MFA reset; deactivation; refresh-token reuse detected | Sign in again. Look for `platform.admin.sessions_revoked`, `platform.admin.deactivated`, `mfa.*` audit rows; reuse detection means a refresh token was copied — change the password. |
| Refresh-token failure | `POST /api/auth/refresh` 401; cookie blocked (third-party cookie settings, wrong host); session expired | Sign in again on the canonical host; check cookies are allowed for the site. |
| Deactivated during a session | Next request 401, socket disconnected | Expected. Reactivation needs two other admins; old sessions stay dead. |

---

## Endpoint and code index

| Area | Routes | Code |
|---|---|---|
| Sign-in | `POST /api/auth/login`, `/login/mfa/setup`, `/login/mfa/enable`, `/login/mfa/verify`, `/refresh`, `/logout`, `/change-password`, `/forgot-password`, `/reset-password` | `controllers/auth.controller.ts`, `services/auth.service.ts`, `services/mfaLogin.service.ts`, `services/refreshToken.service.ts`, `services/loginLockout.service.ts`, `services/passwordReset.service.ts` |
| Invitation (public, token-gated) | `POST /api/auth/admin-invitations/inspect`, `/accept` | `controllers/platformAdmins.controller.ts`, `services/adminLifecycle.service.ts` |
| Admin lifecycle | `GET /api/platform/admins`, `POST /admins/invitations`, `/admins/:id/reactivation-requests`, `/admins/:id/deactivate`, `/admins/:id/sessions/revoke`, `/admin-lifecycle-requests/:id/approve`, `/admin-lifecycle-requests/:id/reject` | same |
| Own sessions | `GET /api/platform/sessions/me`, `POST /sessions/me/:id/revoke`, `/sessions/me/revoke-others` | same |
| Admin MFA reset | `POST /api/platform/users/:id/mfa-reset`, `GET /admin-mfa-resets`, `POST /admin-mfa-resets/:id/approve`, `/reject` | `services/platform.service.ts`, `services/adminMfaReset.service.ts` |
| Authorisation | every `/api/platform/*` and `/api/admin/*` request | `middleware/auth.middleware.ts` (`authMiddleware`, `requireAdminRoleClaim`, `requirePlatformAdmin`), `middleware/audit.middleware.ts` |
| Provisioning | `npm run admin:create`, `admin:create:extra`, `admin:seed-team` | `scripts/createAdmin.js`, `scripts/seedPlatformAdminTeam.ts`, `prisma/seedPlatformAdminTeam.ts`, `src/lib/seedDatabaseTarget.ts` |
| Frontend | `/platform-admin/login`, `/platform-admin/accept-invitation`, `/platform-admin/system/admins`, `/platform-admin/system/settings` | `pages/platform/PlatformAdminLoginPage.tsx`, `PlatformAdminAcceptInvitationPage.tsx`, `PlatformAdminTeamPage.tsx`, `components/PlatformAdminRoute.tsx`, `components/platform/PlatformAdminPasswordChangeGate.tsx`, `PlatformMySessionsPanel.tsx`, `PlatformAdminMfaResetPanel.tsx`, `lib/accessTokenStore.ts` |

Related runbooks: [super-admin-procedures.md](super-admin-procedures.md), [admin-security-migrations.md](admin-security-migrations.md).
