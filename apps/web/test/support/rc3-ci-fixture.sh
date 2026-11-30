#!/usr/bin/env bash
set -euo pipefail

# A fresh Ubuntu CI runner supplies Docker, OpenSSL, ACL tools and the archived RC3 commit.
rc3=40e65b4c55489d949258477073ba775fef4c26d3
project=chatapp-web-ci
fixture_dir=$1
operation=$2
export CHAT_API_HOST_PORT=14480
export SOCKET_ALLOWED_ORIGINS=http://127.0.0.1:14302,https://127.0.0.1:14302

case "$operation" in
  start)
    mkdir -- "$fixture_dir"
    git archive "$rc3" | tar -x -C "$fixture_dir"
    cd -- "$fixture_dir"
    bash infrastructure/scripts/create-compose-secrets.sh
    umask 077
    printf 'postgresql://messaging:%s@postgres:5432/messaging' "$(<secrets/postgres_password)" > secrets/fixture_database_url
    setfacl -m u:1000:r secrets/*
    cat > compose.ci.yml <<'YAML'
services:
  api:
    environment:
      FCM_DELIVERY_ENABLED: "false"
      GROUP_CALLS_ENABLED: "false"
      GOOGLE_AUTH_MODE: disabled
    healthcheck:
      interval: 2s
      start_period: 2s
  migrate:
    environment:
      MIGRATION_DATABASE_URL_FILE: /run/secrets/fixture_database_url
    secrets:
      - fixture_database_url
secrets:
  fixture_database_url:
    file: ./secrets/fixture_database_url
YAML
    compose=(docker compose -p "$project" -f docker-compose.yml -f compose.ci.yml)
    "${compose[@]}" build api migrate redis
    "${compose[@]}" up --wait postgres redis
    "${compose[@]}" run --rm --no-deps migrate
    bash infrastructure/scripts/configure-chatapp-database.sh "$project"
    "${compose[@]}" up --no-build --wait api
    ;;
  reset)
    cd -- "$fixture_dir"
    compose=(docker compose -p "$project" -f docker-compose.yml -f compose.ci.yml)
    "${compose[@]}" restart redis api
    "${compose[@]}" up --no-recreate --no-build --wait api
    ;;
  stop)
    if [[ -f "$fixture_dir/compose.ci.yml" ]]; then
      cd -- "$fixture_dir"
      docker compose -p "$project" -f docker-compose.yml -f compose.ci.yml down --volumes
    fi
    ;;
  *) exit 2 ;;
esac
