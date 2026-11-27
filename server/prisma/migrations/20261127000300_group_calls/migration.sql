BEGIN;

CREATE TYPE group_call_state AS ENUM ('provisioning', 'active', 'ended');
CREATE TYPE group_call_end_reason AS ENUM ('ended', 'canceled', 'expired', 'idle', 'revoked', 'room_lost', 'provisioning_failed', 'conversation_deleted');
CREATE TYPE group_call_invite_state AS ENUM ('pending', 'accepted', 'declined', 'expired', 'canceled');
CREATE TYPE group_call_connection AS ENUM ('reserved', 'connected', 'disconnected', 'left');

CREATE TABLE group_calls (
  id uuid PRIMARY KEY,
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL ON UPDATE CASCADE,
  creator_id uuid NOT NULL,
  room_name varchar(64) NOT NULL UNIQUE,
  kind direct_call_kind NOT NULL,
  state group_call_state NOT NULL DEFAULT 'provisioning',
  participant_limit integer NOT NULL CHECK (participant_limit BETWEEN 2 AND 20),
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  started_at timestamptz(3),
  expires_at timestamptz(3) NOT NULL,
  idle_since timestamptz(3),
  ended_at timestamptz(3),
  end_reason group_call_end_reason,
  next_sync_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  provider_deleted_at timestamptz(3)
);
CREATE INDEX group_calls_conversation_id_created_at_id_idx ON group_calls(conversation_id, created_at, id);
CREATE INDEX group_calls_creator_id_created_at_idx ON group_calls(creator_id, created_at);
CREATE INDEX group_calls_provider_deleted_at_next_sync_at_idx ON group_calls(provider_deleted_at, next_sync_at);

CREATE TABLE group_call_participants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_call_id uuid NOT NULL REFERENCES group_calls(id) ON DELETE CASCADE ON UPDATE CASCADE,
  user_id uuid NOT NULL,
  device_id uuid NOT NULL,
  session_id uuid NOT NULL,
  connection group_call_connection NOT NULL DEFAULT 'reserved',
  microphone boolean NOT NULL DEFAULT false,
  camera boolean NOT NULL DEFAULT false,
  screen_share boolean NOT NULL DEFAULT false,
  last_token_at timestamptz(3) NOT NULL,
  reconnect_until timestamptz(3),
  UNIQUE (group_call_id, user_id)
);
CREATE INDEX group_call_participants_session_id_idx ON group_call_participants(session_id);
CREATE INDEX group_call_participants_user_id_idx ON group_call_participants(user_id);

CREATE TABLE group_call_invites (
  group_call_id uuid NOT NULL REFERENCES group_calls(id) ON DELETE CASCADE ON UPDATE CASCADE,
  user_id uuid NOT NULL,
  state group_call_invite_state NOT NULL DEFAULT 'pending',
  expires_at timestamptz(3) NOT NULL,
  PRIMARY KEY (group_call_id, user_id)
);
CREATE INDEX group_call_invites_user_id_state_expires_at_idx ON group_call_invites(user_id, state, expires_at);

CREATE TABLE group_call_webhooks (
  id varchar(128) PRIMARY KEY,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX group_call_webhooks_created_at_idx ON group_call_webhooks(created_at);

CREATE TABLE group_call_push_jobs (
  group_call_id uuid NOT NULL REFERENCES group_calls(id) ON DELETE CASCADE ON UPDATE CASCADE,
  push_token_id uuid NOT NULL REFERENCES push_tokens(id) ON DELETE CASCADE ON UPDATE CASCADE,
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at timestamptz(3) NOT NULL,
  lease_id uuid,
  PRIMARY KEY (group_call_id, push_token_id)
);
CREATE INDEX group_call_push_jobs_available_idx ON group_call_push_jobs(available_at, group_call_id, push_token_id);
CREATE INDEX group_call_push_jobs_expires_at_idx ON group_call_push_jobs(expires_at);
CREATE INDEX group_call_push_jobs_push_token_id_idx ON group_call_push_jobs(push_token_id);

-- Persist a cleanup request within the same commit that revoked eligibility.
CREATE FUNCTION retire_group_calls_for_member() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.left_at IS NOT NULL OR
    (NEW.left_at IS NULL AND NOT (OLD.role IN ('owner', 'admin') AND NEW.role = 'member'))) THEN RETURN NULL; END IF;
  UPDATE group_calls g SET state = 'ended', ended_at = clock_timestamp(), end_reason = 'revoked', next_sync_at = clock_timestamp()
  WHERE g.conversation_id = OLD.conversation_id AND g.ended_at IS NULL AND
    (g.creator_id = OLD.user_id OR EXISTS (SELECT 1 FROM group_call_participants p WHERE p.group_call_id = g.id AND p.user_id = OLD.user_id));
  RETURN NULL;
END;
$$;
CREATE TRIGGER group_call_member_revoked AFTER DELETE OR UPDATE OF left_at, role ON conversation_members
  FOR EACH ROW EXECUTE FUNCTION retire_group_calls_for_member();

CREATE FUNCTION retire_group_calls_for_session() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL) THEN RETURN NULL; END IF;
  UPDATE group_calls g SET state = 'ended', ended_at = clock_timestamp(), end_reason = 'revoked', next_sync_at = clock_timestamp()
  WHERE g.ended_at IS NULL AND EXISTS (SELECT 1 FROM group_call_participants p WHERE p.group_call_id = g.id AND p.session_id = OLD.id);
  RETURN NULL;
END;
$$;
CREATE TRIGGER group_call_session_revoked AFTER DELETE OR UPDATE OF revoked_at ON user_sessions
  FOR EACH ROW EXECUTE FUNCTION retire_group_calls_for_session();

CREATE FUNCTION retire_group_calls_for_block() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Serialize with admission before checking whether both users have been admitted.
  PERFORM pg_advisory_xact_lock(5315005);
  UPDATE group_calls g SET state = 'ended', ended_at = clock_timestamp(), end_reason = 'revoked', next_sync_at = clock_timestamp()
  WHERE g.ended_at IS NULL AND
    (g.creator_id = NEW.blocker_id OR EXISTS (SELECT 1 FROM group_call_participants p WHERE p.group_call_id = g.id AND p.user_id = NEW.blocker_id)) AND
    (g.creator_id = NEW.blocked_id OR EXISTS (SELECT 1 FROM group_call_participants p WHERE p.group_call_id = g.id AND p.user_id = NEW.blocked_id));
  RETURN NULL;
END;
$$;
CREATE TRIGGER group_call_blocked AFTER INSERT ON user_blocks
  FOR EACH ROW EXECUTE FUNCTION retire_group_calls_for_block();

CREATE FUNCTION retire_deleted_conversation_calls() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE group_calls SET state = 'ended', ended_at = clock_timestamp(), end_reason = 'conversation_deleted', next_sync_at = clock_timestamp()
  WHERE conversation_id = OLD.id AND ended_at IS NULL;
  RETURN OLD;
END;
$$;
CREATE TRIGGER group_call_conversation_deleted BEFORE DELETE ON conversations
  FOR EACH ROW EXECUTE FUNCTION retire_deleted_conversation_calls();

COMMIT;
