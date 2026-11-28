#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# != 2 || ! $1 =~ ^chatapp-[a-z0-9][a-z0-9-]*$ ]]; then
  echo "Usage: bash $0 chatapp-PROJECT BACKUP_PARENT_DIRECTORY" >&2
  exit 2
fi
project=$1
mkdir -p -- "$2"
backup_parent=$(cd -- "$2" && pwd -P)
root=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
cd -- "$root"
compose=(docker compose --project-name "$project")
if [[ -z ${COMPOSE_FILE:-} ]]; then compose+=(-f docker-compose.yml); fi

api_container=$("${compose[@]}" ps --all --quiet api)
if [[ -n $api_container && $(docker inspect --format '{{.State.Running}} {{.State.Restarting}}' "$api_container") != 'false false' ]]; then
  echo "Stop the API for $project before taking a database and media snapshot." >&2
  exit 1
fi

destination="$backup_parent/$project-$(date -u +%Y%m%dT%H%M%SZ)"
if [[ -e $destination ]]; then
  echo "Backup already exists: $destination" >&2
  exit 1
fi
staging=$(mktemp -d "$backup_parent/.chatapp-backup.XXXXXXXX")
trap 'rm -f -- "$staging/database.dump" "$staging/media.tar.gz" "$staging/SHA256SUMS"; rmdir -- "$staging"' EXIT

"${compose[@]}" exec -T postgres pg_dump -U messaging -d messaging --format=custom --no-owner --no-acl > "$staging/database.dump"
"${compose[@]}" run --rm --no-deps --pull never -T --entrypoint sh api -ec '
  cd /var/lib/messaging/media
  test ! -e .restore-in-progress
  tar --exclude="./.*.part" -czf - .
' </dev/null > "$staging/media.tar.gz"
[[ -s $staging/database.dump && -s $staging/media.tar.gz ]]
(cd -- "$staging" && sha256sum database.dump media.tar.gz > SHA256SUMS)
mv -T -- "$staging" "$destination"
trap - EXIT

if [[ -n ${CHATAPP_BACKUP_OFFHOST_DIR:-} || -n ${CHATAPP_BACKUP_AGE_RECIPIENT:-} ]]; then
  : "${CHATAPP_BACKUP_OFFHOST_DIR:?Set a mounted off-host backup directory}"
  : "${CHATAPP_BACKUP_AGE_RECIPIENT:?Set an age public recipient}"
  offhost=$(cd -- "$CHATAPP_BACKUP_OFFHOST_DIR" && pwd -P)
  [[ $offhost != "$backup_parent" ]] || { echo 'Use a separate off-host backup directory.' >&2; exit 1; }
  days=${CHATAPP_BACKUP_RETENTION_DAYS:-30}
  [[ $days =~ ^[1-9][0-9]{0,3}$ ]] || { echo 'Invalid backup retention days.' >&2; exit 1; }
  archive="$offhost/${destination##*/}.tar.age"
  [[ ! -e $archive && ! -L $archive ]] || { echo 'Encrypted backup already exists.' >&2; exit 1; }
  pending=$(mktemp "$offhost/.chatapp-encrypted.XXXXXXXX")
  trap 'rm -f -- "$pending"' EXIT
  tar -C "$destination" -cf - SHA256SUMS database.dump media.tar.gz \
    | age --encrypt --recipient "$CHATAPP_BACKUP_AGE_RECIPIENT" --output "$pending"
  [[ -s $pending ]]
  mv -T -- "$pending" "$archive"
  trap - EXIT
  find "$offhost" -maxdepth 1 -type f -name "$project-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z.tar.age" \
    -mtime "+$days" -delete
  printf 'Encrypted backup written to %s\n' "$archive"
fi

if [[ -n ${CHATAPP_BACKUP_SUCCESS_FILE:-} ]]; then
  marker=$(mktemp "${CHATAPP_BACKUP_SUCCESS_FILE}.XXXXXXXX")
  trap 'rm -f -- "$marker"' EXIT
  date +%s > "$marker"
  mv -T -- "$marker" "$CHATAPP_BACKUP_SUCCESS_FILE"
  trap - EXIT
fi
printf 'Backup written to %s\n' "$destination"
