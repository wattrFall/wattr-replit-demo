-- Messaging: a facility channel, threads attached to records (incidents,
-- actions, handovers), direct messages and groups. Staff reach each other by
-- facility grant; customers' contacts and vendors join one conversation at a
-- time as guests, by invitation. Message bodies are encrypted by the
-- application (AES-256-GCM) before they reach this database.

CREATE TABLE IF NOT EXISTS conversations (
  id uuid PRIMARY KEY,
  facility_id text NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('CHANNEL','RECORD','DIRECT','GROUP')),
  title text CHECK (title IS NULL OR char_length(title) BETWEEN 1 AND 120),
  record_kind text CHECK (record_kind IN ('INCIDENT','ACTION','HANDOVER')),
  record_id text CHECK (record_id IS NULL OR record_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  -- Sorted pair of user ids, so two people share one direct conversation.
  direct_key text,
  created_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_message_at timestamptz,
  CHECK ((kind = 'RECORD') = (record_kind IS NOT NULL AND record_id IS NOT NULL)),
  CHECK ((kind = 'DIRECT') = (direct_key IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS conversations_one_channel_idx
  ON conversations (facility_id) WHERE kind = 'CHANNEL';
CREATE UNIQUE INDEX IF NOT EXISTS conversations_record_idx
  ON conversations (facility_id, record_kind, record_id) WHERE kind = 'RECORD';
CREATE UNIQUE INDEX IF NOT EXISTS conversations_direct_idx
  ON conversations (facility_id, direct_key) WHERE kind = 'DIRECT';
CREATE INDEX IF NOT EXISTS conversations_facility_recent_idx
  ON conversations (facility_id, last_message_at DESC NULLS LAST);

-- Explicit membership. Direct and group conversations, and every guest, need
-- a row. Staff reach the channel and record threads through their facility
-- grant; a row then only holds their read position.
CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  member_kind text NOT NULL CHECK (member_kind IN ('STAFF','GUEST')),
  -- What other members see for a guest, for example "Ahmed R., CoolFlow OEM".
  display_label text CHECK (display_label IS NULL OR char_length(display_label) BETWEEN 1 AND 80),
  added_by text REFERENCES users(id) ON DELETE SET NULL,
  added_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  last_read_at timestamptz,
  PRIMARY KEY (conversation_id, user_id),
  CHECK (member_kind = 'STAFF' OR display_label IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS conversation_members_user_idx
  ON conversation_members (user_id) WHERE removed_at IS NULL;

CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
  author_user_id text NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  -- AES-256-GCM over the body, bound to this message and conversation.
  body_ciphertext bytea NOT NULL,
  body_iv bytea NOT NULL CHECK (octet_length(body_iv) = 12),
  body_tag bytea NOT NULL CHECK (octet_length(body_tag) = 16),
  key_id text NOT NULL CHECK (key_id ~ '^[a-f0-9]{16}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messages_conversation_created_idx
  ON messages (conversation_id, created_at, id);

CREATE TABLE IF NOT EXISTS conversation_invites (
  id uuid PRIMARY KEY,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  guest_label text NOT NULL CHECK (char_length(guest_label) BETWEEN 1 AND 80),
  created_by text NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_by text REFERENCES users(id) ON DELETE SET NULL,
  used_at timestamptz,
  revoked_at timestamptz
);

-- Who changed who could read what. Append-only.
CREATE TABLE IF NOT EXISTS messaging_audit_records (
  id bigserial PRIMARY KEY,
  facility_id text NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  actor_user_id text NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  action text NOT NULL CHECK (action IN (
    'CONVERSATION_CREATED','MEMBER_ADDED','GUEST_INVITED','GUEST_JOINED','GUEST_REMOVED','INVITE_REVOKED'
  )),
  target_user_id text REFERENCES users(id) ON DELETE SET NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messaging_audit_facility_idx
  ON messaging_audit_records (facility_id, created_at DESC);

CREATE OR REPLACE FUNCTION reject_messaging_history_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'message history records are immutable';
END;
$$;

DROP TRIGGER IF EXISTS messages_immutable ON messages;
CREATE TRIGGER messages_immutable
BEFORE UPDATE OR DELETE ON messages
FOR EACH ROW EXECUTE FUNCTION reject_messaging_history_mutation();
DROP TRIGGER IF EXISTS messages_no_truncate ON messages;
CREATE TRIGGER messages_no_truncate
BEFORE TRUNCATE ON messages
FOR EACH STATEMENT EXECUTE FUNCTION reject_messaging_history_mutation();

DROP TRIGGER IF EXISTS messaging_audit_immutable ON messaging_audit_records;
CREATE TRIGGER messaging_audit_immutable
BEFORE UPDATE OR DELETE ON messaging_audit_records
FOR EACH ROW EXECUTE FUNCTION reject_messaging_history_mutation();
DROP TRIGGER IF EXISTS messaging_audit_no_truncate ON messaging_audit_records;
CREATE TRIGGER messaging_audit_no_truncate
BEFORE TRUNCATE ON messaging_audit_records
FOR EACH STATEMENT EXECUTE FUNCTION reject_messaging_history_mutation();
