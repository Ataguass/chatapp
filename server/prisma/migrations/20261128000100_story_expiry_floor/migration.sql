BEGIN;

CREATE TABLE story_expiry_floor (
  singleton BOOLEAN PRIMARY KEY CHECK (singleton),
  expired_through TIMESTAMPTZ(3) NOT NULL
);

INSERT INTO story_expiry_floor (singleton, expired_through)
SELECT TRUE, COALESCE(MAX(expires_at), 'epoch'::TIMESTAMPTZ)
FROM stories WHERE expires_at <= clock_timestamp();

COMMIT;
