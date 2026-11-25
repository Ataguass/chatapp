\set ON_ERROR_STOP on
-- Run only in a disposable database created for this benchmark.
\if :{?disposable}
\else
\echo 'Pass -v disposable=1 for a disposable benchmark database.'
\quit 4
\endif
SELECT gen_random_uuid() AS group_id \gset
CREATE TEMP TABLE bench_members AS
  SELECT n, gen_random_uuid() AS user_id, gen_random_uuid() AS device_id FROM generate_series(1, 100) n;
INSERT INTO users(id, username, display_name)
  SELECT user_id, 'bench_' || left(replace(user_id::text, '-', ''), 24), 'Benchmark member' FROM bench_members;
INSERT INTO conversations(id, type, title) VALUES (:'group_id', 'group', 'Benchmark group');
INSERT INTO conversation_members(conversation_id, user_id, role)
  SELECT :'group_id', user_id, CASE WHEN n = 1 THEN 'owner'::member_role ELSE 'member'::member_role END FROM bench_members;
INSERT INTO user_devices(id, user_id, platform, device_name)
  SELECT device_id, user_id, 'android', 'Benchmark device' FROM bench_members;
INSERT INTO user_sessions(user_id, device_id, access_token_hash, access_expires_at, refresh_token_hash, created_at, expires_at)
  SELECT user_id, device_id, md5(gen_random_uuid()::text) || md5(gen_random_uuid()::text),
    now() + interval '15 min', md5(gen_random_uuid()::text) || md5(gen_random_uuid()::text), now(), now() + interval '30 d'
  FROM bench_members;
INSERT INTO push_tokens(user_id, device_id, token, provider)
  SELECT user_id, device_id, 'synthetic-' || device_id::text, 'fcm' FROM bench_members;
INSERT INTO user_sessions(user_id, device_id, access_token_hash, access_expires_at, refresh_token_hash, created_at, expires_at)
  SELECT b.user_id, b.device_id, md5(gen_random_uuid()::text) || md5(gen_random_uuid()::text),
    now() - interval '4 d', md5(gen_random_uuid()::text) || md5(gen_random_uuid()::text),
    now() - interval '33 d', now() - interval '3 d' + offsets.second * interval '1 second'
  FROM bench_members b CROSS JOIN generate_series(1, 250) AS offsets(second);
SELECT format(
  'INSERT INTO messages(conversation_id, sender_id, client_message_id, content)
   SELECT %L, user_id, gen_random_uuid(), %L FROM bench_members CROSS JOIN generate_series(1, 10)',
  :'group_id', 'A synthetic fixture with text representative of an ordinary chat message.'
) FROM generate_series(1,20) \gexec
ANALYZE;
SELECT user_id AS member_id FROM bench_members WHERE n = 1 \gset
\echo History page, 20k messages and 100 group members
EXPLAIN (ANALYZE, BUFFERS)
 SELECT id, position, sender_id, content FROM messages
 WHERE conversation_id = :'group_id' AND position < 19000 ORDER BY position DESC LIMIT 51;
\echo Synchronization revision page
EXPLAIN (ANALYZE, BUFFERS)
 SELECT message_id, revision FROM conversation_message_changes
 WHERE conversation_id = :'group_id' AND revision > 18000 ORDER BY revision LIMIT 51;
\echo Active membership
EXPLAIN (ANALYZE, BUFFERS)
 SELECT user_id FROM conversation_members WHERE conversation_id = :'group_id' AND user_id = :'member_id'
   AND left_at IS NULL;
\echo Push fan-out eligibility, 100 registered installations
EXPLAIN (ANALYZE, BUFFERS)
 SELECT token.id, token.user_id FROM push_tokens token
 JOIN conversation_members member ON member.user_id = token.user_id JOIN users recipient ON recipient.id = token.user_id
 WHERE member.conversation_id = :'group_id' AND member.left_at IS NULL AND NOT member.push_muted
   AND recipient.deleted_at IS NULL AND recipient.push_enabled
   AND token.user_id <> :'member_id'
   AND EXISTS (SELECT 1 FROM user_sessions session WHERE session.device_id = token.device_id
     AND session.revoked_at IS NULL AND session.expires_at > CURRENT_TIMESTAMP);
\echo Session expiry candidate, 25k expired and 100 active
EXPLAIN (ANALYZE, BUFFERS)
 SELECT id FROM user_sessions WHERE expires_at <= CURRENT_TIMESTAMP ORDER BY expires_at, id LIMIT 100 FOR UPDATE SKIP LOCKED;

\echo Session expiry candidate with trial index
BEGIN;
CREATE INDEX bench_expiry_trial ON user_sessions(expires_at, id);
EXPLAIN (ANALYZE, BUFFERS)
 SELECT id FROM user_sessions WHERE expires_at <= CURRENT_TIMESTAMP ORDER BY expires_at, id LIMIT 100 FOR UPDATE SKIP LOCKED;
ROLLBACK;
