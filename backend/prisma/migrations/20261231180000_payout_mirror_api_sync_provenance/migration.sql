-- R11 (2026-12-31): payout history served from the webhook mirror.
-- last_api_sync_at: when a live Stripe read last confirmed the row. Kept apart from
-- last_stripe_event_* so an API sync no longer overwrites genuine webhook provenance or makes an
-- older webhook look stale.
-- destination_last4: last four of the payout destination from an expanded live read (employee
-- history showed it from the live list; webhooks never carry it).
-- Nullable columns without defaults: metadata-only in PostgreSQL (no rewrite, brief lock). No new index.
ALTER TABLE "stripe_connect_payouts"
  ADD COLUMN IF NOT EXISTS "last_api_sync_at" TIMESTAMP(3);
ALTER TABLE "employee_stripe_payouts"
  ADD COLUMN IF NOT EXISTS "last_api_sync_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "destination_last4" VARCHAR(4);
