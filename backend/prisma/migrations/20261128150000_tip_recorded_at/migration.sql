-- Audit P3-2: tips.created_at becomes Stripe's payment time; recorded_at keeps when CareTip wrote the
-- row (webhook receipt / verified repair). Existing rows keep recorded_at NULL on purpose: adding the
-- column with a default would stamp every historical tip with the migration time, which is false
-- evidence. The default applies to new rows only. No existing value is changed.
ALTER TABLE "tips" ADD COLUMN "recorded_at" TIMESTAMP(3);
ALTER TABLE "tips" ALTER COLUMN "recorded_at" SET DEFAULT CURRENT_TIMESTAMP;
