# Add a platform administrator from the command line

Runbook for `npm run admin:create:extra` (every administrator after the first) and `npm run admin:create` (the very first one). For later administrators the in-app two-person invitation (Super Admin → System → Administrators) is the preferred path: nobody else ever sees a password and nobody touches the database directly. Use this script when that is not possible (for example, fewer than two onboarded administrators).

Code: `backend/scripts/createAdmin.js`, `backend/scripts/runCreateAdminExtra.mjs`, `backend/src/lib/adminSeedEnvironment.ts`, `backend/src/lib/seedDatabaseTarget.ts`, `backend/src/services/adminProvisioning.service.ts`. Tests: `npm run test:admin-provisioning-safety`.

## What protects the run

| Safeguard | How it works |
|---|---|
| **Explicit environment** | `ADMIN_SEED_ENV_SOURCE=shell` uses only the shell environment; the script reads no `.env` file. Without it the script merges `.env` files like the app, but refuses if a file would replace a target-deciding key the shell set ("Ambiguous configuration"), and refuses every non-local database. |
| **Prisma's own `.env` loading** | Importing Prisma's client loads `backend/.env` into the process for keys that are not set yet. In shell mode the script refuses if any target-deciding key appears or changes that way. It then connects only to the URL it verified, never to one taken from the environment later. |
| **Exact database** | For any non-local database, checked **before a connection is opened**: the hostname must equal `ADMIN_SEED_TARGET_HOST`, and the Supabase project in `DATABASE_URL` must equal `ADMIN_SEED_PROJECT_REF`. The hostname alone is not enough, because every Supabase project in a region shares the pooler hostname (`aws-N-<region>.pooler.supabase.com`); the pooler picks the project from the user name `postgres.<project-ref>`. A direct `db.<project-ref>.supabase.co` URL carries the reference in the hostname instead. A missing, malformed or different reference, or a URL whose project cannot be determined, is refused. The check is repeated on the normalized URL the client actually uses. Messages never print the URL, user name or reference. |
| **Production requirements** | For every non-local database, whatever `NODE_ENV` says (and for `NODE_ENV=production` on any database): `ALLOW_ADMIN_SEED_IN_PRODUCTION=true`, `ADMIN_SEED_OPERATOR`, `ADMIN_SEED_REASON`. |
| **Mistyped target** | `ADMIN_SEED_CONFIRM_EMAIL` must repeat the address. This guards against typos; it is **not** authentication. |
| **Passwords** | Never accepted on the command line. On a non-local database always generated (24 characters, cryptographic random, all character classes); `ADMIN_INITIAL_PASSWORD` is refused there. Stored only as a bcrypt hash (cost 12). Printed once on standard output, never logged, never written to the audit record. |
| **Atomic write** | Account, settings row and the `platform.admin.created_by_script` audit record (operator, reason) are written in **one transaction**. The password is printed only after the commit. If anything fails, nothing was written, and the same command can be run again. |
| **Existing rules** | Never promotes an existing non-admin account; never touches an existing admin unless `ALLOW_ADMIN_PASSWORD_RESET=true`; a second `SUPER_ADMIN` only through `:extra`. |

**Who is allowed to run it.** The script needs the production database credentials. Anyone who holds them can already write to the database directly, so no value the script checks can prove who the operator is. The former `ADMIN_SEED_SECRET` requirement was only a length check, so this script no longer uses it (`admin:seed-team` still does). The real access control is who holds the production `DATABASE_URL` and who can open a Render Shell. Every run is recorded in `audit_logs` with operator and reason, and new administrators appear immediately on the Administrators page for the other admins to see.

## Environment variables

| Variable | Value |
|---|---|
| `ADMIN_SEED_ENV_SOURCE` | `shell` (required for production) |
| `DATABASE_URL` | Already set on Render; locally, enter it without echo (step 3b) |
| `ADMIN_SEED_TARGET_HOST` | Exact hostname of `DATABASE_URL` |
| `ADMIN_SEED_PROJECT_REF` | The 20-character Supabase project reference of the **production** project |
| `ALLOW_ADMIN_SEED_IN_PRODUCTION` | `true` |
| `ADMIN_SEED_OPERATOR` | Your name |
| `ADMIN_SEED_REASON` | Why, e.g. `Add platform administrator Fanny` |
| `ADMIN_SEED_CONFIRM_EMAIL` | The same address as the argument |
| `ADMIN_INITIAL_PASSWORD` | **unset** |
| `ALLOW_ADMIN_PASSWORD_RESET` | **unset** (recovery only) |

## Where to run it

1. **Render Shell on the API web service (preferred).** The production `DATABASE_URL` never leaves Render and no `.env` file exists there. It needs the deployed code to include this version of the script, and `tsx` installed (it is a development dependency; the web service's build command is set in the Render dashboard, not in this repository).
2. **Local terminal, from `backend/` of an up-to-date checkout**, if Render Shell is not available. Shell mode makes this safe even though `backend/.env` points at another database: the file is not read, and Prisma's loading is checked. Enter the production `DATABASE_URL` without echo so it stays out of shell history and the screen.

## Procedure

**Before you start (stop if any check fails):**
1. The commit containing this runbook is deployed, and the Render deploy log shows `prisma migrate deploy succeeded`.
2. You know the production project reference: Supabase dashboard → the production project → **Project Settings → General → Project ID** (the same value appears in the dashboard URL `…/project/<ref>`). Compare it privately with the reference in the production `DATABASE_URL` (step 3).
3. You have both addresses, and neither has a CareTip account.

**3a. Render Shell** (API web service → Shell):
```bash
cd <the folder that contains package.json and scripts/createAdmin.js>   # check with: ls package.json scripts/createAdmin.js
grep -c ADMIN_SEED_PROJECT_REF scripts/createAdmin.js   # must be > 0 (new script deployed); 0 → STOP
npx --no-install tsx --version                          # must print a version; error → STOP, use 3b
node -e 'const u=new URL(process.env.DATABASE_URL);console.log(u.hostname, decodeURIComponent(u.username).split(".")[1] || "(see hostname)")'
#   prints "<hostname> <project-ref>" with no password. For a direct db.<ref>.supabase.co URL the reference is in
#   the hostname. The reference must equal the Project ID from step 2.
npx tsx scripts/admin-posture.ts                        # read-only counts; note them
```

**3b. Local terminal** (Git Bash), only if 3a is not possible:
```bash
cd <CareTip checkout>/backend
git log -1 --oneline                                    # the deployed commit or newer
read -rs DATABASE_URL && export DATABASE_URL            # paste the production URL; nothing is shown or stored
node -e 'const u=new URL(process.env.DATABASE_URL);console.log(u.hostname, decodeURIComponent(u.username).split(".")[1])'
```

**4. Fanny** (same in both places):
```bash
export ADMIN_SEED_ENV_SOURCE=shell ALLOW_ADMIN_SEED_IN_PRODUCTION=true
export ADMIN_SEED_TARGET_HOST='<hostname printed above>'
export ADMIN_SEED_PROJECT_REF='<Project ID from the Supabase dashboard>'
export ADMIN_SEED_OPERATOR='<your name>'
ADMIN_SEED_REASON='Add platform administrator Fanny' ADMIN_SEED_CONFIRM_EMAIL='<fanny email>' \
  npm run admin:create:extra -- '<fanny email>'
```
Expected output:
```
Target: non-local database; hostname matches ADMIN_SEED_TARGET_HOST and project matches ADMIN_SEED_PROJECT_REF.
Platform administrator created (account, settings and audit record in one transaction).
At first sign-in: enrol MFA, then set a new password.
One-time initial password (shown once): ************************
```
Put the password straight into a password-manager share for Fanny, then clear the screen (`clear`). Do not paste it anywhere else.

**5. Albertina**, only after step 4 succeeded and the password is secured:
```bash
ADMIN_SEED_REASON='Add platform administrator Albertina' ADMIN_SEED_CONFIRM_EMAIL='<albertina email>' \
  npm run admin:create:extra -- '<albertina email>'
```

**6. Clean up:** `unset DATABASE_URL ADMIN_SEED_ENV_SOURCE ALLOW_ADMIN_SEED_IN_PRODUCTION ADMIN_SEED_TARGET_HOST ADMIN_SEED_PROJECT_REF ADMIN_SEED_OPERATOR` (locally: close the terminal). On Render, simply exit the shell.

## Handing over and first sign-in

- Deliver each password over a **different channel** from the email address (password-manager share or in person). Ask each person to sign in **immediately**: until they enrol MFA, whoever holds the password can enrol their own authenticator.
- First sign-in at `/platform-admin/login`: one-time password → scan the QR code and confirm a code → "Set your own password" screen → all sessions end → sign in again with the new password and a code. Until the password is changed, every platform page answers `PASSWORD_CHANGE_REQUIRED`.

## Verify

- `npx tsx scripts/admin-posture.ts`: the admin count rose by one per account. It exits 0 once at least two active admins have MFA.
- `npx tsx scripts/verify-platform-admin.ts <email>`: pass the email only, never a password.
- Super Admin → System → **Administrators**: each new admin first shows "MFA pending" and "Password change pending"; both badges disappear once onboarding is complete.

## Stop conditions

Stop and do not retry with changed values if any of these happens:
- the project reference from the URL differs from the dashboard's Project ID;
- `different Supabase project`, `cannot be determined`, `Ambiguous configuration` or `loading modules changed` appears;
- the `Target:` line is missing or says `local database` while you meant production;
- the script refuses with `belongs to a non-admin account` (use another address; never repurpose an account).

## Recovery

| Situation | What it means | Recovery |
|---|---|---|
| Any refusal ending with `Nothing was written.` | Checked before writing | Fix the named variable and run again |
| `Failed (...)` after the `Target:` line | The transaction did not complete; normally nothing was written | Run the same command again |
| The rerun says `this admin already exists`, but no password was ever shown | The connection dropped after the commit | Run again with `ALLOW_ADMIN_PASSWORD_RESET=true`: a new one-time password is issued, sessions end, and the password change is still forced (audit `platform.admin.password_reset_by_script`) |
| Password lost before hand-over | | Same as above |
| Typo in the address | A wrong administrator account exists | No script deletes accounts. Deactivate it on the Administrators page (step-up code and reason); last-admin protection applies |
| `Role enum is missing SUPER_ADMIN` | Migrations are not applied | Do not continue; check the deploy |
