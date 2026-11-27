BEGIN;

CREATE TYPE direct_call_state AS ENUM (
  'initiated', 'ringing', 'accepted', 'connecting', 'connected', 'declined',
  'busy', 'canceled', 'missed', 'expired', 'ended', 'failed'
);

ALTER TABLE direct_calls
  ADD COLUMN state direct_call_state NOT NULL DEFAULT 'initiated',
  ADD COLUMN expires_at timestamptz(3),
  ADD COLUMN caller_device_id uuid,
  ADD COLUMN recipient_device_id uuid,
  ADD COLUMN caller_session_id uuid,
  ADD COLUMN recipient_session_id uuid,
  ADD COLUMN caller_media_connected boolean NOT NULL DEFAULT false,
  ADD COLUMN recipient_media_connected boolean NOT NULL DEFAULT false,
  ADD COLUMN caller_reconnect_until timestamptz(3),
  ADD COLUMN recipient_reconnect_until timestamptz(3);

UPDATE direct_calls SET state = CASE
  WHEN ended_at IS NULL AND accepted_at IS NOT NULL THEN 'accepted'::direct_call_state
  WHEN ended_at IS NULL THEN 'ringing'::direct_call_state
  WHEN end_reason = 'ended' THEN 'ended'::direct_call_state
  WHEN end_reason = 'declined' THEN 'declined'::direct_call_state
  WHEN end_reason IN ('offline', 'no_answer') THEN 'missed'::direct_call_state
  ELSE 'failed'::direct_call_state
END;

CREATE INDEX direct_calls_caller_id_ended_at_idx ON direct_calls(caller_id, ended_at);
CREATE INDEX direct_calls_recipient_id_ended_at_idx ON direct_calls(recipient_id, ended_at);
CREATE INDEX direct_calls_state_expires_at_idx ON direct_calls(state, expires_at);

COMMIT;
