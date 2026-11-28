#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 || ! $1 =~ ^chatapp-restore-[a-z0-9][a-z0-9-]*$ ]]; then
  echo "Usage: bash $0 chatapp-restore-UNIQUE_ID BACKUP_DIRECTORY_OR_AGE_ARCHIVE" >&2
  exit 2
fi
project=$1
if [[ -f $2 && $2 == *.tar.age ]]; then
  : "${CHATAPP_RESTORE_AGE_IDENTITY:?Set the private age identity file}"
  umask 077
  backup=$(mktemp -d)
  trap 'rm -f -- "$backup/archive.tar" "$backup/database.dump" "$backup/media.tar.gz" "$backup/SHA256SUMS"; rmdir -- "$backup"' EXIT
  age --decrypt --identity "$CHATAPP_RESTORE_AGE_IDENTITY" --output "$backup/archive.tar" "$2"
  expected=$(printf '%s\n' SHA256SUMS database.dump media.tar.gz)
  [[ $(tar -tf "$backup/archive.tar" | LC_ALL=C sort) == "$expected" ]] || { echo 'Unexpected archive contents.' >&2; exit 1; }
  tar -tvf "$backup/archive.tar" | awk 'substr($1, 1, 1) != "-" { exit 1 }' || exit 1
  tar --no-same-owner --no-same-permissions -xf "$backup/archive.tar" -C "$backup"
else
  backup=$(cd -- "$2" && pwd -P)
fi
root=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
cd -- "$root"
compose=(docker compose --project-name "$project")
if [[ -z ${COMPOSE_FILE:-} ]]; then compose+=(-f docker-compose.yml); fi

for file in database.dump media.tar.gz SHA256SUMS; do
  [[ -f $backup/$file && ! -L $backup/$file ]] || { echo "Missing regular backup file: $file" >&2; exit 1; }
done
(cd -- "$backup" && sha256sum database.dump media.tar.gz | cmp -s - SHA256SUMS) || {
  echo 'Backup checksum verification failed.' >&2; exit 1;
}
tar -tzf "$backup/media.tar.gz" | awk '
  $0 == "./" { next }
  $0 ~ /^\.\/[0123456789abcdef-]+$/ && length($0) == 38 { next }
  { exit 1 }
' || { echo 'Backup contains an unexpected media path.' >&2; exit 1; }
tar -tvzf "$backup/media.tar.gz" | awk '
  substr($1, 1, 1) == "-" { next }
  substr($1, 1, 1) == "d" && $NF == "./" { next }
  { exit 1 }
' || { echo 'Backup contains an unsupported media entry.' >&2; exit 1; }

[[ -z $("${compose[@]}" ps --all --quiet api) ]] || { echo 'Use a fresh restore project without an API container.' >&2; exit 1; }
table_count=$("${compose[@]}" exec -T postgres psql -X -U messaging -d messaging -Atq \
  -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S')")
[[ $table_count == 0 ]] || { echo 'The restore database must be empty.' >&2; exit 1; }

"${compose[@]}" run --rm --no-deps --pull never -T --entrypoint sh api -ec \
  'cd /var/lib/messaging/media; test -z "$(ls -A)"; touch .restore-in-progress' </dev/null \
  || { echo 'The restore media volume must be empty.' >&2; exit 1; }
"${compose[@]}" exec -T postgres pg_restore -U messaging -d messaging \
  --exit-on-error --single-transaction --no-owner --no-acl < "$backup/database.dump"
"${compose[@]}" run --rm --no-deps --pull never -T --entrypoint tar api \
  --no-same-owner --no-same-permissions -C /var/lib/messaging/media -xzf - < "$backup/media.tar.gz"
bash infrastructure/scripts/configure-chatapp-database.sh "$project"
"${compose[@]}" run --rm --no-deps --pull never -T api node dist/tools/verify-restored-media.js </dev/null
"${compose[@]}" run --rm --no-deps --pull never -T --entrypoint sh api -ec \
  'rm -- /var/lib/messaging/media/.restore-in-progress' </dev/null
printf 'Restored database and media into %s\n' "$project"
