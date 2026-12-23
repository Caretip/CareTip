-- Last automatic/admin "connect Stripe" reminder sent to the venue manager (inbox + push). Nullable, no default: metadata-only change.
ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "stripe_connect_reminder_sent_at" TIMESTAMP(3);
