-- Tickets: one operations workflow, shaped by how colocation sites run it
-- (trouble tickets by severity, remote hands, interconnection), not a general
-- project tracker. A ticket can be raised from a message, keeps a link to it,
-- and gets its own discussion thread. Descriptions and notes are encrypted by
-- the application, like messages; titles stay readable for lists and the bot.

CREATE SEQUENCE IF NOT EXISTS ticket_number_seq;

CREATE TABLE IF NOT EXISTS tickets (
  id uuid PRIMARY KEY,
  number bigint NOT NULL UNIQUE DEFAULT nextval('ticket_number_seq'),
  facility_id text NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('TROUBLE','REMOTE_HANDS','INTERCONNECTION')),
  -- Trouble tickets carry a severity, 1 the most urgent.
  severity smallint CHECK (severity BETWEEN 1 AND 3),
  status text NOT NULL DEFAULT 'NEW'
    CHECK (status IN ('NEW','IN_PROGRESS','WAITING_ON_CUSTOMER','RESOLVED','CLOSED','CANCELLED')),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 160),
  -- AES-256-GCM over the description, bound to this ticket.
  description_ciphertext bytea NOT NULL,
  description_iv bytea NOT NULL CHECK (octet_length(description_iv) = 12),
  description_tag bytea NOT NULL CHECK (octet_length(description_tag) = 16),
  key_id text NOT NULL CHECK (key_id ~ '^[a-f0-9]{16}$'),
  -- Who asked. A guest requester is shown by the label staff gave them.
  requester_kind text NOT NULL CHECK (requester_kind IN ('STAFF','GUEST')),
  requester_user_id text REFERENCES users(id) ON DELETE SET NULL,
  requester_label text NOT NULL CHECK (char_length(requester_label) BETWEEN 1 AND 80),
  owner_user_id text REFERENCES users(id) ON DELETE SET NULL,
  asset_id text CHECK (asset_id IS NULL OR asset_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  incident_id text REFERENCES incidents(id) ON DELETE SET NULL,
  -- Work on a customer's equipment starts only after the customer agrees.
  needs_customer_permission boolean NOT NULL DEFAULT false,
  permission_recorded_at timestamptz,
  permission_recorded_by text REFERENCES users(id) ON DELETE RESTRICT,
  due_at timestamptz NOT NULL,
  source_message_id uuid REFERENCES messages(id) ON DELETE RESTRICT,
  source_conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  -- Reserved for a ServiceNow or Jira Service Management reference.
  external_ref text CHECK (external_ref IS NULL OR char_length(external_ref) BETWEEN 1 AND 120),
  provenance text NOT NULL DEFAULT 'CURATED' CHECK (provenance IN ('SIMULATED','CURATED')),
  created_by text NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  closed_at timestamptz,
  CHECK ((type = 'TROUBLE') = (severity IS NOT NULL)),
  CHECK ((permission_recorded_at IS NULL) = (permission_recorded_by IS NULL)),
  CHECK (status <> 'IN_PROGRESS' OR NOT needs_customer_permission OR permission_recorded_at IS NOT NULL),
  CHECK ((status IN ('RESOLVED','CLOSED')) = (resolved_at IS NOT NULL)),
  CHECK ((status IN ('CLOSED','CANCELLED')) = (closed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS tickets_facility_status_due_idx ON tickets (facility_id, status, due_at);
CREATE INDEX IF NOT EXISTS tickets_owner_open_idx
  ON tickets (owner_user_id) WHERE status IN ('NEW','IN_PROGRESS','WAITING_ON_CUSTOMER');
CREATE INDEX IF NOT EXISTS tickets_requester_idx ON tickets (requester_user_id);
-- One ticket per message, so the same request is not raised twice.
CREATE UNIQUE INDEX IF NOT EXISTS tickets_source_message_idx ON tickets (source_message_id) WHERE source_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tickets_source_conversation_idx ON tickets (source_conversation_id);

-- Everything that happened to a ticket. Append-only.
CREATE TABLE IF NOT EXISTS ticket_events (
  id uuid PRIMARY KEY,
  ticket_id uuid NOT NULL REFERENCES tickets(id) ON DELETE RESTRICT,
  facility_id text NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
  actor_user_id text NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  actor_kind text NOT NULL DEFAULT 'STAFF' CHECK (actor_kind IN ('STAFF','GUEST')),
  kind text NOT NULL CHECK (kind IN ('CREATED','NOTE','ASSIGNED','STATUS','PERMISSION')),
  from_status text,
  to_status text,
  from_owner_user_id text,
  to_owner_user_id text,
  note_ciphertext bytea,
  note_iv bytea CHECK (note_iv IS NULL OR octet_length(note_iv) = 12),
  note_tag bytea CHECK (note_tag IS NULL OR octet_length(note_tag) = 16),
  key_id text CHECK (key_id IS NULL OR key_id ~ '^[a-f0-9]{16}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((note_ciphertext IS NULL) = (note_iv IS NULL)
     AND (note_iv IS NULL) = (note_tag IS NULL)
     AND (note_tag IS NULL) = (key_id IS NULL))
);
CREATE INDEX IF NOT EXISTS ticket_events_ticket_idx ON ticket_events (ticket_id, created_at);

CREATE OR REPLACE FUNCTION reject_ticket_history_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ticket history records are immutable';
END;
$$;

DROP TRIGGER IF EXISTS ticket_events_immutable ON ticket_events;
CREATE TRIGGER ticket_events_immutable
BEFORE UPDATE OR DELETE ON ticket_events
FOR EACH ROW EXECUTE FUNCTION reject_ticket_history_mutation();
DROP TRIGGER IF EXISTS ticket_events_no_truncate ON ticket_events;
CREATE TRIGGER ticket_events_no_truncate
BEFORE TRUNCATE ON ticket_events
FOR EACH STATEMENT EXECUTE FUNCTION reject_ticket_history_mutation();

-- Every ticket has a discussion thread, and a guest requester can be added
-- to it.
ALTER TABLE conversations DROP CONSTRAINT IF EXISTS conversations_record_kind_check;
ALTER TABLE conversations ADD CONSTRAINT conversations_record_kind_check
  CHECK (record_kind IN ('INCIDENT','ACTION','HANDOVER','TICKET'));
ALTER TABLE messaging_audit_records DROP CONSTRAINT IF EXISTS messaging_audit_records_action_check;
ALTER TABLE messaging_audit_records ADD CONSTRAINT messaging_audit_records_action_check
  CHECK (action IN (
    'CONVERSATION_CREATED','MEMBER_ADDED','GUEST_INVITED','GUEST_JOINED','GUEST_REMOVED','INVITE_REVOKED','GUEST_ADDED'
  ));
