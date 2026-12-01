-- Transactional webhook dedup uses telegram_updates, not the order/event version.
-- Preserve the original unique key for every non-reply event.
CREATE UNIQUE INDEX outbox_non_reply_event_version
  ON outbox_events(entity_id,entity_version,event_type,recipient_id)
  WHERE left(event_type,10)<>'BOT_REPLY_';
ALTER TABLE outbox_events DROP CONSTRAINT outbox_events_entity_id_entity_version_event_type_recipient_key;

CREATE TABLE telegram_command_cooldowns (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  command text NOT NULL CHECK (command IN ('help','orders','support','notifications')),
  accepted_at timestamptz NOT NULL,
  PRIMARY KEY (user_id,command)
);
