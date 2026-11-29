# Payment discrepancies and recovery

Platform admin → **Revenue → Payment discrepancies** (`/platform-admin/revenue/payment-discrepancies`).
The page lists every discrepancy, oldest open problems first, with no age limit. It also shows scheduled-job health and the recovery actions.

Discrepancies come from two sources:
- webhooks: refund transfer-reversal checks and refund operations;
- the hourly `payment-reconciliation` job.

Each problem has exactly one row, identified by `workflow:kind:subject`. Repeat sightings update `occurrences` and `last_seen_at` and never create a second row.

## What happens automatically, and what never does

| Automatic (no money moves) | Never automatic |
|---|---|
| Re-reading Stripe to verify a finding (hourly; open findings of any age, bounded) | Reversing a transfer |
| Resolving a discrepancy once Stripe and the ledger agree again | Creating or retrying a payout |
| Recording refund transfer-reversal evidence on `tip_refunds` | Refunding a guest, except refunds CareTip already decided on (ineligible tip, duplicate QR payment), retried by `payment-refund-operations-tick` |
| Counting sightings of a known problem | Writing a missing tip or changing ledger amounts from reconciliation (`PAYMENT_RECONCILIATION_REPAIR` stays off) |

## Administrator actions

Every attempt is recorded in `payment_discrepancy_actions` and the audit log (`payment_discrepancy.<action>`), including rejected and failed ones. Each record holds the actor, reason, resolution and outcome. Only one action runs per discrepancy at a time, on any number of instances.

| Action | Available for | Effect | Requirements |
|---|---|---|---|
| **Re-check with Stripe** | Findings with a Checkout Session, a refund id or a payable | Read-only. Resolves the finding only if Stripe and the ledger now agree. For a payable it re-reads the application fee and recomputes the refund split. | — |
| **Approve reversal** | `platform_hold_refund_reversal_required` | The **only** refund-related transfer reversal. It re-reads the Transfer from Stripe and reverses the employee's refund share with an idempotent key. It refuses if Stripe shows reversals CareTip has not recorded. The approval carries the amount on screen (`approvedAmountCents`). If the requirement changed since then, it is refused (`APPROVAL_STALE`, HTTP 409) and nothing reaches Stripe. | Confirmation checkbox, a reason of at least 10 characters, and the reviewed amount |
| **Reject reversal** | `platform_hold_refund_reversal_required` | Moves nothing; the employee keeps the amount. The request reopens only if a later refund increases it. | A reason of at least 10 characters |
| **Approve and run repair** | `tip_missing`, `tip_refund_mismatch`, `paid_session_pending_order`, `order_refund_mismatch` | Re-runs the same verified webhook handler, for this one subject only. The screen states the financial effect before you confirm. | Confirmation checkbox, plus a reason of at least 10 characters |
| **Record resolution** | Open findings | Records your decision and moves no money. A finding you resolve is not reopened by later automatic sightings; they are still counted. | A resolution code, plus a reason of at least 10 characters |

Resolution codes:
- **`corrected_in_stripe`** — CareTip re-verifies with Stripe and resolves only if Stripe confirms the fix. Your statement is not taken on trust.
- **`loss_accepted`**
- **`not_an_issue`**
- **`handled_outside_caretip`**

### Dashboard refund without transfer reversal (`refund_without_transfer_reversal`)

This finding means a Stripe Dashboard refund on a direct-to-employee or direct-to-business tip was paid from the CareTip platform balance, while the connected account kept the money. CareTip will not reverse the transfer itself.

1. Open the refund in the Stripe Dashboard. Decide whether to reverse the transfer, and confirm any legal basis (see the dispute-recovery notes).
2. If you reverse it in Stripe, record **Corrected in Stripe**. CareTip reads the refund back and resolves the finding once the reversal is visible.
3. If CareTip absorbs the loss, record **Loss accepted** with the reason. The evidence on `tip_refunds` is kept (`transfer_reversal_check_status = admin_resolved`).

## SOP: refunding a tip in the Stripe Dashboard

Tips are non-refundable. Refunds are goodwill exceptions, for example a mistyped amount, made by named staff only.

1. **Locate the payment.** Find it by the tip's PaymentIntent id (`pi_…`, shown in the admin transactions list) or its receipt number.
2. **Confirm the refund amount.** For a typo, refund only the difference (a partial refund).
3. For a destination-charge tip (it has a transfer to a connected account), tick **Reverse transfer**.
4. Also tick **Refund application fee**.
5. **Review the amounts** Stripe shows: the refund, the transfer reversal and the application-fee refund.
6. **Submit.**
7. **Confirm the resulting objects in Stripe:** a refund that has succeeded, a transfer reversal, and an application-fee refund.
8. **Within about an hour, check Revenue → Payment discrepancies.** Nothing new should appear for this tip. If something does, follow the matching section below.

Each flag that is missed gives a different discrepancy. CareTip never corrects either one itself:

| Missed flag | What happened | Discrepancy | Alerting |
|---|---|---|---|
| Reverse transfer | The platform paid the guest; the connected account kept the money | `refund_without_transfer_reversal` (subject `refund:<id>`) | Yes |
| Refund application fee | CareTip kept its fee; the connected account bore the whole refund | `application_fee_not_refunded` (subject `payable:<id>`) | No |
| Refund application fee, on one of several refunds | Stripe refunded part of CareTip's fee, clearly less than the proportional share. The tolerance is 1 cent per refund for Stripe's own rounding | `application_fee_partially_refunded` (subject `payable:<id>`) | No |

**How CareTip splits a refund** (partial-refund policy; full rules in `docs/ops/STRIPE_OPERATIONS_RUNBOOK.md` Part B, "Partial Refund Accounting and Stripe Financial Allocation"): proportionally between the payable and CareTip's fee. For destination charges it uses Stripe's actual application-fee refund. If Stripe can't be read, the split is not invented: the payable is marked `refund_allocation_unverified` (non-alerting) and reconciliation retries. While unverified, a business-distribution tip's worst-case refund share is withheld from distribution, per tip. The hold is derived, not stored, so it ends by itself once Stripe verifies the split.

### Released platform-hold tip refunded (`platform_hold_refund_reversal_required`)

**Retries and idempotency (since 2026-11-29):**
- The Stripe key is `emp_tip_refund_reversal:<payable>:<target>`, extended with `:rN` after N recorded *definite* refusals (4xx other than 409) for that target. Stripe replays a stored refusal for 24 hours under its key; a rotated key avoids that.
- An *uncertain* failure (timeout, network error, 5xx, 409) keeps the same key. The retry first re-reads the transfer and adopts CareTip's own reversal if Stripe already made it.
- After 5 definite refusals for the same target, approvals are refused (`REVERSAL_RETRY_LIMIT`) until someone investigates.
- The action is re-checked once the per-request lease is held. A second click that arrives after the first approval finished is refused (`ALREADY_RESOLVED`) rather than reported as a success.
- Action outcomes are `succeeded`, `partial` (money moved but less than approved), `no_change`, `rejected` (refused before Stripe was called) or `failed` (Stripe error, classified `definite` or `uncertain`).

The employee was already paid and now holds more than their share. Review the evidence (required amount, refund shares, transfer, earlier reversals), then choose one:

- **Approve reversal:** CareTip reverses exactly the employee's refund share.
- **Reject reversal:** the employee keeps it, for example as goodwill.

A refund never reverses a transfer by itself.

## Historical scan

Run this once after deploying, to find past Dashboard refunds that were never reversed. It is read-only by default:

```
cd backend
npm run scan:refund-transfer-reversals                # Stripe refunds.retrieve + DB reads only
npm run scan:refund-transfer-reversals -- --record    # also writes evidence and opens discrepancies
```

The output shows counts, cents and id suffixes only.

**Check `DATABASE_URL` and the Stripe key mode before running.** The script reports the key mode (test/live) on its first line. Run it with the environment you intend; it never moves money.

## Job health

The **Scheduled job health** panel reads the `internal_job.run` audit rows that every authorised job call writes (`GET /api/platform/internal-jobs/health`).

| Status | Meaning |
|---|---|
| **Overdue** | No success within 3× the expected interval. |
| **Failing** | The latest run errored after the last success. |
| **Not running** | No authorised run in 8 days. The job is not scheduled, or its `CRON_SECRET` is wrong; unauthorised calls are not audited. |

For financial jobs, the web service alerts in Sentry once per job per UTC day while the job is unhealthy. This runs in production by default and can be switched with `JOB_HEALTH_WATCHDOG_ENABLED=true|false`.

`scheduled-bank-payout-tick` is shown in the panel but never alerts, because its run state is an owner decision.
