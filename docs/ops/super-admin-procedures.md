# Super Admin procedures

Only Super Admins can approve or reject account registrations. No lower role exists, and none should be added without a design review.

## Check the current state

Read-only. Prints counts, never addresses:

```
cd backend
npm run admin:posture
```

Exit code 0 means at least two active admins, all with MFA.

## Administrators in the app (preferred)

**Super Admin → System → Administrators** (`/platform-admin/system/admins`). Every rule below is enforced by the API, not the page.

| Action | Who | Step-up |
|---|---|---|
| Invite a new admin | Admin A requests (email + reason); a **different** admin B approves | Each enters their own authenticator code |
| Reactivate a deactivated admin | A requests, a different admin B approves | Each enters their own code |
| Deactivate an admin | One admin (never themselves) | Own code + reason |
| Sign another admin out everywhere | One admin | Own code + reason |
| Reject a request / revoke an unused invitation | Any admin | Reason |

- **Invitations:** after approval, the invited address receives a single-use link valid for **72 hours**. Only its hash is stored; no admin sees the link or the new password. The invitee sets their own password, then must enrol an authenticator app at first sign-in before any session exists. An address that already has any CareTip account cannot be invited (admins are always separate accounts). A request whose requester has since lost platform access cannot be approved.
- **Deactivation** ends every session and support view of that admin immediately on every instance. It is refused when it would leave no usable platform admin (active, verified, MFA enrolled, no pending password change); concurrent deactivations are serialised so two admins cannot remove each other at once. Reactivation does not revive old sessions.
- **Requests** expire after 72 hours. One open request per address / per admin.

## Admin sessions

- Admin sessions end after **1 hour without activity** and **12 hours after sign-in at most** (`ADMIN_SESSION_IDLE_MINUTES`, `ADMIN_SESSION_ABSOLUTE_HOURS`; defaults 60 / 12). Customer and employee sessions are unchanged. Admin sessions started before this change get the admin limits at their next refresh.
- **System → Settings → Your sessions** lists your sessions (device, network prefix, times) and signs out one or all others. Revocation takes effect on the next request on every instance.
- Sessions end automatically on password change, password reset, MFA reset, deactivation and "sign out everywhere".

## Audit trail integrity

- **Append-only at the database:** a trigger refuses `UPDATE`, `DELETE` and `TRUNCATE` on `audit_logs` for every client. Two narrow exceptions keep GDPR working: detaching the author (`user_id` → NULL, nothing else changed — erasure and the FK `SET NULL`) and a metadata-only scrub inside a transaction that declares `caretip.audit_maintenance = scrub` (retention runner). **Limit:** a database owner/superuser can still disable or bypass the trigger; it protects against the application and admin actions, not against someone who controls the database.
- **Fail-closed for state-changing admin work:** before any `POST/PATCH/PUT/DELETE` on `/api/platform` (and before any write made in support view), a `platform.api.intent` / `platform.impersonation.write_intent` entry is written (actor, method, path, target ids, reason, IP prefix, User-Agent). If it cannot be written, the request is refused with **503 `AUDIT_UNAVAILABLE`** and nothing changes. Reads continue (their entry stays best-effort).
- **Same-transaction records** for admin lifecycle (`platform.admin.invitation_requested / _approved / _accepted`, `reactivation_requested`, `reactivated`, `deactivated`, `sessions_revoked`, `own_sessions_revoked`, `lifecycle_request_rejected`): the change and its entry commit together.
- Critical events also recorded: `platform.impersonation.started` (fail-closed), `…refused`, `…revoked`, `…write`; `mfa.reset_by_admin`, `mfa.admin_reset.requested / approved / rejected`; `platform.admin.created_by_script` / `password_reset_by_script`. Bodies, passwords, codes and tokens are never logged — only the free-text reason.

## Role claim

Only the canonical `SUPER_ADMIN` role claim reaches platform routes (the legacy `"admin"` alias was removed), and the database checks (platform flag, active, verified email, no pending password change) still follow. A support-view token never acts as a platform admin, and support view of a business owned by an admin is refused.

## Add a Super Admin from the command line (bootstrap / emergency)

Needs a named person, a reason, and sign-off from the business owner.

1. Use a **new, dedicated email** for that person. The script refuses any address that already has a non-admin account. Admin accounts must never double as manager or employee accounts.
2. Leave `ADMIN_INITIAL_PASSWORD` unset: the script then generates a random one-time password and prints it once. (If you supply one, pass it through the environment, never as an argument.)
3. Follow **[add-platform-admin.md](add-platform-admin.md)** step by step. In short:
   - `npm run admin:create:extra -- <email>` from `backend/`, preferably in a Render Shell;
   - `ADMIN_SEED_ENV_SOURCE=shell`, so no `.env` file is read;
   - `ADMIN_SEED_TARGET_HOST` (exact hostname) **and** `ADMIN_SEED_PROJECT_REF` (the Supabase project), both checked before connecting;
   - `ALLOW_ADMIN_SEED_IN_PRODUCTION=true`, `ADMIN_SEED_OPERATOR`, `ADMIN_SEED_REASON`, and `ADMIN_SEED_CONFIRM_EMAIL` repeating the address.

   Account and audit record are written in one transaction, and the password is printed only after the commit.

4. Hand the one-time password to that person over a separate channel. They sign in at `/platform-admin/login`, enrol their authenticator, and are then asked to **set their own password**. The platform stays locked (the API answers `PASSWORD_CHANGE_REQUIRED`) until they do; afterwards they sign in again with the new password and their code.
5. Run `npm run admin:posture` again.
6. Remove those variables from the shell.

The script writes `platform.admin.created_by_script` to the audit log with the operator and reason. `npm run admin:seed-team` works the same way for the addresses in `SEED_ADMIN_EMAILS`: every new admin gets its **own** one-time password (the old shared `SEED_ADMIN_PASSWORD` is ignored), existing admins keep their password unless `--reset-passwords` is passed, and a deactivated admin is never re-activated by a seed.

**Until step 4 is done, the one-time password alone can enrol MFA.** Hand it over securely and have the person sign in immediately.

## Demo and pentest seeds

- `npm run db:seed` (demo environment) **only runs against a local database** — it refuses hosted and production databases, whatever `NODE_ENV` says. Run it through the isolation wrapper: `CARETIP_ISOLATED_POSTGRES_URL=postgresql://…@127.0.0.1:…/db node scripts/safe-test.mjs db:seed`. The demo platform admin (`admin@caretip.de`) never uses the public demo password: it gets a one-time password printed once, must change it at first sign-in, and an existing one is never overwritten.
- `prisma/seedPentestAccounts.ts` follows the admin rule (local, or `ADMIN_SEED_TARGET_HOST`). Its platform admin gets its own one-time password; no seed ever promotes an account to admin or demotes an admin.

## Lost authenticator

**Normal replacement, old device still working:** `POST /api/auth/2fa/replace/start` needs a session, the password and a current code. Then confirm with a code from the new device.

**Device lost — the person is a platform admin (two-person rule):**

1. Confirm the person's identity outside CareTip first.
2. Admin A calls `POST /api/platform/users/:userId/mfa-reset` with a reason and A's own MFA code. Nothing changes yet: the answer is `202` with a `requestId` (`status: "pending_approval"`). Only one request per admin can be open; it expires after 24 hours.
3. A **different** admin B (not A, not the person locked out) checks the request (`GET /api/platform/admin-mfa-resets`) and approves it with B's own MFA code: `POST /api/platform/admin-mfa-resets/:id/approve` `{ "code": "123456" }`. Self-approval and a second approval are refused.
4. On approval the factor is cleared, the person is signed out everywhere and told by email. They sign in and enrol again straight away, because the password alone can enrol until they do.
5. Any admin can stop an open request: `POST /api/platform/admin-mfa-resets/:id/reject` `{ "reason": "…" }`.

The request row records initiator, approver or rejecter, target, reason and timestamps; the audit log has `mfa.admin_reset.requested`, `…approved` and `…rejected`.

**Device lost — the person is a manager or employee:** one platform admin is enough: the same `POST /api/platform/users/:userId/mfa-reset` resets at once (`200`, `status: "completed"`), with the same identity check first.

**Fewer than three platform admins:** a locked-out admin needs two *other* admins. With only two admins in total, or if the only admin lost their device, there's no in-app recovery. It needs a reviewed database operation by an authorised engineer: clear the three `two_factor_*` values on that account, end its sessions, and record the action in writing.

## Support view (impersonation)

A support view ends at once when the admin who opened it loses platform access (deactivated, demoted, or forced to change their password) or resets their own sessions (password change). This is checked against the database on every request, so it holds across all backend instances.

## Deploying these changes

The admin security migrations, the fail-fast startup and the rollback / recovery steps are in [admin-security-migrations.md](admin-security-migrations.md).

## Rules

- Each admin has their own account. Never share one.
- Review `platform.*`, `mfa.*` and `account.recovery.*` audit entries regularly.
- Remove admin access the same day someone leaves.
