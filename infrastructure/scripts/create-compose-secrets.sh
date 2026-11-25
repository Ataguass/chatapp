#!/usr/bin/env bash
set -euo pipefail

secret_dir="secrets"
if [[ $# -gt 1 || ( $# == 1 && $1 != --upgrade ) ]]; then
  echo "Usage: bash $0 [--upgrade]" >&2
  exit 2
fi
files=(runtime_database_url migration_database_url)
if [[ $# == 0 ]]; then files+=(postgres_password redis_password redis_url); fi

for file in "${files[@]}"; do
  if [[ -e "$secret_dir/$file" ]]; then
    echo "Refusing to overwrite existing $secret_dir/$file" >&2
    exit 1
  fi
done

umask 077
mkdir -p "$secret_dir"
chmod 700 "$secret_dir"

if [[ $# == 0 ]]; then
  postgres_password=$(openssl rand -hex 32)
  redis_password=$(openssl rand -hex 32)
  printf '%s' "$postgres_password" > "$secret_dir/postgres_password"
  printf '%s' "$redis_password" > "$secret_dir/redis_password"
  printf 'redis://default:%s@redis:6379/0' "$redis_password" > "$secret_dir/redis_url"
else
  for file in postgres_password redis_password redis_url; do
    [[ -s "$secret_dir/$file" ]] || { echo "Missing existing $secret_dir/$file" >&2; exit 1; }
  done
fi

printf 'postgresql://chatapp_runtime:%s@postgres:5432/messaging?connection_limit=8' "$(openssl rand -hex 32)" > "$secret_dir/runtime_database_url"
printf 'postgresql://chatapp_migrator:%s@postgres:5432/messaging' "$(openssl rand -hex 32)" > "$secret_dir/migration_database_url"

echo "Created private Compose secrets in $secret_dir/"
