-- Measured for the bounded expired-session sweep against retained device history.
CREATE INDEX CONCURRENTLY user_sessions_expires_at_id_idx ON user_sessions(expires_at, id);
