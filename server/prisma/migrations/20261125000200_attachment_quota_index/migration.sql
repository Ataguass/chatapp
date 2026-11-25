-- Supports per-account storage admission and existing account deletion queries.
CREATE INDEX CONCURRENTLY attachments_uploaded_by_idx ON attachments(uploaded_by);
