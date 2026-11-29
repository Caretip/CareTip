# Stripe operations runbook

**Who this is for:** the CareTip owner and the staff who look after payments in the Stripe Dashboard. No programming knowledge is needed for Part A. Part B is the detailed reference behind it (it was previously in the root README and is preserved here unchanged in substance).

**Last reviewed against the code:** 2026-11-29 (working tree on `main` at `442ef321` plus the uncommitted 2026-11-28/29 financial work). Where this runbook says "the code does X", that was checked in the repository. Where it says "verify in Stripe", nobody has confirmed the live Stripe settings from the repository — you have to look.

> **Golden rules**
> 1. Never refund, reverse a transfer, change a payout or edit a webhook in **Live** mode unless you are authorised to and you know why.
> 2. Practise everything in **Sandbox / Test mode** first.
> 3. CareTip's own screens never change money in Stripe on their own. Only two CareTip actions move money after a human approves them: *Approve reversal* (refunded platform-hold tip) and *dispute recovery* (lost chargeback).
> 4. Never paste API keys, webhook signing secrets or passwords into chat, email, tickets or documents.

---

## Part A — Plain-language operations

### A1. Where the money goes (one-minute version)

A guest pays a tip by card on a Stripe-hosted payment page. Stripe collects the money into **CareTip's platform account**. What happens next depends on how the tip is routed. CareTip decides this on the server, never from what the guest's phone sends:

| Model (code name) | When it is used | What happens to the €10 |
|---|---|---|
| `destination_employee` | Business pays staff directly, and the employee's own Stripe account is fully set up (status *ready*, payouts enabled) | Stripe immediately passes the tip to the **employee's** Stripe account and keeps CareTip's fee (€1.49) for CareTip. The employee ends up with €8.51. |
| `destination_business` | Business chose to receive tips and share them out itself ("business distribution") | Stripe passes the tip to the **business's** Stripe account and keeps CareTip's fee. The business owes €8.51 to staff and distributes it outside Stripe. |
| `platform_hold` | Business pays staff directly, but the employee's Stripe account is **not ready yet** | The whole €10 stays in CareTip's platform account. When the employee finishes Stripe onboarding, CareTip sends them €8.51 (a "transfer"). CareTip keeps €1.49. |

In every model, a business can only receive tips once its own Stripe account is ready.

**CareTip's fee** (`backend/src/config/fees.ts`): 10 % of the tip, rounded **down** to the cent, plus €0.49. It is taken out of the tip, not added on top.

| Tip | CareTip fee | Employee/business share |
|---|---|---|
| €1.00 (minimum) | €0.59 | €0.41 |
| €5.00 | €0.99 | €4.01 |
| €10.00 | €1.49 | €8.51 |
| €20.00 | €2.49 | €17.51 |
| €500.00 (maximum) | €50.49 | €449.51 |

**Stripe's own processing fee** is a separate cost. CareTip pays it in all three models, because the payments are made on CareTip's platform account. The repository does not contain Stripe's price for CareTip's account, and nobody has confirmed whether Stripe gives any of it back on a refund. **Owner action:** check this against your Stripe pricing (Dashboard → Settings → Billing / pricing, or ask Stripe).

### A2. Sandbox (Test mode) vs Live mode

| | Sandbox / Test mode | Live mode |
|---|---|---|
| Money | Not real | Real |
| Cards | Stripe test cards, for example `4242 4242 4242 4242` | Real cards |
| Where | The Dashboard's mode toggle or sandbox selector (top of the Dashboard) | The same Dashboard, in Live mode |
| Use it for | Training, rehearsing refunds and disputes, checking webhooks | Real guests only |

CareTip's API runs with one secret key, so it is either a test system or a live system. It ignores webhook events from the other mode (`isStripeEventModeMismatch` in `backend/src/webhooks/stripe.webhook.ts`).

> **Status note (owner-reported, 2026-11-26):** the **test** webhook endpoints were disabled. Re-enable or confirm them before anyone practises in Sandbox, otherwise CareTip will not see test payments or refunds.

### A3. Finding a payment

1. Open the Stripe Dashboard in the right mode (Test or Live).
2. Go to **Payments**.
3. Search by the **PaymentIntent id** (`pi_…`). The platform admin console shows it for each tip (Platform admin → Revenue & Transactions → Global Transactions). You can also search by amount and date, or by the guest's email if they entered one.
4. Open the payment. Check:
   - **Amount** and **status** (Succeeded / Refunded / Partially refunded / Disputed).
   - **Connected account / Transfer**: a destination-charge tip shows a transfer to the employee's or business's account. A platform-hold tip shows none at first.
   - **Application fee**: CareTip's fee on destination-charge tips.
   - **Metadata**: `employeeId`, `businessId`, `caretipChargeModel`, `caretipRoutingMode`. This metadata is for identification only; CareTip never uses it to decide where money goes.

### A4. Refund SOP — refunding a tip in the Stripe Dashboard

CareTip's business rule is that **tips are non-refundable**. Refunds are exceptions decided by authorised staff, for example a mistyped amount. CareTip has **no refund button** of its own: staff refunds are made only in the Stripe Dashboard. (CareTip itself refunds automatically only in two cases: a tip it cannot accept after payment, and a duplicate QR-order payment.)

**Before you start:** make sure you are authorised and know the exact amount. For a typo, refund only the difference — that is a *partial refund*.

1. **Open** the Stripe Dashboard and check the mode. Practise in Test mode first.
2. **Find** the payment (A3) and confirm it is the right tip: amount, date, venue/employee in the metadata.
3. **Confirm** the refund amount with the requester. Write down the reason.
4. **Open** the refund action: on the payment page, **Refund** (or "Refund payment").
5. **Tick "Reverse transfer"** — shown only for payments that were transferred to a connected account (destination charges).
6. **Tick "Refund application fee"** — on the same refund form.
7. **Review**: refund amount, reason, and that both boxes are ticked.
8. **Submit.**
9. **Verify in Stripe.** The payment shows the refund. For a destination charge, the related transfer shows a reversal, and the application fee shows a fee refund. Write down the refund id (`re_…`).
10. **Verify in CareTip** (within about an hour): Platform admin → Revenue & Transactions → **Refunds** lists the refund. **Payment discrepancies** shows nothing new for this tip. If it does, follow A6.

> **Important:** "Reverse transfer" and "Refund application fee" are **choices on each individual refund**. They are not account-wide settings, and Stripe does not remember them. You have to tick both every time you refund a destination-charge tip.

**What happens if a box is left unticked:**

| Box not ticked | What actually happened to the money | What CareTip shows | What CareTip does |
|---|---|---|---|
| Reverse transfer | CareTip's platform balance paid the guest back, while the employee/business **kept** the money | `refund_without_transfer_reversal` (alerting) | Nothing automatic. An admin decides (A6). |
| Refund application fee | CareTip **kept its whole fee**; the employee/business bore the whole refund | `application_fee_not_refunded` (not alerting, informational) | Nothing automatic. The refund is charged fully to the employee/business share, which is what Stripe did. |

**How CareTip splits a refund** (owner-approved policy, 2026-11-29): proportionally, so a partial refund of the tip is also a partial refund of CareTip's fee.
- **Destination charges:** CareTip reads from Stripe how much of its fee Stripe actually refunded and uses exactly that. For a €5.00 refund of a €10.00 tip, Stripe usually refunds €0.74 or €0.75 of the fee. The employee/business share of the refund is then €4.26 or €4.25.
- **Platform hold:** CareTip calculates the split itself (€4.26 / €0.74 for €5.00; after €7.50 in total, €6.38 / €1.12; after €10.00, €8.51 / €1.49).
- If CareTip cannot reach Stripe to check the fee, it does **not** guess. The tip is marked **"Refund split not yet verified with Stripe"** (`refund_allocation_unverified`) and is re-checked hourly. Until then, for business-distribution tips, the part of that tip that may belong to the refund is **withheld**: the Tip Distribution page shows it as **"Withheld pending Stripe check"**, and it cannot be included in a distribution. Other tips are unaffected. The hold disappears by itself once Stripe confirms the split. Nothing is corrected or reversed automatically.

**Practise safely in Sandbox:**
1. In Test mode, pay a €10 test tip with card `4242 4242 4242 4242` through a test CareTip environment connected to Stripe test mode.
2. Refund €5.00 with both boxes ticked. Check the transfer reversal and the fee refund, and that CareTip shows no new discrepancy.
3. Make a second test tip and refund it with "Refund application fee" **unticked**. Check that CareTip shows *Refund without CareTip fee refund*.
4. Never practise on Live payments.

### A5. Refunds of tips CareTip was holding (platform hold)

If the tip was still being held, nothing needs doing: the employee simply receives less when the tip is released.

If the tip was **already sent** to the employee, the refund leaves the employee holding more than their share. CareTip **does not take it back automatically**. Instead it opens a request: **"Released tip refunded: reversal needs approval"** (`platform_hold_refund_reversal_required`).

1. Platform admin → Revenue & Transactions → **Payment discrepancies** → open the request.
2. Read the evidence: the amount required, the refund shares, the transfer, and earlier reversals.
3. Choose one:
   - **Approve reversal** — tick the confirmation ("I approve reversing the employee's refund share from this transfer.") and write a reason of at least 10 characters. CareTip re-checks Stripe and the ledger, then reverses exactly the employee's refund share.
   - **Reject (employee keeps it)** — write a reason. No money moves. The request reopens only if a later refund increases the amount.
4. Every attempt — including refused and failed ones — is recorded with who did it, when, the reason and the outcome.

> **Your approval is bound to the amount on screen** (changed 2026-11-29). If the amount changes while the page is open, for example because another refund arrived or a refund failed, CareTip refuses the approval and reverses nothing. It shows: *"The amount to reverse changed while this page was open…"* and reloads the request; review the new amount and approve again.
>
> **If Stripe refuses a reversal** (for example, not enough balance on the employee's Stripe account), the attempt is recorded as failed. Once the cause is fixed you can approve again; CareTip uses a fresh Stripe request key, so the old refusal is not replayed. After **5** refusals for the same amount, CareTip stops accepting approvals for it. Investigate the account with the owner, or reject the request.
>
> If the connection to Stripe drops mid-request, approving again is safe: CareTip first checks whether Stripe already made the reversal and records it instead of reversing twice.
>
> If Stripe can reverse only part of the approved amount, the action is recorded as **"Partially reversed"**, with the approved, reversed and remaining amounts.

### A6. When CareTip shows a refund problem

Where: Platform admin → Revenue & Transactions → **Payment discrepancies**. The available buttons depend on the kind of problem:
- **Re-check with Stripe (read-only)** — asks CareTip to read Stripe again. Safe to press at any time.
- **Record resolution** — records your decision with a reason (`corrected_in_stripe`, `loss_accepted`, `not_an_issue`, `handled_outside_caretip`). It moves no money. `corrected_in_stripe` is only accepted if Stripe confirms the fix.
- **Approve and run repair** — only for some ledger problems (for example a paid checkout with no tip record). It re-runs CareTip's normal handling for that one payment, after confirmation and a reason.

| What you see | Meaning | What you should do |
|---|---|---|
| Refund without transfer reversal | The employee/business kept money CareTip refunded to the guest | Decide with the owner whether to reverse the transfer in Stripe (a legal/business decision). If you do it in Stripe, use **Record resolution → corrected in Stripe**. If CareTip absorbs it, use **loss accepted** with a reason. |
| Refund without CareTip fee refund | The fee box was not ticked | Usually nothing. CareTip kept its fee and the employee/business bore the refund. Record a resolution if your policy says so, and remind staff of the SOP. |
| Refund split not yet verified with Stripe | Stripe could not be read | Wait for the hourly re-check, or press **Re-check with Stripe**. If it persists, check Stripe status and escalate to technical support. |
| Released tip refunded: reversal needs approval | See A5 | Approve or reject. |
| CareTip refund failed permanently | An automatic CareTip refund was refused by Stripe | Escalate to the owner. Check the payment in Stripe. |
| Refund failed after transfer reversal | A refund failed after the transfer had already been reversed | Escalate. Do not re-send money by hand without owner approval. |

### A7. Disputes and chargebacks (plain language)

- **Refund:** CareTip (or staff) chooses to give the guest money back.
- **Chargeback / dispute:** the guest asks their **bank** to take the money back. Stripe immediately takes the disputed amount **plus Stripe's dispute fee** from **CareTip's platform balance**, not from the employee's or business's account. The bank then decides who wins.

When a dispute notification arrives (an email from Stripe, and an in-app notification from CareTip):

1. **Platform admin → Revenue & Transactions → Disputes** — open the dispute. CareTip shows a summary: what happened, what Stripe confirmed, where the money is, the evidence deadline, and what you need to do.
2. Note the **evidence deadline**. Missing it usually means losing.
3. Prepare evidence. CareTip can prefill text from facts (payment details, 3-D Secure result, tip record). You must review and edit it, then confirm the exact text before CareTip submits it to Stripe. **Files (PDFs, images) must be uploaded in the Stripe Dashboard** — CareTip only submits text fields.
4. Alternatively, respond directly in the Stripe Dashboard (Payments → Disputes → the dispute → Submit evidence).
5. Wait for the bank's decision:
   - **Won:** Stripe returns the money to CareTip. Nothing needs doing.
   - **Lost:** the money stays gone. CareTip does **not** take anything back from the employee or business automatically. An admin may approve a **recovery** (a transfer reversal) on the lost dispute's page. Whether CareTip should recover at all is an owner and legal decision; see Part B §16.

> **Never** enable Stripe's own "recover lost dispute funds" Workflow templates while CareTip's recovery is in use. The same transfer could be reversed twice.

### A8. Payouts and transfers (plain language)

| Term | Meaning |
|---|---|
| **Transfer** | Money moved from CareTip's platform account to a connected Stripe account (employee or business). For destination charges Stripe does this automatically at payment time. For platform-hold tips CareTip creates it on release. |
| **Payout** | Money moved from a connected account's Stripe balance to its **bank account**. Stripe does this on the account's payout schedule, or on request (instant or manual payouts). |
| **Tip release** | CareTip transferring a held platform-hold tip to the employee once their Stripe account is ready. Automatic; uncertain transfers are re-checked every 10 minutes by `employee-tip-release-reconciliation-tick`. |
| **Transfer reversal** | Pulling (part of) a transfer back from a connected account to CareTip. Only after admin approval (A5, A7). |
| **Returned payout** | The bank rejected a payout, so Stripe puts the money back in the connected account's balance. CareTip records it and notifies the affected user. |

Where to look:
- Stripe Dashboard → **Connect → Accounts** → the account → Balances / Payouts.
- CareTip: managers see **Stripe Payout → Payout History** in the business dashboard (`/dashboard/stripe/...`); employees see **Stripe Payout → Payout History** in the employee area (`/employee/payments/history`); admins see **Revenue & Transactions → Connect payouts** and **Scheduled payout operations** in Platform admin.

> Status note: scheduled bank payouts (`scheduled-bank-payout-tick`) are documented as **suspended** by owner decision (`docs/ops/api-hostname-migration.md` §5). Do not change that job.

### A9. Connected-account troubleshooting

| Symptom | Likely cause | First step |
|---|---|---|
| Business cannot receive tips (guest sees an error) | Business Stripe account not *ready* (charges/payouts not enabled, missing information) | Stripe → Connect → Accounts → the business → Requirements. The business manager completes onboarding from the CareTip dashboard (**Stripe Payout → Connect**). |
| Employee's tips are "held" | Employee account not ready | The employee finishes Stripe onboarding from the employee area (**Stripe Payout → Connect**). Held tips are released automatically once Stripe reports *ready* with payouts enabled. |
| Account "restricted" | Stripe needs more information or found a problem | Follow Stripe's requirement list. CareTip only mirrors the status (`account.updated` webhook). |
| Payout failed / returned | Wrong or closed bank account | The account holder updates bank details through Stripe (CareTip offers a Stripe login link). |

> Status note (previous report, 2026-11-25): creating connected accounts **in Live mode** was reported failing. The cause was not determined, and the Render log line was still needed. Re-test business onboarding in Live before accepting real tips.

### A10. Webhook health

CareTip learns about payments, refunds, disputes and payouts through two Stripe webhook endpoints:

| Endpoint (Stripe destination) | Type in Stripe | Signing secret on the Render web service |
|---|---|---|
| `https://api.caretip.de/api/webhooks/stripe` | **Your account** (platform) | `STRIPE_WEBHOOK_SECRET` |
| `https://api.caretip.de/api/webhooks/stripe-connect` | **Connected accounts** | `STRIPE_CONNECT_WEBHOOK_SECRET` |

Events the code handles (derived from `backend/src/webhooks/stripe.webhook.ts`, `stripeBillingWebhook.service.ts`, `stripeConnectPayout.service.ts`):

- **Platform endpoint:**
  - `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`;
  - `payment_intent.succeeded`, `payment_intent.payment_failed`, `payment_intent.canceled`;
  - `charge.refunded`, `refund.created`, `refund.updated`, `refund.failed`;
  - `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`, `charge.dispute.funds_withdrawn`, `charge.dispute.funds_reinstated`;
  - `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.payment_succeeded`, `invoice.payment_failed`.
- **Connect endpoint:**
  - `account.updated`;
  - `payout.created`, `payout.updated`, `payout.paid`, `payout.failed`, `payout.canceled`, `payout.reconciliation_completed`;
  - the five `charge.dispute.*` events (applied only when they carry a connected account).

Checking webhook health (Dashboard → **Developers → Webhooks**, or **Workbench → Webhooks**):
1. Both endpoints exist in the mode you are checking and point at `api.caretip.de`.
2. Their event lists match the lists above.
3. Recent deliveries are mostly **200**. CareTip answers:
   - **200** — processed, a duplicate, or deliberately ignored;
   - **400** — signature check failed (wrong secret);
   - **503** — temporary; Stripe retries automatically;
   - **500** — error; Stripe retries.
4. For a failed delivery, open it, note the event id and time, and give them to technical support. **Resend** is safe: CareTip processes each event id once.
5. Never copy the signing secret anywhere except the Render environment variable.

### A11. What staff must never do without owner approval

- Refund, reverse a transfer, create a payout or change a payout schedule in Live mode.
- Edit, delete or re-create a webhook endpoint (a new endpoint gets a new secret and breaks verification).
- Change Connect settings, platform branding, liability or payout settings.
- Enable Stripe Workflow templates that move money.
- Give anyone Stripe Dashboard access, or change team roles.
- Share keys or secrets, or switch CareTip between Test and Live keys.

### A12. Escalation

| Situation | Escalate to | With |
|---|---|---|
| Any alerting discrepancy, any dispute | Owner | Payment id, discrepancy kind, screenshot of the CareTip evidence (no card data) |
| Webhook failures for more than an hour | Technical administrator | Endpoint, event ids, response codes |
| Connected account restricted or rejected | Owner | Account id suffix, Stripe requirement text |
| Suspected fraud or unusual refunds | Owner immediately | Payment ids |

---

## Part B — Detailed reference (disputes, chargebacks, refunds and financial allocation)

The sections below were the root README's "Stripe Disputes, Chargebacks and Financial Recovery" and "Partial Refund Accounting and Stripe Financial Allocation" sections (moved here on 2026-11-29, with relative links adjusted). They are the authoritative technical description of the implemented rules. Note: links into `docs/finance/` point to a local document that `.gitignore` keeps out of the repository.

### Stripe Disputes, Chargebacks and Financial Recovery

This section describes what is **implemented** (Stage 1) and what is **future work** (Stage 2). Stage 1 code and tests live in the files listed at the end; nothing here describes a mechanism the code does not contain unless it is marked as future work.

#### 0. Who does what (read this first)

Status labels: **[verified]** implemented and tested against mocked Stripe; **[not verified with real Stripe]** CareTip's handling is tested but Stripe's real behaviour has not been observed; **[Stripe docs, not implemented]**; **[not established]** Stripe documentation does not say; **[pending decision]** needs owner, legal or Stripe confirmation.

**What Stripe does on its own** (per [Disputes on Connect](https://docs.stripe.com/connect/disputes) and [How disputes work](https://docs.stripe.com/disputes/how-disputes-work)):
- For destination charges and separate charges and transfers, Stripe takes the disputed amount and the dispute fee from **CareTip's platform balance**, not from the connected account.
- If the dispute is **won**, Stripe returns the disputed amount to CareTip's platform balance (`charge.dispute.funds_reinstated`). The connected account is not involved; Stripe's guidance is "If you win, don't reverse the transfer."
- If the dispute is **lost**, the withdrawal stands. **Stripe does not take anything back from the connected account by itself.** The platform may reverse the transfer: "If you lose, reverse the transfer."
- If a connected account's balance becomes negative, Stripe first tries to collect from that account's bank account; for accounts where the platform covers losses (CareTip), the platform pays in the end ([risk management](https://docs.stripe.com/connect/risk-management)).

**What CareTip asks Stripe to do** (CareTip-initiated, executed by Stripe):
- Submit evidence (`disputes.update`, after an admin confirms the exact text). **[verified]** **[not verified with real Stripe]**
- Reverse the original transfer of a lost tip dispute (`transfers.createReversal`), only after an admin approves it. This is a CareTip financial action, not Stripe managing recovery. **[verified]** **[not verified with real Stripe]** **[pending decision]**: whether CareTip should do this at all is an owner and legal decision (section 16).

**What CareTip only records and displays:** dispute status, deadlines, evidence submissions, funds withdrawn and reinstated, fees, reversals read from Stripe, and a plain-language summary for admins. CareTip cannot know whether a beneficiary already paid the money out to their bank: Stripe does not link bank payouts to single tips, and the admin page says so instead of guessing.

**Stripe's own automatic recovery (Stripe Workflows):** Stripe offers Workflow templates that reverse the transfer automatically when a dispute is lost ("Recover lost dispute funds from connected accounts") or when funds are withdrawn, and return funds when reinstated. These still create transfer reversals, just configured in the Stripe Dashboard instead of CareTip's code. **[Stripe docs, not implemented, not enabled]** Pricing, availability and insufficient-funds handling of these templates are **[not established]** in the documentation. **Never enable them while CareTip's recovery is in use**, or the same transfer could be reversed twice.

#### 1. Chargeback lifecycle

1. A cardholder disputes a card payment with their bank. Stripe creates a dispute and sends `charge.dispute.created`. For CareTip's charges (destination charges and separate charges and transfers), the dispute is on the **platform** charge, so the disputed amount and Stripe's dispute fee are withdrawn from CareTip's balance.
2. CareTip records the dispute, links it to the original payment, and notifies platform admins (and the affected business and employee for tips).
3. An admin reviews the evidence workflow before Stripe's deadline (`evidence_details.due_by`).
4. Stripe decides: **won** (funds reinstated to CareTip, `charge.dispute.funds_reinstated`) or **lost** (the withdrawal stands).
5. For a lost tip dispute, an admin may approve a **recovery** from the beneficiary's original transfer (Stage 1). Nothing is recovered automatically.

#### 2. Stripe is the source of truth

Every dispute event (`charge.dispute.created`, `.updated`, `.closed`, `.funds_withdrawn`, `.funds_reinstated`) only tells CareTip *which* dispute changed. The current state is always re-read with `disputes.retrieve` (charge expanded). The same applies to the reconciliation job, the admin "Sync from Stripe" button and the tip backfill. Stripe-owned fields (status, amounts, deadline, submissions, funds withdrawn/reinstated, fees) are only ever written from a Stripe read and cannot be edited by admins. An older Stripe snapshot never overwrites newer data. If Stripe cannot be read, the webhook returns 500 so Stripe retries.

Recovery amounts come from Stripe too: the transfer (`transfers.retrieve`, `amount`, `amount_reversed`), its reversals (`transfers.listReversals`, tagged with `metadata.caretip_stripe_dispute_id`) and the connected account's available balance (`GET /v1/balance` sent as that account). The recovered total is the sum of Stripe reversals, never a local estimate.

#### 3. Evidence

Admins can prefill evidence from facts only (the Stripe charge: card checks, 3D Secure result, refunds, billing name and email; CareTip records: tip, QR order, subscription). The prefill never claims a service was delivered, that the cardholder authorised the payment or that a refund was refused. The admin edits the text, saves a draft, confirms the exact reviewed version (hash) and submits it with `disputes.update(..., { submit: true })`. CareTip then reads the dispute back and compares the stored evidence text with the reviewed draft field by field; mismatches are recorded and shown. Only Stripe's text evidence fields are supported: **evidence files must be uploaded in the Stripe Dashboard.**

#### 4. Winning and losing

- **Won** (or inquiry closed): Stripe returns the funds to CareTip. Any approved recovery is cancelled automatically. If money had already been recovered, it is flagged for an admin decision; nothing is transferred back automatically.
- **Lost**: the loss is recorded in the dispute projection, the tip refund/dispute ledger and, for employee tips, the payable (`disputed_lost_cents`, which blocks further release of that share). Nothing is reversed automatically.

#### 5. Stripe Connect liability configuration

Connected accounts are created with Accounts v2, Express dashboard, and `defaults.responsibilities.fees_collector = application` and `losses_collector = application`. CareTip is therefore responsible for refunds, chargebacks and negative balances of connected accounts. Stripe's dispute fee is never recovered from beneficiaries. Under this configuration a lost chargeback is CareTip's loss unless CareTip itself recovers it; a connected account's negative balance is CareTip's responsibility after Stripe's attempt to debit the account's bank. CareTip's code does not change this configuration.

#### 6–8. Administrator-controlled recovery (Stage 1, implemented)

- **Available by default, never automatic.** There is no feature switch. A recovery only starts when a platform admin (database-verified `SUPER_ADMIN`, MFA at login) opens a **lost** dispute in *Platform admin → Revenue → Disputes*, reviews the breakdown and confirms. Webhooks, reconciliation, tip backfill and admin sync never start a recovery.
- **Before approving** the admin sees the disputed amount, the beneficiary's share, CareTip's fee, refunds already issued, the original transfer, all reversals on it (refunds and others separately), the account's available balance read from Stripe, previous attempts and the outstanding amount.
- **The approval** records the admin, time, policy version (`stage1-2026-11-26`), the approved maximum, and its scope: one transfer and one connected account. Destination charges: the maximum is the disputed amount minus CareTip's application fee (proportional for partial disputes). Separate charges and transfers: the employee's lost share, never more than was transferred.
- **Each attempt** re-reads the dispute (must still be `lost`, funds not reinstated), the transfer and the balance, checks that the transfer is in the dispute's currency and was paid to the account CareTip recorded for the beneficiary (otherwise it stops for manual review), then calls `transfers.createReversal` on the approved transfer only, never for more than the approved remainder, the transfer's unreversed amount or the account's available balance (a recovery never pushes an account negative). Results are read back from Stripe and recorded per attempt (trigger, amount, balance and transfer state before the request, reversal ID or error, Stripe request ID).

#### 9. When the connected account has no available funds

Stripe documents that a transfer reversal can fail when the account lacks available funds "if Stripe is responsible for the connected account's negative balances", and recommends retrying once funds are available ([Disputes on Connect platforms](https://docs.stripe.com/connect/disputes)). CareTip's accounts are platform-liable, for which the behaviour is **[not established]**, so CareTip never asks for more than the available balance. **[not verified with real Stripe]**

- No available balance at approval: no request is sent; the recovery is **outstanding** with a scheduled retry.
- Stripe refuses for insufficient funds: the attempt is recorded as failed, the recovery stays **outstanding** and a retry is scheduled.
- Partial balance: the available part is reversed (**partially recovered**); the rest stays outstanding.
- Scheduled retries run inside the internal job `dispute-reconciliation-tick`, only for approved, not-cancelled recoveries, with back-off (1 h doubling to 24 h) and at most 20 retries, after which the recovery is **failed** and needs an admin. Admins can retry manually ("Retry now") or stop a recovery (reason required).
- Idempotency: a definite Stripe refusal burns its key (Stripe replays the stored error for 24 h), so the next request uses a new key (`…:rN`). A request whose outcome is unknown (network error, 5xx, 409) is resolved by reading the transfer's reversals and is only ever retried with its original key. A database claim with a 2-minute lease prevents concurrent workers from overlapping.
- Whether funds that arrive in the account from a *later* tip can satisfy a reversal of the *earlier* transfer is decided by Stripe; CareTip only retries the original transfer within the approval.

#### 10. Original-transfer reversal vs. future-distribution offsets

- **A. Reversing the original transfer after funds arrive** — implemented (retries above).
- **B. Withholding part of a new tip before it is transferred** — technically possible only for separate charges and transfers (CareTip sets the `transfers.create` amount), not for destination charges (the transfer amount is fixed at checkout). **Not implemented.** It would deduct from employee tips and needs an approved contractual and German legal basis first. If approved, it must be a separate ledger entry linked to the same outstanding recovery, visible to the employee.
- **C. Reversing a new transfer after it was created** — technically a reversal of a different transfer; outside the approved scope. **Not implemented.**

#### 11. Ledgers, audit and double-recovery protection

- `stripe_disputes`: Stripe projection plus CareTip operational data (classification, investigation, evidence draft and verification, approval, retry schedule, recovery status, recovered amount, notification keys).
- `stripe_dispute_recovery_attempts`: every Stripe request with its idempotency key, trigger (`admin` / `scheduled_retry`), amount, available balance and transfer state before the request, result, reversal ID, error and Stripe request ID.
- `tip_refunds`, `employee_tip_payables`, `physical_qr_payment_adjustments`: the existing ledgers, still fed from the same Stripe state. A successful recovery of a platform-hold tip is also recorded on the payable (`reversed_cents`) so refund reversals keep the right cumulative total.
- `audit_logs`: approvals, requests, cancellations, evidence actions and state changes.
- A Stripe reply alone is not proof: an attempt counts as succeeded only once the reversal is read back from the transfer. If it is not visible, the attempt stays **unknown** and nothing is counted as recovered.
- Funds totals are only ever added within one currency. If a dispute's balance transactions are in more than one currency, the dispute is flagged (`funds_currency_mixed`) and shown as "reconciliation required".
- The same amount can never be recovered twice: every attempt first resolves unknown attempts from Stripe, the remainder is computed from Stripe reversals for that dispute, and refunds and chargeback recoveries both count against the transfer's unreversed amount.

#### 12. Dashboards

- **Platform admins:** *Revenue → Disputes* — each dispute opens with a plain-language summary computed on the server: what happened, what Stripe confirmed (with the last check time), where the money is (with the source of each statement: confirmed by Stripe, CareTip record, or cannot be confirmed), what happens next and what the admin needs to do. Stale or unconfirmed data is shown as "financial reconciliation required". Views for open, needs evidence, deadlines, awaiting decision, won, lost, funds withdrawn/reinstated, recovery to review, recovery outstanding and sync errors; full detail with the recovery panel.
- **Business managers:** *Stripe → Disputes* (`/dashboard/stripe/disputes`) — disputes on tips paid at their own venue, outcome, the team member's name, and recovery details only where the business itself was paid.
- **Employees:** *Payments → Disputed tips* (`/employee/payments/disputes`) — their own tips only, outcome and recovery details.

The server scopes both participant views from the signed-in user; no admin notes, evidence, other parties' data or cardholder data are returned.

#### 13. Notifications (English / German)

Admins are notified of new disputes, deadlines, evidence failures, outcomes, reinstated funds and every recovery step. Businesses are told about disputes on their tips and recovery steps where they are the beneficiary; employees about disputes and recovery steps on their own tips. Each (dispute, event, approval) is sent once, whatever the number of webhook retries, syncs or scheduled runs. Messages contain no amounts and no cardholder data; the dashboards show the details.

#### 14. Refund reversal vs. chargeback recovery

**Changed 2026-11-29 (partial-refund policy, see the section below):** a refund of a released separate-transfer (platform-hold) tip **no longer reverses the employee's transfer automatically**. It opens a reversal request that an administrator approves or rejects; an approved reversal is tagged `metadata.caretip_payable_id` and `caretip_reason=refund_employee_share`. Destination-charge refunds use `reverse_transfer` and `refund_application_fee` (Dashboard SOP). Chargeback recovery is a different, admin-approved process (tagged `metadata.caretip_stripe_dispute_id`). Both reduce the same transfer's unreversed amount, so together they can never exceed what was transferred; refund reversals are counted separately from dispute recoveries.

#### 15. Money already paid out to a bank account (Stage 2, future work)

A transfer reversal is not a documented way to recall money that has already reached an employee's or business's bank account. If the account has no available balance, the recovery stays outstanding. Possible future options — contractual repayment, business repayment arrangements, approved future-distribution offsets (see 10 B), Stripe's negative-balance debiting where available for the account's country, other legally permitted collection — are **not implemented**. Salary deductions, unapproved tip deductions, bank debits, external collections and rolling reserves are out of scope.

#### 16. Contractual and legal considerations

Stripe supporting an operation does not mean CareTip may use it. Before recovering chargebacks from businesses or employees in production, CareTip needs a confirmed contractual basis in its terms, and German legal review for anything affecting employee tips (deductions, set-offs, repayment demands). The admin approval records who decided; it does not replace that legal basis.

#### 17. Reference

- **Services:** `backend/src/services/disputes/` — `stripeDisputeProjection.service.ts` (sync, classification), `stripeDisputeRecovery.service.ts` (approval, attempts, retries), `stripeDisputeEvidence.service.ts`, `stripeDisputeReconciliation.service.ts`, `stripeDisputeNotify.service.ts`, `stripeDisputeAdmin.service.ts`, `stripeDisputeParticipant.service.ts`, `stripeDisputeExplain.service.ts` (admin summary); existing ledgers in `finance/tipRefunds.service.ts` and `employeeTipPayable.service.ts`.
- **Webhook:** `backend/src/webhooks/stripe.webhook.ts` (platform `/api/webhooks/stripe` and Connect `/api/webhooks/stripe-connect`). Subscribe the platform endpoint to all five `charge.dispute.*` events.
- **Migrations:** `backend/prisma/migrations/20261126120000_stripe_dispute_projection` and `20261126190000_stripe_dispute_funds_currency` (both additive).
- **Admin API** (`/api/platform`, platform admins only): `GET /disputes`, `GET /disputes/summary`, `GET /disputes/:id`, `POST /disputes/:id/sync`, `PATCH /disputes/:id/internal`, `GET /disputes/:id/evidence/suggestion`, `PUT /disputes/:id/evidence/draft`, `POST /disputes/:id/evidence/submit`, `POST /disputes/:id/recovery` (approve), `POST /disputes/:id/recovery/retry`, `POST /disputes/:id/recovery/cancel`, `GET /disputes/:id/recovery/context`.
- **Participant API:** `GET /api/me/connect/disputes` (business manager), `GET /api/me/employee-connect/disputes` (employee).
- **Internal job:** `POST /api/internal/jobs/dispute-reconciliation-tick` (`CRON_SECRET`; proposed schedule `40 * * * *`; the Render Cron Job is not created by this repository).
- **Frontend:** `src/app/pages/platform/revenue/PlatformDisputesPage.tsx`, `src/app/pages/disputes/ParticipantDisputesPages.tsx`, `src/app/components/disputes/ParticipantDisputesList.tsx`.
- **Tests (disposable database, Stripe mocked):** `node scripts/safe-test.mjs test:stripe-dispute-lifecycle` and `test:employee-tip-dispute-lifecycle` from `backend/`.

### Partial Refund Accounting and Stripe Financial Allocation

CareTip's policy is that tips are non-refundable. Refunds still happen — goodwill exceptions such as a mistyped amount (made in the Stripe Dashboard), and automatic refunds of payments CareTip cannot accept. This section defines how every refund is accounted for. Owner-approved policy of 2026-11-29; detail and decision history in [`docs/finance/partial-refund-policy-proposal.md`](../finance/partial-refund-policy-proposal.md).

#### Financial model

All money is stored and calculated in **integer euro cents**.

| Term | Meaning | Example (€10 tip) |
|---|---|---|
| Gross | What the guest paid | 1,000 |
| CareTip application fee | `floor(10 % × gross) + 49` (`backend/src/config/fees.ts`) | 149 |
| Payable | Employee/business share = gross − fee | 851 |

How a tip moves:

- **Destination charges** (`destination_employee`, `destination_business`): Stripe moves the money to the connected account and collects CareTip's application fee.
- **Platform hold** (`platform_hold`): CareTip holds the tip and transfers the payable to the employee later ("release").
- **Business distribution:** a destination charge to the business, which distributes the payable off-platform. Its distribution obligation is the payable minus refunds (`employee_tip_payables.refunded_cents`).

#### Approved allocation policy — Option 1, proportional

Each refund is split between payable and fee in proportion to their original shares.

**Example:** a €10.00 tip (fee €1.49, payable €8.51) refunded €5.00 splits illustratively as **€4.26 payable / €0.74 fee**.

- **Destination charges:** Stripe's figures are authoritative. The fee share is the application fee's `amount_refunded` as Stripe reports it (cumulative). The payable share is the rest of the refund. CareTip never recomputes the fee share from the ratio; if Stripe rounds to €0.75, the ledger says €0.75.
- **Platform hold:** CareTip computes the split, because there is no Stripe fee object. It uses cumulative round-half-even with exact integer arithmetic:

  ```
  payableShareTotal = round_half_even(totalSucceededRefunds × payable / gross)
  feeShareTotal     = totalSucceededRefunds − payableShareTotal
  share of one refund = total(after) − total(before)
  ```

  | Cumulative guest refund | Payable share | CareTip fee share |
  |---|---|---|
  | €5.00 | €4.26 | €0.74 |
  | €7.50 | €6.38 | €1.12 |
  | €10.00 | €8.51 | €1.49 |

  The increments are therefore 426/74, then 212/38, then 213/37. A full refund always ends at exactly the payable and the fee. Because the split is recomputed from the cumulative total, replays, out-of-order events and many small refunds give the same result.

#### Stored fields

`employee_tip_payables` holds:

| Column | Meaning |
|---|---|
| `refunded_cents` | Cumulative **payable** share refunded |
| `fee_refunded_cents` | Cumulative **CareTip fee** share refunded |
| `refund_allocation_status` | `stripe_verified` / `proportional` / `unverified` / `NULL` (legacy, pre-policy) |

Guest-facing gross refunds stay on `tip_refunds`. The figures that use these columns:

| Figure | Calculation |
|---|---|
| Employee earnings / "paid to you" | payable − `refunded_cents` |
| Business distribution obligation | payable − `refunded_cents` |
| CareTip fee revenue (business metrics, employee analytics, platform transactions, distribution summary) | fee − `fee_refunded_cents` |
| Gross guest totals | Gross refunds from `tip_refunds` |

The tips CSV adds `caretip_fee_eur`, `caretip_fee_refunded_eur`, `payable_share_refunded_eur` and `refund_allocation`.

#### When Stripe cannot be read

If the application fee cannot be read from Stripe, **no allocation is invented**:

- the previous allocation is kept;
- the payable is marked `unverified`;
- a non-alerting `refund_allocation_unverified` discrepancy is opened;
- hourly payment reconciliation retries.

A fee refund of zero counts as zero only after Stripe was actually read.

#### Dashboard refunds (SOP)

When refunding a destination-charge tip in the Stripe Dashboard, always tick **Reverse transfer** *and* **Refund application fee**. CareTip detects each omission separately and **never corrects either automatically**:

| Omission | Effect | Discrepancy |
|---|---|---|
| No transfer reversal | The connected account keeps money the platform paid back | `refund_without_transfer_reversal` (alerting) |
| No application-fee refund | CareTip keeps its fee; the connected account bears the whole refund | `application_fee_not_refunded` (non-alerting) |

Full SOP: [`docs/ops/payment-recovery-runbook.md`](payment-recovery-runbook.md).

#### Released platform-hold tips — administrator approval

A refund **never reverses a transfer**. When a refund reduces the share of a tip whose transfer was already released, CareTip opens a `platform_hold_refund_reversal_required` request for the amount the employee now holds beyond their entitlement.

The amount is computed from the ledger: refund reversals are counted separately from dispute recoveries. A platform admin approves or rejects the request in **Revenue → Payment discrepancies**.

- **Approve** requires a confirmation and a written reason. It then:
  - re-reads the Transfer from Stripe (id, destination, currency, unreversed amount);
  - refuses if Stripe shows reversals CareTip has not recorded — except CareTip's own reversal for the same target after a crash, which is adopted rather than repeated;
  - reverses with the idempotency key `emp_tip_refund_reversal:<payable>:<target>`;
  - records the amount, the Stripe reversal id, the actor and the outcome.
- **Reject** requires a reason and moves nothing. The request reopens only if a later refund increases the amount.

Every attempt, including refused and failed ones, is recorded in `payment_discrepancy_actions` and the audit log. One action runs per request at a time, across instances.

#### Historical assessment (read-only)

`npm run assess:partial-refunds` (from `backend/`; optional `-- --json=report.json` writes a local file) compares existing allocations with the policy.

- **Per tip:** classified as `already_correct`, `confirmed_difference`, `incomplete_evidence` or `manual_review`.
- **Totals:** by currency, business and employee.
- **No write capability:** all database reads run inside one `SET TRANSACTION READ ONLY` transaction, and Stripe is only read.

Historical rows are **not** rewritten automatically. The one exception: a new refund event for a tip recomputes that tip's cumulative split under the policy.

Correcting history is a separate operation. It needs a reviewed assessment, a written execution plan and the owner's explicit approval; no backfill tool exists in this repository.

#### Stripe processing fees

Stripe's own processing fee is a separate platform expense. It is never part of the application fee and never assumed to be refunded. **Whether Stripe returns any processing fee on refunds for CareTip's account is still to be confirmed against its actual pricing.** The allocation does not depend on the answer.

#### Tests and invariants

- **Tests:** `node scripts/safe-test.mjs test:partial-refund-allocation` from `backend/`, against a disposable loopback database, with Stripe mocked. It covers:
  - the math, including round-half-even, the 1-cent sequence and a 4,000-case property test;
  - destination refunds (Stripe rounding up and down, fee not refunded, unavailable or delayed evidence, duplicates, out-of-order and concurrent events);
  - platform hold, held and released;
  - approval, rejection, concurrency, Stripe failure, crash adoption and authorisation;
  - business distribution and reporting;
  - the read-only assessment.

  Related suites: `test:refund-transfer-reversal`, `test:payment-integrity-refunds`, `test:stripe-webhook-endpoints`, `test:financial-multi-instance-concurrency`, `test:payment-recovery`, `test:employee-tip-dispute-lifecycle`, `test:stripe-dispute-lifecycle`.
- **Invariants to preserve:**
  - integer cents only;
  - shares never exceed the original payable or fee;
  - full refund = exact payable and fee;
  - destination fee shares come from Stripe;
  - no code path reverses a transfer because a refund arrived;
  - the historical assessment stays read-only.
- **Files:**
  - `backend/src/services/finance/refundAllocation.ts` (pure math);
  - `employeeTipPayable.service.ts` (`syncEmployeePayableRefundTotal`);
  - `finance/tipRefunds.service.ts` (Stripe evidence, re-sync);
  - `finance/platformHoldRefundReversal.service.ts`;
  - `employeeTipRelease.service.ts` (`createApprovedRefundTransferReversal`);
  - `payments/paymentRecovery.service.ts`;
  - `finance/partialRefundHistoricalAssessment.service.ts`.
- **Migration:** `20261129120000_partial_refund_allocation` (additive).
