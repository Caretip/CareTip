# CareTip

CareTip is a digital tipping platform for hospitality businesses. Guests scan a QR code, pick a staff member and pay a tip by card, Apple Pay or Google Pay on a Stripe-hosted page. They need no app or account. Businesses and staff see tips, payouts and analytics in a web app (English and German). Payments run on **Stripe Connect**: each tip reaches the employee or the business through their own Stripe account, minus CareTip's fee.

## Contents

- [Product and business model](#product-and-business-model)
- [User roles](#user-roles)
- [Technology stack](#technology-stack)
- [Architecture](#architecture)
- [Repository structure](#repository-structure)
- [Payments and Stripe](#payments-and-stripe)
- [Refunds, disputes and chargebacks](#refunds-disputes-and-chargebacks)
- [Security overview](#security-overview)
- [Getting started](#getting-started)
- [Development and testing](#development-and-testing)
- [Deployment](#deployment)
- [Operations and responsibilities](#operations-and-responsibilities)
- [Project status](#project-status)
- [Documentation](#documentation)

## Product and business model

| | |
|---|---|
| **Problem** | Guests rarely carry cash. Venues need a transparent way for card tips to reach staff. |
| **Guests** | Tip in seconds from a QR code: no account, optional name, feedback and receipt email |
| **Businesses** | Set up venues, tables and QR codes, invite staff, connect Stripe, choose how tips are paid (directly to staff, or to the business for distribution), see analytics |
| **Employees** | Accept an invite, optionally connect their own Stripe account for direct payment, see tips, goals and payouts |
| **CareTip revenue** | (1) An application fee on each tip: **10 % of the tip (rounded down) + €0.49**, taken from the tip (`backend/src/config/fees.ts`); (2) business subscriptions: Basic (free), Pro (€29/month or €278.40/year), Premium (on request); (3) printed QR branding products |

## User roles

| Role | Access |
|---|---|
| Guest | Public tipping pages only |
| `EMPLOYEE` | Own tips, analytics, goals, Stripe onboarding, payouts and disputed tips |
| `MANAGER` | Their own business: dashboard, team, QR Studio, locations and tables, tip distribution, Stripe payouts and disputes, billing, settings. Server-side tenant scoping. |
| `SUPER_ADMIN` + platform-admin flag | Platform admin console (`/platform-admin`), checked against the database on every request, MFA required |

## Technology stack

| Layer | Technology |
|---|---|
| Web app | React 18, Vite 6, TypeScript, Tailwind CSS 4, Radix UI, React Router 7, i18next (EN/DE), Socket.IO client, Sentry |
| Mobile app | Expo / React Native (`mobile/`) |
| API | Node.js, Express 4, Prisma 6, Socket.IO, Stripe SDK 17 |
| Data | Supabase PostgreSQL; Supabase Storage (logos, KYC documents, data exports); optional Redis/Valkey |
| Integrations | Stripe (Payments, Connect, Billing), Resend (email), Firebase Cloud Messaging (push), IT-Recht Kanzlei (legal texts), Google/Facebook/Apple sign-in |
| Hosting | Netlify (web, `caretip.de`), Vercel (previews), Render (API and Cron Jobs), Cloudflare (`api.caretip.de` proxy) |

## Architecture

```mermaid
flowchart LR
  Guest[Guest / staff browser] --> Netlify[Netlify SPA]
  Guest & Mobile[Mobile app] -->|api.caretip.de| CF[Cloudflare] --> API[Render: Express API]
  Netlify -->|/api proxy| CF
  Cron[Render Cron Jobs] --> API
  Stripe -->|webhooks| CF
  API --> DB[(Supabase Postgres)] & Storage[(Supabase Storage)]
  API --> Stripe & Resend & FCM[Firebase]
```

- **Backend layering:** route → middleware (auth, roles, rate limits) → controller (validation) → service (business rules, money, Stripe) → Prisma.
- **Background work:** Render Cron Jobs call `POST /api/internal/jobs/<name>` with `x-cron-secret`. Stripe events arrive on two signature-verified webhooks.

Detailed diagrams: `docs/architecture/CARETIP_SYSTEM_ARCHITECTURE.md` (local document, see [Documentation](#documentation)).

## Repository structure

| Path | Contents |
|---|---|
| `src/` | Web app. `app/routes.tsx` (routes), `app/pages/` (business, employee, platform admin, guest), `app/components/`, `app/lib/api.ts` (API client), `i18n/locales/` (EN/DE) |
| `backend/src/` | API. `index.ts` (entry), `routes/`, `controllers/`, `services/` (money logic in `stripe*.ts`, `employeeTip*.ts`, `finance/`, `payments/`, `disputes/`), `middleware/`, `webhooks/stripe.webhook.ts`, `config/` (fees, job manifest), `socket/` |
| `backend/prisma/` | `schema.prisma` and migrations |
| `backend/scripts/` | Operational scripts and backend test suites (`test:*`) |
| `scripts/`, `e2e/` | Frontend build helpers, runtime tests, Playwright tests |
| `mobile/` | Expo app |
| `docs/ops/` | Operational runbooks |
| `render.yaml`, `netlify.toml`, `vercel.json` | Hosting configuration (`render.yaml` declares Cron Jobs only) |

## Payments and Stripe

Every tip is a charge on CareTip's Stripe platform account. The **server** decides how it is routed. It never trusts the browser for amounts, fees or destinations.

| Model | When | Money flow for a €10.00 tip |
|---|---|---|
| `destination_employee` | Business pays staff directly; the employee's Stripe account is ready | Stripe passes €10 to the employee and takes €1.49 back as CareTip's fee → employee €8.51 |
| `destination_business` | Business receives tips and distributes them | Same, to the business account; the business distributes €8.51 off-platform and records it in **Tips → Tip Distribution** |
| `platform_hold` | Business pays staff directly; the employee's account is not ready yet | CareTip holds €10 and transfers €8.51 automatically once the employee's Stripe account is ready |

A business must have a ready Stripe account before it can take tips. CareTip pays Stripe's processing fee; its amount and refund treatment are being confirmed with Stripe.

Payment lifecycle in short:
1. The checkout session is created server-side (`POST /api/payments/create-tip-session`).
2. The guest pays on Stripe.
3. A Stripe webhook arrives. Its signature is checked and its event id is processed once.
4. CareTip re-reads the PaymentIntent and writes the tip and its ledger row.
5. Dashboards update live.
6. Hourly reconciliation compares Stripe with the ledger.

Webhook endpoints, with signing secrets in `STRIPE_WEBHOOK_SECRET` and `STRIPE_CONNECT_WEBHOOK_SECRET`:
- `POST /api/webhooks/stripe` (platform events);
- `POST /api/webhooks/stripe-connect` (connected-account events).

## Refunds, disputes and chargebacks

CareTip's policy is that **tips are non-refundable**. Refunds are staff-approved exceptions made in the Stripe Dashboard. CareTip refunds automatically only for an ineligible tip or a duplicate QR-order payment.

| Rule | Summary |
|---|---|
| Dashboard refund SOP | For destination-charge tips, tick **Reverse transfer** *and* **Refund application fee** on **every** refund. They are per-refund options, not account settings. CareTip flags each omission separately (`refund_without_transfer_reversal`, alerting; `application_fee_not_refunded`, informational). |
| Partial refunds (since 2026-11-29) | Split proportionally between the payable and CareTip's fee. Destination charges use Stripe's actual application-fee refund. Platform-hold tips use cumulative round-half-even: a €5 refund of a €10 tip → €4.26 payable / €0.74 fee. If Stripe cannot be read, nothing is guessed and the tip is marked unverified. |
| Released platform-hold tips | A refund **never** reverses an employee transfer automatically. CareTip opens a request; a platform admin approves (confirmation + reason) or rejects it. |
| Chargebacks | Stripe debits CareTip's platform balance. CareTip records the dispute, tracks deadlines and helps prepare evidence (text submitted after admin confirmation; files in Stripe). If lost, nothing is recovered from staff or businesses unless an admin approves a recovery, which is subject to a pending legal decision. |

The full rules (chargeback lifecycle, recovery, ledgers, partial-refund accounting) moved from this README to [`docs/ops/STRIPE_OPERATIONS_RUNBOOK.md`](docs/ops/STRIPE_OPERATIONS_RUNBOOK.md), Part B. Staff procedures are in Part A of the same file.

## Security overview

- **Authentication:** JWT access tokens (short-lived), rotating httpOnly refresh cookies, TOTP two-factor authentication (mandatory for platform admins), Google, Facebook and Apple sign-in.
- **Authorisation:** role checks with the platform-admin status re-verified in the database, and server-side tenant scoping.
- **Web protections:** CSRF client header and trusted-origin checks, CSP, sanitised user HTML, layered rate limits.
- **Signatures and secrets:** Stripe webhook signature verification on the raw body; cron jobs authenticate with a shared secret; optional Cloudflare origin-protection header (`off` / `report` / `enforce`).
- **Files and audit:** private KYC storage with signed URLs; audit logs for security and financial actions.
- **Data lifecycle:** GDPR erasure and retention jobs exist but stay inactive until explicitly enabled after legal review. Technical controls alone are not a claim of GDPR compliance.

Security procedures: `docs/ops/ddos-resilience.md`, `docs/ops/super-admin-procedures.md`, `docs/ops/api-hostname-migration.md` §9.

## Getting started

```bash
npm install                 # repo root (web app)
cd backend && npm install   # API
```

1. Copy `backend/.env.example` → `backend/.env` and `.env.example` → `.env`. Use **local or test values only**. Never point a development `.env` at a production database or a Stripe live key.
2. Start a local PostgreSQL and apply migrations from `backend/` (`npx prisma migrate deploy`, or `npm run db:migrate` for local schema work). Run this only against a local database.
3. `npm run dev` in `backend/` (API) and `npm run dev` at the root (web app).

Demo and admin seed scripts read credentials from environment variables only (placeholders in `backend/.env.example`).

## Development and testing

| What | How |
|---|---|
| Backend suites (~240, Stripe mocked) | `CARETIP_ISOLATED_POSTGRES_URL=postgresql://user@127.0.0.1:<port>/<db> node scripts/safe-test.mjs test:<name>` from `backend/`. The wrapper blanks every `.env` value, refuses non-loopback databases and blocks outside network access. |
| Prepare a disposable database | `node scripts/safe-test.mjs db:migrate:isolated-test` |
| Typecheck | `npx tsc --noEmit` (root) and `npx tsc --noEmit -p backend` |
| Frontend audits | `npm run test:xss-audit`, `test:csrf-audit`, `test:csp`, `test:secret-exposure` |
| Browser tests | `npm run test:e2e` (Playwright, local servers) |

Stripe testing levels:
- **Mocked** (local suites);
- **Sandbox / Test mode** (a deployed test environment with test keys and test webhooks);
- **Live**, real money: never for development tests.

Scripts that read real data (for example `assess:partial-refunds` and `scan:refund-transfer-reversals`) need owner authorisation and a deliberately chosen environment.

## Deployment

| Piece | Host | Notes |
|---|---|---|
| Web app | Netlify | `npm run build` → `dist/` (`netlify.toml`); `public/_redirects` proxies `/api/*` to `api.caretip.de` |
| API | Render web service | `npm run build`; `npm start` **applies pending Prisma migrations to production before starting**. If a migration fails, the API still starts, so always read the deploy log and back up the database first. |
| Cron Jobs | Render | 8 jobs declared in `render.yaml`; 7 financial jobs are Dashboard-managed and must not be added there. See `docs/ops/scheduled-jobs.md`. |

After a deploy, check:
- `GET /api/health` returns 200;
- a test webhook delivery (Resend in Stripe) returns 200;
- **Scheduled job health** is green (Platform admin → Revenue & Transactions → Payment discrepancies);
- no new alerting discrepancies.

## Operations and responsibilities

| Area | Owner tasks | Where |
|---|---|---|
| Stripe | Webhook endpoints and events, Connect settings, team permissions, refund SOP training, dispute responses, processing-fee confirmation | [`docs/ops/STRIPE_OPERATIONS_RUNBOOK.md`](docs/ops/STRIPE_OPERATIONS_RUNBOOK.md) |
| Render / Netlify / Cloudflare / Supabase / Resend / Firebase / IT-Recht | Environment variables, Cron Jobs, health checks, origin protection, backups, email domain, push, legal webhook URL | [`docs/ops/OWNER_OPERATIONAL_CHECKLIST.md`](docs/ops/OWNER_OPERATIONAL_CHECKLIST.md) |
| Daily and weekly | Payment discrepancies, disputes and deadlines, job health, webhook delivery health, restricted accounts and returned payouts | Same checklist, §7 |

## Project status

As of 2026-11-29:

| Area | Status |
|---|---|
| Tipping, Stripe Connect routing, webhooks, refunds, disputes, payouts, subscriptions, EN/DE | Implemented and tested against mocked Stripe |
| Financial remediation of 2026-11-28/29 (discrepancy recovery, job health, partial-refund accounting, admin-approved reversals) | Implemented and tested locally; **not yet committed or deployed** |
| External configuration (Stripe webhooks and Connect, Render Cron Jobs, Cloudflare origin protection, Supabase settings) | **Requires owner verification**; see the owner checklist |
| Pending decisions | Legal basis for recovering money from staff and businesses; retention periods; legal-acceptance versioning; Stripe processing-fee treatment |

## Documentation

| Document | Audience |
|---|---|
| [`docs/ops/STRIPE_OPERATIONS_RUNBOOK.md`](docs/ops/STRIPE_OPERATIONS_RUNBOOK.md) | Owner and payment staff; Part B is the detailed financial reference |
| [`docs/ops/OWNER_OPERATIONAL_CHECKLIST.md`](docs/ops/OWNER_OPERATIONAL_CHECKLIST.md) | Owner |
| [`docs/ops/`](docs/ops/) | Operators: scheduled jobs, payment recovery and integrity, notifications, multi-instance, hostname migration and origin protection, DDoS, super admins, account recovery |
| `docs/README.md`, `docs/CARETIP_OPERATIONS_AND_TECHNICAL_HANDBOOK.md`, `docs/architecture/` | Internal: the documentation index, the full handbook and architecture. These are **local documents**: `.gitignore` keeps `*.md` outside `docs/ops/` out of the repository. |

## License

Proprietary — CareTip Limited. All rights reserved.
