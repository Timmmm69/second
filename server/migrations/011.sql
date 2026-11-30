ALTER TABLE users
  ADD COLUMN bot_channel text NOT NULL DEFAULT 'unknown' CHECK (bot_channel IN ('unknown', 'available', 'blocked')),
  ADD COLUMN bot_channel_update_id bigint,
  ADD COLUMN bot_channel_observed_at timestamptz,
  ADD COLUMN bot_started_at timestamptz,
  ADD COLUMN bot_last_start_at timestamptz,
  ADD COLUMN bot_last_auto_reply_at timestamptz,
  ADD COLUMN bot_preference_at timestamptz;

ALTER TABLE outbox_events ADD COLUMN business_key text, ADD COLUMN telegram_message_id bigint;
CREATE UNIQUE INDEX outbox_business_key ON outbox_events(recipient_id, business_key)
  WHERE business_key IS NOT NULL AND state <> 'SKIPPED';
CREATE INDEX outbox_order_event ON outbox_events(entity_id, event_type, recipient_id);
