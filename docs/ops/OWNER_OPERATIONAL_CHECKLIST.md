# Owner operational checklist

Everything that has to be done **outside the code**: in Stripe, Render, Netlify, Cloudflare, Supabase, Resend, Firebase and IT-Recht Kanzlei. This list also covers the approvals only the owner can give.

**Compiled:** 2026-11-29, from the repository and the earlier audit reports.
**Rule used throughout:** nothing is marked *Verified* just because the code expects it. Most rows are *Outstanding* or *Unknown*, because external dashboards cannot be checked from the repository.

**Status values:**

| Status | Meaning |
|---|---|
| Verified | Evidence exists in the repository or a dated report |
| Owner-reported | The owner or a previous session said so; not independently checked |
| Outstanding | Known to be still to do |
| Unknown | Nobody has checked |

**Responsible:**

| Role | Who |
|---|---|
| Owner | The business owner |
| Tech admin | Whoever administers Render, Netlify, Cloudflare and Supabase |
| Operations | Staff authorised in the Stripe Dashboard and the CareTip platform admin |

The repository does not establish named people for these roles; the owner assigns them.

> **Per-refund options, not settings.** "Reverse transfer" and "Refund application fee" are tick-boxes on **each individual refund** in the Stripe Dashboard. There is no account-wide switch. Staff must tick both every time they refund a destination-charge tip (`docs/ops/STRIPE_OPERATIONS_RUNBOOK.md` A4).

---

## 1. Decisions and approvals (owner)

| # | Action | Why | Where | Responsible | Timing | Evidence | Status |
|---|---|---|---|---|---|---|---|
| 1.1 | Review and commit the uncommitted 2026-11-28 and 2026-11-29 financial work | It is not in git; nothing of it is deployed | Local working tree on `main` | Owner + developer | Before testing | A commit on `main` | Outstanding |
| 1.2 | Review the remediation of the three medium findings from the 2026-11-29 review (implemented and tested 2026-11-29, uncommitted): approvals bound to the reviewed amount; idempotency key rotation after definite Stripe refusals; per-tip distribution hold for unverified refund splits. Report: `docs/finance/FINANCIAL_REVIEW_REMEDIATION_REPORT.md` (local) | They affect reversals and distribution balances | Review report | Owner | Before real refunds | Fix merged, or written acceptance | Outstanding |
| 1.3 | Approve deployment, knowing that `npm start` applies all pending Prisma migrations to production. Five are pending: `20261128120000`, `20261128130000`, `20261128140000` (foreign keys changed to RESTRICT), `20261128150000`, `20261129120000` | A failed migration is logged and the API still starts | Render deploy | Owner | Before deploy | Deploy log lists each migration as applied | Outstanding |
| 1.4 | Back up the Supabase database before that deploy | Rollback path | Supabase → Database → Backups | Tech admin | Before deploy | Backup timestamp | Outstanding |
| 1.5 | Legal basis for recovering money from employees or businesses: chargeback recovery and refund reversals of released tips | German law on tips and deductions | Legal adviser | Owner | Before the first recovery or reversal approval | Written advice | Outstanding |
| 1.6 | Version-aware legal acceptance: today any past acceptance counts | Terms updates may need fresh consent | Legal adviser | Owner | Before changing terms | Decision note | Outstanding (open decision since 2026-11-25) |
| 1.7 | Historical partial refunds: run the read-only assessment, then decide on any backfill | Pre-policy rows use the old rule | `npm run assess:partial-refunds` against production; it prints the Stripe key mode only after running, so check `DATABASE_URL` and the key first | Owner | After deploy | Saved report | Outstanding |
| 1.8 | Retention periods before turning on any `DATA_LIFECYCLE_*_EXECUTE` flag | Erasure is irreversible | Legal adviser | Owner | Before enabling | Written periods | Outstanding |
| 1.9 | Subscription history on business hard delete: block the delete, or add an invoice index | Financial record preservation | — | Owner | Any time | Decision | Outstanding |
| 1.10 | Production Redis/Valkey and running more than one API instance | Rate limits and live events are per instance without it | Render Key Value | Owner | Before scaling | `docs/ops/multi-instance-runbook.md` checklist | Outstanding (owner-reported: approval pending) |

## 2. Before internal testing (Sandbox)

| # | Action | Why | Where | Responsible | Timing | Evidence | Status |
|---|---|---|---|---|---|---|---|
| 2.1 | Re-enable or confirm the **test-mode** webhook endpoints | Owner-reported disabled on 2026-11-26; without them CareTip never sees test payments | Stripe (Test) → Developers → Webhooks | Owner | Now | Both endpoints enabled; recent 200 deliveries | Outstanding |
| 2.2 | Check the test endpoints' URLs, types and event lists | Missing events mean missing ledger updates | Same place | Tech admin | Now | Matches runbook A10 | Unknown |
| 2.3 | Test-mode signing secrets in the **test** API environment (`STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET`) | Signature check (400 otherwise) | Test API host env | Tech admin | Now | Deliveries 200, not 400 | Unknown |
| 2.4 | Rehearse the refund SOP: partial refund with both boxes ticked, and one with "Refund application fee" unticked | Staff training | Stripe Test mode | Operations | Before external testers | CareTip shows the expected discrepancies | Outstanding |
| 2.5 | Rehearse a dispute with Stripe's test dispute card | Evidence workflow and deadlines | Stripe Test mode + Platform admin → Disputes | Operations | Before external testers | Dispute visible in CareTip | Outstanding |
| 2.6 | Rehearse a platform-hold release, a refund after release, then **Approve reversal** and **Reject reversal** | New approval workflow | Test environment | Operations | Before external testers | Action history shows both | Outstanding |

## 3. Before external testers

| # | Action | Why | Where | Responsible | Timing | Evidence | Status |
|---|---|---|---|---|---|---|---|
| 3.1 | Create or confirm the **Dashboard-managed** Render Cron Jobs, with the exact settings in `docs/ops/scheduled-jobs.md`: `payment-refund-operations-tick`, `payment-reconciliation`, `dispute-reconciliation-tick`, `connect-payout-reconciliation-tick`, and optionally `business-distribution-integrity-scan`, `scheduled-payout-incident-sync`, `notification-delivery-tick` | Reconciliation, retries and dispute deadlines do not run otherwise | Render → New → Cron Job | Tech admin | Before testers | Platform admin → Payment discrepancies → **Scheduled job health** shows each job "OK" | Unknown |
| 3.2 | Confirm the Blueprint jobs in `render.yaml` exist as services. **Do not** apply the Blueprint if equivalent services already exist (duplicates) | Same | Render dashboard | Tech admin | Before testers | Service list | Unknown |
| 3.3 | Each cron job has `CRON_SECRET` and `ORIGIN_PROTECTION_SECRET` equal to the web service's, and `CARE_TIP_API_ORIGIN=https://api.caretip.de` | 401, or the runner refuses to start | Render → each job → Environment | Tech admin | Before testers | Next run log `ok:true` | Unknown |
| 3.4 | Leave `caretip-scheduled-bank-payout-tick` as it is (documented suspended) | Owner decision on scheduled payouts | Render | Owner | — | — | Owner-reported |
| 3.5 | Sentry alerts for `Payment discrepancy: …` and `Financial job …` reach a person | Problems are otherwise silent | Sentry → Alerts | Tech admin | Before testers | Test alert received | Unknown |
| 3.6 | IT-Recht Kanzlei push URL is `https://api.caretip.de/api/legal/webhook`, with credentials matching `LEGAL_PROVIDER_*` / `LEGAL_IT_RECHT_ACCOUNTS_JSON` | Legal pages update | IT-Recht portal | Owner | Before testers | "Send test" returns success; documents updated | Unknown |
| 3.7 | Resend domain verified; sender addresses (`RESEND_FROM*`) valid | Sign-up, verification and payout emails | Resend → Domains | Tech admin | Before testers | Test email delivered | Unknown |
| 3.8 | Firebase project and service account for push (`FIREBASE_*`) | Push notifications | Firebase console | Tech admin | Before testers | Test push | Unknown |

## 4. Before accepting real tips (Live)

| # | Action | Why | Where | Responsible | Timing | Evidence | Status |
|---|---|---|---|---|---|---|---|
| 4.1 | Live **platform** webhook → `https://api.caretip.de/api/webhooks/stripe`, type "Your account", event list per runbook A10 (including all five `charge.dispute.*`, `refund.*`, `charge.refunded`, subscription and invoice events) | Ledger, refunds, disputes, billing | Stripe (Live) → Developers → Webhooks | Owner | Before real money | Screenshot of the event list; recent 200s | Unknown |
| 4.2 | Live **Connect** webhook → `…/api/webhooks/stripe-connect`, type "Connected accounts", with `account.updated`, all six `payout.*` and the dispute events | Account readiness, tip release, payouts | Same | Owner | Before real money | Same | Unknown |
| 4.3 | Live signing secrets on the Render web service (`STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET`). While the Connect secret is unset, every Connect delivery is rejected | Signature verification | Render → web service → Environment | Tech admin | Before real money | Deliveries 200 | Unknown |
| 4.4 | Connect platform profile and settings: Express dashboard; CareTip collects fees and covers losses (`fees_collector`/`losses_collector = application`, set by the code at account creation) | Liability model | Stripe → Connect → Settings | Owner | Before real money | Settings review | Unknown |
| 4.5 | **Re-test business Connect onboarding in Live**: account creation was reported failing on 2026-11-25 | No business can take tips otherwise | Live test business | Owner + developer | Before real money | A business reaches *ready* | Outstanding (previous report) |
| 4.6 | Capabilities: business `card_payments` + transfers; employee transfers (recipient) | Destination charges and releases | Stripe → Connect → Accounts | Operations | Before real money | Account capability pages | Unknown |
| 4.7 | Payout schedule and settlement timing for connected accounts. The 2026-11-25 analysis found tips settle T+7 although `delay_days` is 3 | What staff are told about timing | Stripe → Connect → payout settings | Owner | Before real money | Decision note | Outstanding |
| 4.8 | Stripe processing fee and whether any of it is returned on refunds | Margin; partial-refund policy decision 2 | Stripe pricing / support | Owner | Before real refunds | Written answer from Stripe | Outstanding |
| 4.9 | Stripe team members and roles: least privilege; only named staff may refund | Fraud and error prevention | Stripe → Settings → Team | Owner | Before real money | Team list review | Unknown |
| 4.10 | Supabase RLS (SEC-03): run the read-only checks in `docs/security/sec-03-rls-runbook.md` (local document), then decide on the repair | The anon key may read tables if RLS is off | Supabase SQL editor | Owner + tech admin | Before real money | Recorded query output | Outstanding (production unverified) |
| 4.11 | `JWT_SECRET` is at least 32 random bytes in production (SEC-08) | The boot check refuses weak secrets | Render env | Tech admin | Before deploy | API boots | Owner-reported pending |

## 5. Before issuing real refunds

| # | Action | Why | Where | Responsible | Timing | Evidence | Status |
|---|---|---|---|---|---|---|---|
| 5.1 | Train refund staff on the SOP (both boxes, every time) | Wrong money movements | Runbook A4 | Owner | Before the first refund | Sign-off | Outstanding |
| 5.2 | Agree who may approve or reject platform-hold reversal requests (platform admins: `SUPER_ADMIN` + platform admin flag + MFA) | Employee money | Platform admin → Users → Platform Admins | Owner | Before the first refund | Named approvers | Outstanding |
| 5.3 | Decide items 1.2 and 1.5 | — | — | Owner | — | — | Outstanding |

## 6. Hosting, domains and protection

| # | Action | Why | Where | Responsible | Timing | Evidence | Status |
|---|---|---|---|---|---|---|---|
| 6.1 | Render health check path is `/health` or `/api/health` (the only paths exempt from origin protection) | Enforce mode would otherwise fail health checks | Render → web service → Settings | Tech admin | Before enforce | Setting | Unknown |
| 6.2 | Origin protection mode. Production reported as `report` | Blocks direct origin access only in `enforce` | Render env `ORIGIN_PROTECTION_MODE` | Owner | Before enforce | Startup log `[origin-protection] mode=…` | Owner-reported `report`; not verified |
| 6.3 | Cloudflare Transform Rule "CareTip origin secret" for `api.caretip.de`; SSL Full (strict); WebSockets on; no challenges on webhook, job and callback paths | Origin protection; webhooks must not be challenged | Cloudflare → `caretip.de` zone | Tech admin | Before enforce | `docs/ops/api-hostname-migration.md` §9 steps 4–5 | Unknown |
| 6.4 | Seven days of report-mode logs without `missing:*@api_host` before switching to `enforce` | Avoid blocking real traffic | Render logs | Tech admin | Before enforce | Log review | Outstanding |
| 6.5 | Retirement of `caretip.onrender.com` (criteria C2–C5) | Enforce blocks it | `docs/ops/api-hostname-migration.md` §7 | Owner | Before enforce | Criteria met | Outstanding |
| 6.6 | Netlify production env: `VITE_API_URL=https://api.caretip.de`, `VITE_LEGACY_API_URL` | Frontend reaches the API | Netlify → Site → Environment | Tech admin | — | Verified live 2026-11-27 (read-only bundle check) | Verified (2026-11-27) |
| 6.7 | `PUBLIC_API_BASE_URL=https://api.caretip.de` on Render; `FACEBOOK_OAUTH_REDIRECT_URI` normally unset | Correct public URLs | Render env | Tech admin | — | No startup warning | Unknown |
| 6.8 | OAuth providers: Google, Meta, Apple redirect and return URLs | Sign-in | Provider consoles | Tech admin | — | `docs/ops/api-hostname-migration.md` §5 | Unknown |

## 7. Ongoing

| Frequency | Action | Where | Responsible |
|---|---|---|---|
| Daily | Check **Payment discrepancies** (open items, oldest first) and **Disputes** (deadlines) | Platform admin → Revenue & Transactions | Operations |
| Daily | Answer support tickets | Platform admin → Communication → Inbox | Operations |
| Weekly | **Scheduled job health**: no job "Overdue", "Failing" or "Not running" | Platform admin → Payment discrepancies | Tech admin |
| Weekly | Stripe webhook deliveries: failure rate near zero | Stripe → Developers → Webhooks | Tech admin |
| Weekly | Connected accounts: restricted accounts, failed or returned payouts | Stripe → Connect; Platform admin → Scheduled payout operations | Operations |
| Monthly | Stripe team access review; Render, Netlify, Cloudflare and Supabase access review | Each dashboard | Owner |
| Monthly | Backup restore check (or confirm point-in-time recovery is on) | Supabase | Tech admin |
| On change | Rotate a secret when someone with access leaves (origin, cron, JWT, Stripe webhook) | Per runbook | Tech admin |

## 8. Incident response (first steps)

1. **Stabilise without moving money.** Use read-only checks: Re-check with Stripe, Stripe Dashboard views, Render logs.
2. **Record** what you see: times, ids, screenshots without card data.
3. **Escalate** to the owner for anything involving refunds, reversals, disputes or payouts.
4. **Do not** edit database rows by hand, re-send transfers, change webhooks or flip `ORIGIN_PROTECTION_MODE` without authorisation.
5. Each incident type has its own playbook in the handbook's troubleshooting section (`docs/CARETIP_OPERATIONS_AND_TECHNICAL_HANDBOOK.md` §16). That file is a local document: it is not tracked in git, see `docs/README.md`.
