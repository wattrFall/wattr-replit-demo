-- Shift handover: open actions that must survive a shift change, an
-- append-only history of every change to them, and issued handovers whose
-- contents are frozen at issue time and acknowledged once by the incoming
-- engineer. Nothing here commands equipment.

CREATE TABLE IF NOT EXISTS open_actions (
  id uuid PRIMARY KEY,
  facility_id text NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 160),
  detail text NOT NULL DEFAULT '' CHECK (char_length(detail) <= 2000),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','DONE','CANCELLED')),
  priority text NOT NULL DEFAULT 'ROUTINE' CHECK (priority IN ('ROUTINE','URGENT')),
  owner_user_id text REFERENCES users(id) ON DELETE SET NULL,
  incident_id text REFERENCES incidents(id) ON DELETE SET NULL,
  recommendation_id text REFERENCES recommendations(id) ON DELETE SET NULL,
  asset_id text CHECK (asset_id IS NULL OR asset_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  created_by text NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  provenance text NOT NULL DEFAULT 'CURATED' CHECK (provenance IN ('SIMULATED','CURATED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  CHECK ((status = 'OPEN') = (closed_at IS NULL))
);
CREATE INDEX IF NOT EXISTS open_actions_facility_status_idx
  ON open_actions (facility_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS open_actions_owner_idx
  ON open_actions (owner_user_id) WHERE status = 'OPEN';

CREATE TABLE IF NOT EXISTS open_action_updates (
  id bigserial PRIMARY KEY,
  action_id uuid NOT NULL REFERENCES open_actions(id) ON DELETE RESTRICT,
  facility_id text NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
  actor_user_id text NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('CREATED','NOTE','REASSIGNED','STATUS')),
  note text NOT NULL DEFAULT '' CHECK (char_length(note) <= 2000),
  from_status text,
  to_status text,
  from_owner_user_id text,
  to_owner_user_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS open_action_updates_action_idx
  ON open_action_updates (action_id, created_at);

CREATE OR REPLACE FUNCTION reject_handover_history_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'handover history records are immutable';
END;
$$;

DROP TRIGGER IF EXISTS open_action_updates_immutable ON open_action_updates;
CREATE TRIGGER open_action_updates_immutable
BEFORE UPDATE OR DELETE ON open_action_updates
FOR EACH ROW EXECUTE FUNCTION reject_handover_history_mutation();

CREATE TABLE IF NOT EXISTS shift_handovers (
  id uuid PRIMARY KEY,
  facility_id text NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
  shift_label text NOT NULL CHECK (char_length(shift_label) BETWEEN 1 AND 40),
  summary text NOT NULL DEFAULT '' CHECK (char_length(summary) <= 2000),
  author_user_id text NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  incoming_user_id text REFERENCES users(id) ON DELETE RESTRICT,
  -- The handover as the outgoing engineer issued it: open actions, open
  -- incidents, decisions and gaps, each with the record it cites.
  contents jsonb NOT NULL,
  provenance text NOT NULL DEFAULT 'CURATED' CHECK (provenance IN ('SIMULATED','CURATED')),
  issued_at timestamptz NOT NULL DEFAULT now(),
  acknowledged_by text REFERENCES users(id) ON DELETE RESTRICT,
  acknowledged_at timestamptz,
  acknowledgement_note text NOT NULL DEFAULT '' CHECK (char_length(acknowledgement_note) <= 1000),
  CHECK ((acknowledged_by IS NULL) = (acknowledged_at IS NULL)),
  CHECK (acknowledged_by IS NULL OR acknowledged_by <> author_user_id)
);
CREATE INDEX IF NOT EXISTS shift_handovers_facility_issued_idx
  ON shift_handovers (facility_id, issued_at DESC);

-- An issued handover never changes, except that it may be acknowledged once.
CREATE OR REPLACE FUNCTION guard_shift_handover_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'issued handovers are immutable';
  END IF;
  IF OLD.acknowledged_at IS NOT NULL THEN
    RAISE EXCEPTION 'this handover is already acknowledged';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.facility_id IS DISTINCT FROM OLD.facility_id
     OR NEW.shift_label IS DISTINCT FROM OLD.shift_label
     OR NEW.summary IS DISTINCT FROM OLD.summary
     OR NEW.author_user_id IS DISTINCT FROM OLD.author_user_id
     OR NEW.incoming_user_id IS DISTINCT FROM OLD.incoming_user_id
     OR NEW.contents IS DISTINCT FROM OLD.contents
     OR NEW.provenance IS DISTINCT FROM OLD.provenance
     OR NEW.issued_at IS DISTINCT FROM OLD.issued_at THEN
    RAISE EXCEPTION 'issued handovers are immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS shift_handovers_guard ON shift_handovers;
CREATE TRIGGER shift_handovers_guard
BEFORE UPDATE OR DELETE ON shift_handovers
FOR EACH ROW EXECUTE FUNCTION guard_shift_handover_update();

DROP TRIGGER IF EXISTS open_action_updates_no_truncate ON open_action_updates;
CREATE TRIGGER open_action_updates_no_truncate
BEFORE TRUNCATE ON open_action_updates
FOR EACH STATEMENT EXECUTE FUNCTION reject_handover_history_mutation();
DROP TRIGGER IF EXISTS shift_handovers_no_truncate ON shift_handovers;
CREATE TRIGGER shift_handovers_no_truncate
BEFORE TRUNCATE ON shift_handovers
FOR EACH STATEMENT EXECUTE FUNCTION reject_handover_history_mutation();

-- A chat account (Slack or Teams) linked to one Wattr user. The bot answers
-- with that user's own facility grants, re-checked on every message.
CREATE TABLE IF NOT EXISTS chat_identities (
  platform text NOT NULL CHECK (platform IN ('SLACK','TEAMS')),
  workspace_id text NOT NULL CHECK (char_length(workspace_id) BETWEEN 1 AND 128),
  external_user_id text NOT NULL CHECK (char_length(external_user_id) BETWEEN 1 AND 128),
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  linked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, workspace_id, external_user_id)
);
CREATE INDEX IF NOT EXISTS chat_identities_user_idx ON chat_identities (user_id);

-- One-time codes a signed-in user types into chat to link that account.
-- Only a hash is stored; a code expires after ten minutes and works once.
CREATE TABLE IF NOT EXISTS chat_link_codes (
  code_hash text PRIMARY KEY CHECK (code_hash ~ '^[a-f0-9]{64}$'),
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_link_codes_user_idx ON chat_link_codes (user_id, created_at DESC);
