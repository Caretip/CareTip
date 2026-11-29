# Partial refund accounting — policy proposal (for owner approval)

**Status:** APPROVED 2026-11-29 and IMPLEMENTED (uncommitted, not deployed). Verified with mocked Stripe on a disposable database. One item is still open: Stripe processing-fee refund treatment (decision 2, §8).

The original proposal (2026-11-28, audit P2-1) is kept below unchanged as decision history. **§2 describes the behaviour *before* this policy.** The approved decisions and what was implemented are in §8. All amounts are integer euro cents unless shown as €.

---

## 1. What CareTip charges today (the inputs)

- **Guest pays:** the tip amount (gross).
- **CareTip application fee** (`backend/src/config/fees.ts`): `floor(10% × gross) + 49 c`.
- **Employee/business payable:** gross − fee.
- **Worked example used throughout:** a **€10.00** tip has fee **149 c** and payable **851 c**. Then the guest gets a **€5.00** partial refund.

Stripe's own processing fee is not part of the CareTip fee. Tips are destination charges without `on_behalf_of`, so the platform pays Stripe's fee out of its application fee.

**Needs confirmation from your Stripe pricing.** I am not inventing a number here:
- the exact processing fee;
- whether Stripe returns any part of that fee on a refund. For EEA card payments Stripe normally does not return its fee on refunds.

## 2. How the three tip models actually move money

### A. Destination charge to the employee or business (`destination_employee`, `destination_business`)

```
Guest ── 1000 ──▶ Platform charge ── transfer 1000 ──▶ Connected account
                         ◀── application fee 149 ──────────┘      (connected nets 851)
Platform pays Stripe's processing fee from the 149.
```

What Stripe does on a **€5 refund**, with the flags CareTip uses for its own refunds (`reverse_transfer: true`, `refund_application_fee: true`):

| Stripe object | Effect |
|---|---|
| Refund | Guest gets 500 back. |
| Transfer reversal | `reverse_transfer` reverses the transfer proportionally to its amount. CareTip transfers the full charge, so 500 comes back from the connected account. |
| Application fee refund | `refund_application_fee` returns the fee proportionally: 149 × 500/1000 = 74.5. Stripe decides the rounding; CareTip must **read** the actual `application_fee` refund amount, never compute it. |
| Net, connected account | −500 + 74.5 ≈ **−425.5** (left with ≈ 425.5 of 851) |
| Net, platform | −74.5 of its fee, and keeps paying Stripe's processing fee on the original charge |

A **Dashboard refund** can be made with either flag unticked:

- Without `reverse_transfer`, the platform pays the whole 500 and the connected account keeps 851. This is the P1-2 discrepancy, already detected.
- Without `refund_application_fee`, the platform keeps its 149 and the connected account bears the full 500.

**What the CareTip ledger records today:** `employee_tip_payables.refunded_cents = 500`. So the employee/business share is shown as 851 − 500 = **351**, while Stripe actually left **≈ 425.5**.

### B. Platform hold (`platform_hold`)

```
Guest ── 1000 ──▶ Platform (holds it) ── later transfer 851 ──▶ Employee account
```

- **Today, tip still held (not released):** the remaining payable drops by 500, so the employee will get 351 instead of 851. CareTip keeps its full 149 fee.
- **Today, tip already released (851 transferred):** CareTip **automatically reverses 500** of the employee's transfer (`maybeReversePlatformHoldTransfer`). The employee keeps 351 and CareTip keeps its full 149.

In both cases the employee bears 100 % of the partial refund. Stripe is not involved in that split.

### C. Business distribution

These tips are destination charges to the business account (model A). The business then distributes the employee's share off-platform. Today the distribution obligation also falls by the full 500.

## 3. Options

| | **Option 1 — Proportional (recommended)** | Option 2 — Employee first (status quo) | Option 3 — CareTip fee first |
|---|---|---|---|
| Rule | The refund is split in the same ratio as the original split: employee/business share = payable / gross, CareTip share = fee / gross | Employee/business bears the whole refund until their share is used up; CareTip keeps its fee | CareTip gives back its fee first; the employee/business bears only the rest |
| €10 tip, €5 refund: employee/business | −425.5 → **425 or 426** left (see §4) | −500 → **351** left | −351 → **500** left |
| €10 tip, €5 refund: CareTip fee | −74.5 → **74 or 75** kept | **149** kept | **0** kept (refund 149) |
| Matches what Stripe does for destination charges (with `refund_application_fee`)? | **Yes** — ledger = Stripe | No (ledger off by ≈ 74.5 c) | No (Stripe returns only ≈ 74.5 of the fee) |
| Fair to the employee | Yes: a partial refund is a partial tip | No: they pay for CareTip's fee | Most generous |
| Full refund (€10) | Employee −851, fee −149 (identical in all options) | same | same |

**Recommendation: Option 1.** It is the only option where CareTip's ledger can always equal Stripe's objects for destination charges. It is also what "refund part of the tip" means to a guest and an employee.

## 4. Rounding and precision (Option 1)

- **Integer cents only**, as today.
- **Destination charges:** take the numbers from Stripe and never recompute them. The employee/business share of a refund is `refund.amount − (application fee refunded for that refund)`, read from the Charge's `application_fee` refunds. If the fee was not refunded (Dashboard refund without the flag), the share is the full refund amount. A non-alerting discrepancy `application_fee_not_refunded` is recorded so an administrator can see it.
- **Platform hold** (CareTip computes, because Stripe has no fee object): use **cumulative** rounding so repeated partial refunds can never drift.

  ```
  employeeRefundedTotal = round_half_even(totalSucceededRefunds × payable / gross)
  delta for this refund = employeeRefundedTotal(now) − employeeRefundedTotal(before)
  feeRefundedTotal      = totalSucceededRefunds − employeeRefundedTotal
  ```

  The same formula then handles a full refund, any number of partial refunds, refunds in any order, and replays. A full refund always gives exactly payable and fee; the totals never exceed them.

- **Example (€10 tip, payable 851):**

  | Step | Calculation | Employee share of the refund | CareTip fee refund |
  |---|---|---|---|
  | One €5 refund | 500 × 851/1000 = 425.5 | 426 (round-half-even) | 74 |
  | Then a second refund of €2.50 | 750 × 851/1000 = 638.25 → 638; delta 638 − 426 | 212 | 38 |
  | Then the remaining €2.50 (fully refunded) | Exactly 851 | 213 | 37 |

## 5. Effect on each figure

| Figure | Today | Option 1 |
|---|---|---|
| Employee earnings / "Paid to you" | payable − gross refunds | payable − employee share of refunds |
| Business distribution obligation | payable − gross refunds | payable − employee share of refunds |
| Business "Total tips" (gross, net) | Net = gross − refunds (guest view, unchanged) | unchanged |
| CareTip fee revenue (admin) | fee unchanged after refunds | fee − fee share of refunds |
| Platform-hold reversal amount after release | gross refund amount | employee share only |
| Stripe processing fee | Platform cost; not refunded | unchanged (pending your Stripe confirmation in §1) |

## 6. Implementation outline (only after approval)

1. Add an additive column `employee_tip_payables.fee_refunded_cents`. `refunded_cents` keeps its meaning: the payable share refunded. One migration, tested on a throwaway DB only.
2. **Destination charges:** in the refund webhook, re-read the Charge with `application_fee.refunds`. This is the same authoritative read pattern as P1-2. Store the employee share and the fee share from Stripe's numbers.
3. **Platform hold:** compute the cumulative split as in §4, under the existing payable row lock.
4. **Released platform-hold tips:** reverse the employee share only. This changes an existing automatic reversal; see decision 3.
5. **Backfill:** a read-only scan first that reports how existing partial refunds would change. Writing the corrected splits is a separate, owner-approved run.
6. **Tests:** single and repeated partial refunds; full after partial; out-of-order and replayed events; rounding at 1 c, 0.5 c and odd amounts; Dashboard refund without the fee flag; held and released platform-hold tips; business-distribution obligation.

## 7. Decisions needed from you

1. **Allocation rule:** Option 1 (proportional, recommended), 2 (status quo) or 3.
2. **Stripe processing fee:** confirm your account's refund behaviour (§1). It stays a platform cost under every option.
3. **Released platform-hold tips:** CareTip currently reverses the employee's transfer automatically on a refund. That is existing approved behaviour, but it conflicts with this sprint's "never automatically reverse transfers" rule. Choose:
   - **(a)** keep automatic, but only the employee share (Option 1); or
   - **(b)** detect and flag, with an administrator approving each reversal.
4. **Dashboard refunds without "Refund application fee":** treat the fee as CareTip's to keep (employee bears the full refund) and only flag it, or ask staff to always tick it (SOP). Recommended: SOP plus a non-alerting flag.
5. **Backfill:** whether historical partial refunds should be re-split, or only refunds from the approval date onward.

## 8. Approved decisions (owner, 2026-11-29) and implementation

| # | Decision | Implemented as |
|---|---|---|
| 1 | **Option 1 — proportional** | `backend/src/services/finance/refundAllocation.ts`:<br>• destination charges use Stripe's `ApplicationFee.amount_refunded` (cumulative);<br>• platform hold uses cumulative round-half-even with exact BigInt arithmetic.<br>Applied under the payable row lock in `syncEmployeePayableRefundTotal`. |
| 2 | Stripe processing fees: **not confirmed** | Kept out of the application-fee calculation. Never assumed refunded. The allocation does not depend on it. **Open owner action:** confirm the refund treatment against CareTip's Stripe pricing. |
| 3 | **(b)** released platform-hold tips need administrator approval | Automatic refund-triggered reversal removed (`maybeReversePlatformHoldTransfer` deleted). Instead:<br>• a `platform_hold_refund_reversal_required` request;<br>• the `approve_reversal` action (confirmation + reason) and the `reject_reversal` action (reason);<br>• `createApprovedRefundTransferReversal` re-reads the Transfer and uses an idempotent key, adopts CareTip's own reversal after a crash, and refuses unknown Stripe reversals;<br>• full audit trail in `payment_discrepancy_actions` + `audit_logs`. |
| 4 | **SOP + non-alerting discrepancy** | `application_fee_not_refunded` (non-alerting): the payable bears the whole refund, CareTip keeps its fee, nothing is corrected automatically. It is distinct from `refund_without_transfer_reversal`. SOP in `docs/ops/payment-recovery-runbook.md`. |
| 5 | **Read-only assessment first** | `npm run assess:partial-refunds`. One `SET TRANSACTION READ ONLY` database transaction plus Stripe reads only. No backfill tool was created. |

### Worked results (from `test:partial-refund-allocation`)

| Case | Payable share | Fee share |
|---|---|---|
| €10 / €5 (platform hold) | 426 | 74 |
| … then +€2.50 | 638 (+212) | 112 (+38) |
| … then +€2.50 | 851 (+213) | 149 (+37) |
| €10 / €5 destination, Stripe fee refund 74 | 426 | 74 |
| €10 / €5 destination, Stripe fee refund 75 | 425 | 75 |
| €10 / €5 destination, fee not refunded | 500 | 0 |
| Full refund (any gross) | exactly payable | exactly fee |

### Historical rows

- Existing payables keep `fee_refunded_cents = 0` and `refund_allocation_status = NULL` (legacy, never computed). Nothing is backfilled.
- A **new** refund event on a tip recomputes that tip's cumulative split under the policy, because otherwise one tip would mix two rules.
- Correcting history beyond that is a separate operation. It requires:
  1. the read-only assessment report, reviewed;
  2. a written execution plan (scope, rollback, communications to affected businesses and employees);
  3. explicit owner approval.

  No such tool exists yet. If one is built, it must be disabled by default and separate from the assessment.

## 9. Independent review remediation (2026-11-29, uncommitted)

An independent read-only review on 2026-11-29 approved the implementation with conditions. Its findings were remediated the same day. Full evidence is in `docs/finance/FINANCIAL_REVIEW_REMEDIATION_REPORT.md` (a local file). None of this changes the approved policy in §8.

| Finding | What changed | Status |
|---|---|---|
| M1 — approval not bound to the reviewed amount | The admin approval carries `approvedAmountCents`, the amount shown on screen. If the ledger now requires a different amount, the approval is refused (`APPROVAL_STALE`, HTTP 409) and nothing reaches Stripe. The reversal never exceeds the approved amount. | Implemented and tested |
| M2 — idempotency key reused after a definite refusal | Key `emp_tip_refund_reversal:<payable>:<target>[:rN]`, where N is the number of recorded *definite* refusals (4xx other than 409). Uncertain failures keep the key, and a reversal Stripe already made is adopted. Approvals stop after 5 refusals (`REVERSAL_RETRY_LIMIT`). | Implemented and tested |
| M3 — unverified split still distributable | A per-tip distribution hold of `min(payable − lost disputes, succeeded refunds) − refundedCents`. It is derived, not stored, so it ends when Stripe verifies the split, and it never causes a correction or reversal. | Implemented and tested |
| L1 — this file was git-ignored | `.gitignore` now un-ignores exactly this file | Done |
| L2–L10 | See the report | — |

**Unchanged and still owner decisions:**
- Stripe processing-fee refund treatment is **not confirmed**.
- No historical backfill exists or was run.
- Production migrations have **not** been applied.

### Migration notes (review L8)

`npm start` runs `prisma migrate deploy` before the API starts. If a migration fails, the error is logged and **the API starts anyway**. Deploying therefore applies all five migrations below to production; back up first and read the deploy log.

| Migration | Purpose | Existing data | Locking |
|---|---|---|---|
| `20261128120000_refund_transfer_reversal_check` | 5 nullable columns on `tip_refunds`, plus an index on the check status | Unchanged (NULL) | ADD COLUMN without a default is catalog-only. `CREATE INDEX` without `CONCURRENTLY` blocks writes to `tip_refunds` while it builds |
| `20261128130000_payment_discrepancy_recovery` | 4 nullable columns on `payment_discrepancies`; new table `payment_discrepancy_actions` with 2 indexes | Unchanged | Brief catalog locks only |
| `20261128140000_employee_payout_history_restrict` | 3 payout-history foreign keys changed from CASCADE to RESTRICT | Unchanged | Each `ADD CONSTRAINT … FOREIGN KEY` validates every row and holds `SHARE ROW EXCLUSIVE` on both tables, blocking writes for the scan. **Behaviour change:** hard-deleting an employee who has payout history now fails |
| `20261128150000_tip_recorded_at` | Nullable `tips.recorded_at`, defaulting to now for new rows | Existing rows stay NULL (nothing invented) | Catalog-only |
| `20261129120000_partial_refund_allocation` | `fee_refunded_cents INTEGER NOT NULL DEFAULT 0`, 2 nullable columns, a non-negative CHECK, a status index | Existing rows get fee 0 and status NULL ("legacy") | The NOT NULL DEFAULT is catalog-only on PostgreSQL ≥ 11. The CHECK is validated with a full scan under `ACCESS EXCLUSIVE`; the index blocks writes while it builds |

All five were applied only to disposable loopback databases. `prisma validate` passes, and `prisma migrate diff` shows no drift for these tables.
