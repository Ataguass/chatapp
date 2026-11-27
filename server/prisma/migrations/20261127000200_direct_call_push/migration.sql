BEGIN;

CREATE TYPE call_push_kind AS ENUM ('incoming_call', 'missed_call');

CREATE TABLE call_push_jobs (
  call_id uuid NOT NULL REFERENCES direct_calls(id) ON DELETE CASCADE ON UPDATE CASCADE,
  push_token_id uuid NOT NULL REFERENCES push_tokens(id) ON DELETE CASCADE ON UPDATE CASCADE,
  kind call_push_kind NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at timestamptz(3) NOT NULL,
  lease_id uuid,
  PRIMARY KEY (call_id, push_token_id, kind)
);

CREATE INDEX call_push_jobs_available_idx ON call_push_jobs(available_at, call_id, push_token_id);
CREATE INDEX call_push_jobs_expires_at_idx ON call_push_jobs(expires_at);
CREATE INDEX call_push_jobs_push_token_id_idx ON call_push_jobs(push_token_id);

COMMIT;
