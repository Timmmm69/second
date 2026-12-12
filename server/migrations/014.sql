-- One shop per installation. A new generation fences off in-flight downloads.
CREATE TABLE telegram_source (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  chat_id bigint,
  title text,
  connected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  owner_id uuid REFERENCES users(id)
);
INSERT INTO telegram_source DEFAULT VALUES;

-- Keep the source key even after deletion of a draft. Erase the payload on completion.
CREATE TABLE telegram_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_id bigint NOT NULL,
  source_key text NOT NULL,
  generation uuid NOT NULL,
  message_id bigint NOT NULL,
  username text,
  parts jsonb NOT NULL DEFAULT '[]',
  incomplete boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 0,
  lease uuid,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','done','skipped','failed','cancelled')),
  item_id uuid UNIQUE REFERENCES items(id) ON DELETE SET NULL,
  UNIQUE(chat_id, source_key)
);
CREATE INDEX telegram_imports_due ON telegram_imports(due_at) WHERE state='pending';
