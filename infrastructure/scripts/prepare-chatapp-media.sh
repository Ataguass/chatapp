#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 || ! $1 =~ ^chatapp-[a-z0-9][a-z0-9-]*$ ]]; then
  echo "Usage: bash $0 chatapp-PROJECT LOCAL_PHASE1_API_IMAGE" >&2
  exit 2
fi
project=$1
image=$2
cd -- "$(dirname -- "$0")/../.."
compose=(docker compose --project-name "$project" -f docker-compose.yml)
if [[ -n $("${compose[@]}" ps --quiet api) ]]; then
  echo "Stop the API for $project before preparing its media volume." >&2
  exit 1
fi
volume="${project}_media_data"
docker volume inspect "$volume" >/dev/null
labels=$(docker volume inspect --format '{{index .Labels "com.docker.compose.project"}} {{index .Labels "com.docker.compose.volume"}}' "$volume")
[[ $labels == "$project media_data" ]] || { echo "Unexpected Chatapp media volume labels." >&2; exit 1; }
docker run --rm --pull never --network none --user 0:0 --cap-drop ALL \
  --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --security-opt no-new-privileges \
  --mount "type=volume,source=$volume,target=/media" --entrypoint sh "$image" -ec '
    find /media -maxdepth 1 -type f -exec chown -h 1000:1000 {} +
    chmod 0700 /media
    chown 1000:1000 /media
  '
echo "Prepared the private media volume for $project."
