BEGIN;

ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;

CREATE TYPE google_auth_grant_purpose AS ENUM ('signup', 'password_reset', 'recovery_codes', 'delete_account');

CREATE TABLE google_identities (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE,
  project_id text NOT NULL,
  subject text NOT NULL,
  linked_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX google_identities_project_id_subject_key ON google_identities(project_id, subject);

CREATE TABLE google_auth_events (
  event_hash char(64) PRIMARY KEY,
  expires_at timestamptz(3) NOT NULL
);
CREATE INDEX google_auth_events_expires_at_idx ON google_auth_events(expires_at);

CREATE TABLE google_auth_grants (
  grant_hash char(64) PRIMARY KEY,
  purpose google_auth_grant_purpose NOT NULL,
  project_id text NOT NULL,
  subject text NOT NULL,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE,
  session_id uuid REFERENCES user_sessions(id) ON DELETE CASCADE ON UPDATE CASCADE,
  platform varchar(16),
  device_name varchar(120),
  expires_at timestamptz(3) NOT NULL,
  CONSTRAINT google_auth_grants_scope_check CHECK (
    CASE purpose
      WHEN 'signup' THEN user_id IS NULL AND session_id IS NULL AND platform IS NOT NULL AND device_name IS NOT NULL
      WHEN 'password_reset' THEN user_id IS NOT NULL AND session_id IS NULL AND platform IS NULL AND device_name IS NULL
      ELSE user_id IS NOT NULL AND session_id IS NOT NULL AND platform IS NULL AND device_name IS NULL
    END
  ),
  CONSTRAINT google_auth_grants_platform_check CHECK (platform IN ('android', 'ios', 'web', 'desktop'))
);
CREATE INDEX google_auth_grants_expires_at_idx ON google_auth_grants(expires_at);
CREATE INDEX google_auth_grants_project_id_subject_idx ON google_auth_grants(project_id, subject);
CREATE INDEX google_auth_grants_user_id_idx ON google_auth_grants(user_id);
CREATE INDEX google_auth_grants_session_id_idx ON google_auth_grants(session_id);

COMMIT;
