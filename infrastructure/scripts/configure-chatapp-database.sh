#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 || ! $1 =~ ^chatapp-[a-z0-9][a-z0-9-]*$ ]]; then
  echo "Usage: bash $0 chatapp-PROJECT" >&2
  exit 2
fi
project=$1
cd -- "$(dirname -- "$0")/../.."
compose=(docker compose --project-name "$project")
if [[ -z ${COMPOSE_FILE:-} ]]; then compose+=(-f docker-compose.yml); fi
if [[ -n $("${compose[@]}" ps --quiet api) ]]; then
  echo "Stop the API for $project before configuring database roles." >&2
  exit 1
fi
runtime_url=$(<secrets/runtime_database_url)
migration_url=$(<secrets/migration_database_url)
[[ $runtime_url =~ ^postgresql://chatapp_runtime:([0-9a-f]{64})@postgres:5432/messaging\?connection_limit=8$ ]] || exit 1
runtime_password=${BASH_REMATCH[1]}
[[ $migration_url =~ ^postgresql://chatapp_migrator:([0-9a-f]{64})@postgres:5432/messaging$ ]] || exit 1
migration_password=${BASH_REMATCH[1]}
{
  printf '\\set runtime_password %s\n\\set migration_password %s\n' "$runtime_password" "$migration_password"
  cat <<'SQL'
BEGIN;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chatapp_runtime') THEN CREATE ROLE chatapp_runtime; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chatapp_migrator') THEN CREATE ROLE chatapp_migrator; END IF;
END $$;
ALTER ROLE chatapp_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'runtime_password';
ALTER ROLE chatapp_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'migration_password';
REVOKE CREATE, TEMPORARY ON DATABASE messaging FROM PUBLIC;
GRANT CONNECT ON DATABASE messaging TO chatapp_runtime, chatapp_migrator;
REVOKE CREATE ON SCHEMA public FROM PUBLIC, chatapp_runtime;
GRANT USAGE ON SCHEMA public TO chatapp_runtime;
GRANT USAGE, CREATE ON SCHEMA public TO chatapp_migrator;

-- Transfer app-owned relations and routines on upgrades and after restoring an ownerless archive.
DO $$ DECLARE object record; BEGIN
  FOR object IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relowner = 'messaging'::regrole
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
  LOOP EXECUTE format('ALTER TABLE public.%I OWNER TO chatapp_migrator', object.relname); END LOOP;
  FOR object IN SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typtype = 'e' AND t.typowner = 'messaging'::regrole
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
  LOOP EXECUTE format('ALTER TYPE public.%I OWNER TO chatapp_migrator', object.typname); END LOOP;
  FOR object IN SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prokind = 'f' AND p.proowner = 'messaging'::regrole
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP EXECUTE format('ALTER FUNCTION public.%I(%s) OWNER TO chatapp_migrator', object.proname, object.args); END LOOP;
END $$;

-- Keep migrations read-only to the runtime role. Future tables require an explicit grant here.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM chatapp_runtime;
DO $$ DECLARE item record; BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('_prisma_migrations', 'SELECT'),
    ('conversations', 'SELECT, INSERT, UPDATE'),
    ('direct_conversations', 'SELECT, INSERT'),
    ('messages', 'SELECT, INSERT, UPDATE'),
    ('conversation_members', 'SELECT, INSERT, UPDATE, DELETE'),
    ('conversation_message_changes', 'SELECT, INSERT, UPDATE, DELETE'),
    ('conversation_sync_state', 'SELECT, INSERT, UPDATE'),
    ('users', 'SELECT, INSERT, UPDATE'),
    ('user_devices', 'SELECT, INSERT, UPDATE, DELETE'),
    ('user_sessions', 'SELECT, INSERT, UPDATE, DELETE'),
    ('user_blocks', 'SELECT, INSERT, DELETE'),
    ('account_recovery_codes', 'SELECT, INSERT, UPDATE, DELETE'),
    ('google_identities', 'SELECT, INSERT, DELETE'),
    ('google_auth_events', 'SELECT, INSERT, DELETE'),
    ('google_auth_grants', 'SELECT, INSERT, UPDATE, DELETE'),
    ('group_invitations', 'SELECT, INSERT, UPDATE, DELETE'),
    ('attachments', 'SELECT, INSERT, DELETE'),
    ('pending_media_deletions', 'SELECT, INSERT, UPDATE, DELETE'),
    ('conversation_read_cursors', 'SELECT, INSERT, UPDATE'),
    ('conversation_delivery_cursors', 'SELECT, INSERT, UPDATE'),
    ('message_deletions', 'SELECT, INSERT'),
    ('message_reactions', 'SELECT, INSERT, DELETE'),
    ('message_push_jobs', 'SELECT, INSERT, UPDATE, DELETE'),
    ('push_tokens', 'SELECT, INSERT, UPDATE, DELETE'),
    ('stories', 'SELECT, INSERT, UPDATE, DELETE'),
    ('story_expiry_floor', 'SELECT, UPDATE (expired_through)'),
    ('story_views', 'SELECT, INSERT, DELETE'),
    ('story_privacy', 'SELECT, INSERT, UPDATE, DELETE'),
    ('story_audience', 'SELECT, INSERT, DELETE'),
    ('direct_calls', 'SELECT, INSERT, UPDATE, DELETE'),
    ('call_push_jobs', 'SELECT, INSERT, UPDATE, DELETE'),
    ('group_calls', 'SELECT, INSERT, UPDATE'),
    ('group_call_participants', 'SELECT, INSERT, UPDATE'),
    ('group_call_invites', 'SELECT, INSERT, UPDATE'),
    ('group_call_webhooks', 'SELECT, INSERT, DELETE'),
    ('group_call_push_jobs', 'SELECT, INSERT, UPDATE, DELETE'),
    ('moderation_reports', 'SELECT, INSERT, UPDATE, DELETE'),
    ('media_policies', 'SELECT, INSERT, UPDATE')
  ) AS grants(name, privileges)
  LOOP
    IF to_regclass(format('public.%I', item.name)) IS NOT NULL THEN
      EXECUTE format('GRANT %s ON TABLE public.%I TO chatapp_runtime', item.privileges, item.name);
    END IF;
  END LOOP;
END $$;
COMMIT;
SQL
} | "${compose[@]}" exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U messaging -d messaging
echo "Configured Chatapp migration and runtime database roles for $project."
