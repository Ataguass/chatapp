# Deploying Chatapp

For Phase 5, use the [group calling operations runbook](group-call-operations.md) and its production flag settings, immutable image workflow and optional staging overlay.

## Phase 3 provider verification and rollback

Phase 3 uses the Phase 2 database schema. Keep one API replica, the existing PostgreSQL runtime role, the existing private media volume, and the Phase 2 Caddy ingress. On an approved rollout, take the encrypted stopped-writer backup and verify the backup marker before replacing the API. Run the usual migration and readiness checks, then check an existing bearer session, a password sign-in, Socket.IO replay via sync, a private attachment, and n8n and Hermes health. Leave `FCM_DELIVERY_ENABLED=false` in production until the provider and physical-device checks pass and deployment is approved.

### Staging Firebase configuration

1. Use an isolated Chatapp database, Redis instance and HTTPS origin with synthetic accounts. Use `chatapp-ataguas` only with project authorization. Enable Firebase Authentication's Google provider and the Firebase Cloud Messaging API for the selected test project. Register the staging Web client and the test Android package as needed. [Firebase Google sign-in](https://firebase.google.com/docs/auth/android/google-signin) · [FCM HTTP v1 setup](https://firebase.google.com/docs/cloud-messaging/send/v1-api)
2. Provision a dedicated Firebase Authentication Viewer (`roles/firebaseauth.viewer`) principal for identity verification. Revocation checks use `firebaseauth.users.get`. Give a separate sender principal `cloudmessaging.messages.create` on the FCM project. The predefined Firebase Cloud Messaging API Admin role (`roles/firebasecloudmessaging.admin`) includes that permission. Use a send-only custom role where available. [Firebase Authentication permissions](https://docs.cloud.google.com/iam/docs/roles-permissions/firebaseauth) · [FCM IAM permissions](https://docs.cloud.google.com/iam/docs/roles-permissions/firebasecloudmessaging)
3. Store the JSON files outside Git with host permissions that allow API UID 1000 to read them. Protect the parent directory and mount each file read-only. Use the existing Google-only mount while push is disabled, or explicitly add [the combined Firebase override](../infrastructure/docker-compose.firebase.example.yml) to the staging Compose command. Set `CHATAPP_GOOGLE_IDENTITY_HOST_FILE`, `CHATAPP_FCM_SENDER_HOST_FILE`, `GOOGLE_AUTH_PROJECT_ID` and `FCM_PROJECT_ID` to the staging values. Keep credentials, identity tokens, refresh grants and FCM registration tokens out of logs and support transcripts. Startup rejects two active credentials with the same service-account principal.
4. Start in `GOOGLE_AUTH_MODE=existing`. Verify passwords, prior sessions and linked sign-in. Use `enabled` on isolated staging to enroll fixture accounts and verify explicit linking with the current password, unlinking, linked-account recovery, and rejection of a revoked proof. Return to `existing` to close enrollment while retaining linked sign-in and recovery. Use fresh Google authentication events for proof exchanges.
5. Enable `FCM_DELIVERY_ENABLED=true` only on the isolated verification instance. Follow the [Android integration matrix](../integration/android/README.md#live-provider-setup), including at least one physical device. Save aggregate results and timestamps. Turn staging delivery off after the test run and keep the production setting disabled until approval.

Use the staging project's own release directory, Compose secrets and volumes. After preparing its PostgreSQL roles and running migrations, validate and start the provider-enabled staging services with the same Compose files on each recreation.

```bash
compose=(docker compose --env-file .env.staging -p chatapp-staging
  -f docker-compose.yml -f docker-compose.beta.yml
  -f infrastructure/docker-compose.firebase.example.yml)
"${compose[@]}" config --quiet
"${compose[@]}" up -d --no-build --wait api web
```

### Performance canary and rollback

Keep Prisma's existing eight-slot production pool for the initial rollout. For a bounded canary, enable `CHATAPP_PROFILE=true`, collect snapshots from `http://127.0.0.1:4081/performance` inside the API container, and disable the flag after sampling. The private endpoint resets its app-side timings on each sample. Prisma histograms are cumulative and require counter deltas between snapshots. Compare HTTP latency, Socket.IO ACKs, peak database lock waits, event-loop lag and API resource use with the local benchmark and the host baseline. Keep the diagnostics listener off the proxy and unpublished. The pool counters use the deprecated Prisma 6 metrics preview, which must be revisited on a major Prisma upgrade. [Prisma 6 metrics](https://www.prisma.io/docs/orm/v6/prisma-client/observability-and-logging/metrics)

To roll back application behavior, stop the candidate API and restart the preserved Phase 2 images and Compose settings against the same database and volumes. Use a build supporting `GOOGLE_AUTH_MODE=existing` whenever linked accounts exist. Disable the FCM flag to stop new provider sends while retaining the durable queue. Verify existing sessions, message positions, private downloads and dependency health again. Use the encrypted restore procedure if data recovery is required.

### Future APNs verification

iOS APNs entitlements, signing, App Store distribution and physical-device notification delivery remain future work. The Android and backend verification in this phase requires no Apple Developer membership.

## Phase 2 native ingress and operations

Use a dedicated DNS name for the native API. Set `CHATAPP_NATIVE_HOST` in Caddy and include [the native site block](../infrastructure/caddy/chatapp-native.caddy). Keep the existing beta site configuration. The native site proxies `/v1/*` and `/socket.io/`, preserves bearer headers, and uses Caddy-managed HTTPS. Keep the API port on host loopback and PostgreSQL and Redis on the Compose network. Validate the combined Caddy configuration before any approved reload. [Caddy reverse proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

Set `API_TRUSTED_PROXY_IPS` to the exact immediate proxy addresses seen by the API. Verify the proxy overwrites untrusted forwarded headers. Redis uses `noeviction` for security budgets. Counter failures produce retryable responses. Keep `FCM_DELIVERY_ENABLED=false`.

The operational listener binds to `127.0.0.1:4081` **inside** the API container. Keep it unpublished and outside Caddy. The endpoint exposes bounded latency and status counters, socket activity, dependency availability, database connections, pending push jobs, disk pressure, and backup age. A gauge of `-1` means the sample was unavailable. Reconnects count devices reappearing within five minutes on the current process.

```bash
docker compose -p chatapp-beta exec -T api node -e 'fetch("http://127.0.0.1:4081/metrics").then(r=>r.text()).then(console.log)'
```

Set `CHATAPP_BACKUP_SUCCESS_FILE` for the backup job to a writable marker in a dedicated monitoring directory. To measure its age, mount that directory read-only into the API and set `BACKUP_SUCCESS_FILE` to the marker's container path. The API runs as UID 1000, so ensure it can read the marker.

### Encrypted backup and recovery

Use the same stopped-writer backup procedure with `age` installed on the operator host. Set `CHATAPP_BACKUP_OFFHOST_DIR` to a mounted off-host destination and `CHATAPP_BACKUP_AGE_RECIPIENT` to its public age recipient. Set `CHATAPP_BACKUP_RETENTION_DAYS` for encrypted archives, with a default of 30 days. Retention applies to completed archives for that project in that destination. Keep the private identity away from the backup job. Local plaintext staging uses a separate retention policy. The freshness marker advances only after the requested copy succeeds. [age installation](https://github.com/FiloSottile/age)

Set `CHATAPP_RESTORE_AGE_IDENTITY` to the private identity file and pass the `.tar.age` path to the restore script in a fresh `chatapp-restore-*` project. It verifies archive checksums and checks every referenced media file's size and SHA-256 before clearing the restore marker. A partial restore stays unready. Before switching traffic, verify a pre-backup session, password sign-in, message positions, and representative downloads. Keep a failed target for investigation and use a fresh project for the next restore attempt.

### Read-only Oracle inventory and future canary

Run the following only within an approved Oracle rollout. Record a baseline for n8n and Hermes, plus disk, memory and network headroom:

```bash
uname -m
free -h
df -h / /var/lib/docker
docker compose ls
docker stats --no-stream
ss -lntup
systemctl list-units --type=service 'hermes*' --no-pager
bash infrastructure/scripts/oracle-inventory.sh
```

Pin the ARM64 image and rehearse a restore in disposable infrastructure first. During the approved window, stop the old Chatapp API, run the additive migrations, and start one candidate API with access limited to the test cohort. Check bearer auth, socket upgrades, sync, metrics, and disk headroom. Compare n8n and Hermes against the baseline. For code rollback, stop the candidate and restart the compatible Phase 1 release with its saved configuration against the existing volumes. The new fields and indexes can remain. For data recovery, restore and verify in a fresh project before switching traffic.

```bash
docker buildx build --platform linux/arm64 --load -f server/Dockerfile -t chatapp-api:phase2-arm64 .
```

## Private web beta

Use a dedicated release directory and the Compose project `chatapp-beta`. The web container listens on host loopback at `127.0.0.1:4300`, the API at `127.0.0.1:4080`, and the database and Redis stay on the Compose network. The public Caddy site serves the web app and forwards `/socket.io/` to the API on the same origin. Its browser password protects both paths, in addition to individual Chatapp accounts.

In the release directory, create an ignored `.env.beta` with `CHAT_WEB_ORIGIN` set to the exact HTTPS URL. On a fresh release with its own empty `secrets/` directory, run `bash infrastructure/scripts/create-compose-secrets.sh` once.

Set up the beta Compose command from the release directory in each new Bash shell. Keep the Google override in `secrets/google-auth.compose.yml` on releases with Google authentication enabled, including `existing` mode.

```bash
compose=(docker compose --env-file .env.beta -p chatapp-beta -f docker-compose.yml -f docker-compose.beta.yml)
if [[ -f secrets/google-auth.compose.yml ]]; then
  compose+=(-f secrets/google-auth.compose.yml)
fi
```

Follow the Phase 1 procedure below for a fresh install or an existing-volume upgrade. Use the beta `compose` array when building and starting `web`.

```bash
"${compose[@]}" config --quiet
"${compose[@]}" build api migrate redis web
# Complete the role, media and migration steps below before starting these services.
"${compose[@]}" up -d --no-build --wait api web
curl -fsS http://127.0.0.1:4080/health/ready
curl -fsS http://127.0.0.1:4300/ -o /dev/null
```

Render the beta site block with `bash infrastructure/scripts/render-chatapp-beta-caddy.sh HOST BETA_USERNAME HASH_FILE`. `HOST` is the hostname or public IPv4 address without `https://`. `HASH_FILE` contains only a bcrypt hash from `caddy hash-password`. A public IPv4 address uses Let's Encrypt's short-lived IP certificates. A DNS hostname uses Caddy's normal certificate automation. Keep the beta password private. The production runtime has no extra public HTTP API origin to configure.

Before activating the beta, back up the existing Caddy configuration and validate the merged full configuration with the running Caddy version. The existing server bind mounts its Caddyfile as a single file. Preserve its inode when applying an approved edit so reloads and container restarts read the new contents. After reloading, verify TLS with normal certificate validation, check unauthenticated web and socket requests return `401`, and sign in with a beta account to check live delivery. Confirm that n8n and both Hermes units still work. If activation fails, restore the Caddyfile backup in place and reload it. [Caddy HTTPS documentation](https://caddyserver.com/docs/automatic-https) · [Let's Encrypt IP certificates](https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability)

### Optional backend services

Keep `FCM_DELIVERY_ENABLED=false` for Phase 1. After live provider verification and separate approval, mount a dedicated sender credential read-only, set `FCM_PROJECT_ID` and `FCM_SERVICE_ACCOUNT_FILE`, and explicitly enable delivery. PostgreSQL retains eligible pending notifications during restarts when delivery is enabled.

For a configured Coturn deployment, mount the shared secret as a separate read-only file and set `CALL_TURN_SECRET_FILE` to its in-container path. Set `CALL_ICE_URLS` to the reachable TURN and optional STUN URLs. The API issues short-lived credentials, and the clients obtain them from `/v1/calls/ice`. Validate a relay-only call between separate networks before relying on it. The existing private beta proxy continues to handle HTTPS and Socket.IO.

Set `SYSTEM_ADMIN_USER_IDS` only for accounts entrusted with reports and upload rules. An empty value disables all system administration access. Configure it on the API container.

### Google authentication rollout

Take a private beta backup and apply migrations with the maintenance service described below. Verify schema drift, password sign-in, and an already-issued Chatapp session on the migrated release. The default `GOOGLE_AUTH_MODE=disabled` starts the API without a Firebase Auth credential.

For the private beta, use the standard Google sign-in provider in Firebase Authentication for `chatapp-ataguas` on the Spark plan. Set `CHAT_WEB_ORIGIN` to the exact HTTPS origin, such as `https://chat.example.com`, and add the app hostname to Firebase Authentication's Authorized domains when configuring the browser client. [Firebase Google sign-in](https://firebase.google.com/docs/auth/web/google-signin)

Create a dedicated service account for Chatapp Google authentication with the Firebase Authentication Viewer role (`roles/firebaseauth.viewer`) on the configured project. Revocation and disabled-user checks require `firebaseauth.users.get`. Keep its JSON key in a private host file readable by the API container, separate from the FCM credential. [Firebase Authentication IAM roles](https://docs.cloud.google.com/iam/docs/roles-permissions/firebaseauth)

For Compose, set `GOOGLE_AUTH_MODE=existing`, `GOOGLE_AUTH_PROJECT_ID=chatapp-ataguas`, and `CHAT_GOOGLE_AUTH_HOST_FILE` to the key's absolute host path in the private `.env.beta`. Save this optional override as `secrets/google-auth.compose.yml`. Compose mounts the file secret under `/run/secrets` for the API. [Compose secrets](https://docs.docker.com/compose/how-tos/use-secrets/)

```yaml
services:
  api:
    environment:
      GOOGLE_AUTH_CREDENTIALS_FILE: /run/secrets/google_auth_credentials
    secrets:
      - google_auth_credentials
secrets:
  google_auth_credentials:
    file: ${CHAT_GOOGLE_AUTH_HOST_FILE:?Set the absolute path to the Google authentication key}
```

After saving the override, run the beta Compose setup above again to load it into the current shell. Use that same command for every beta API creation or recreation, including changes to the mode, project or secret mount.

```bash
"${compose[@]}" config --quiet
"${compose[@]}" up -d --no-build --no-deps --wait --force-recreate api
```

For a direct Node deployment, set the same mode and project and point `GOOGLE_AUTH_CREDENTIALS_FILE` at the dedicated read-only file. In the active modes the API verifies Google tokens on request. The PostgreSQL and Redis readiness checks keep their existing behavior. The expiry worker runs every minute and removes up to 100 expired grants and 100 expired replay markers per run. It releases its timer during shutdown and retries on the next interval after a failed sweep.

To show **Continue with Google**, set `FIREBASE_WEB_API_KEY`, `FIREBASE_WEB_PROJECT_ID`, and `FIREBASE_WEB_APP_ID` from the public Firebase Web app configuration. Set `FIREBASE_WEB_AUTH_DOMAIN` if you use a custom Firebase auth domain. It defaults to `<project-id>.firebaseapp.com`. The web project must match `GOOGLE_AUTH_PROJECT_ID` on the API. Put the public values in `.env.beta` for the beta or `apps/web/.env.local` for local development. Keep the API service-account key in the API secret mount. Add `localhost` to Firebase Authentication's Authorized domains if you use it for local testing. [Firebase Web app setup](https://firebase.google.com/docs/web/setup) · [Firebase Google sign-in](https://firebase.google.com/docs/auth/web/google-signin)

Use an authorized Google test account in an isolated or gated test deployment with `GOOGLE_AUTH_MODE=enabled` to verify first-time signup, signing out, and signing back into the same account. Verify Google recovery through the API and check the beta's exact HTTPS origin before opening enrollment. Switch to `existing` to pause enrollment while preserving linked sign-in and recovery. After a Google-only account exists, roll back to a build that supports `existing` mode with the current database migration.

### Back up and rehearse recovery

Stop the beta web and API before a backup so the database and private media agree. Leave PostgreSQL up. Use `start` to bring back the same containers with their existing configuration and mounts after the script completes, even if it reports an error.

```bash
"${compose[@]}" stop web api
bash infrastructure/scripts/backup-chatapp.sh chatapp-beta "$HOME/chatapp-backups"
"${compose[@]}" start api web
```

The backup contains a PostgreSQL archive, a media archive, and checksums. It will contain sensitive messages and password hashes once people use the app. Keep backup directories private and retain a securely stored copy off the VPS. Retain volume credentials separately. For encrypted backups, set `CHATAPP_BACKUP_OFFHOST_DIR` to the mounted destination and `CHATAPP_BACKUP_AGE_RECIPIENT` to the recipient's public key. To restore a `.tar.age` archive, provide `CHATAPP_RESTORE_AGE_IDENTITY` in the isolated restore environment. The restore script accepts only a fresh `chatapp-restore-*` project and verifies checksums and empty destinations before restoring.

Set `COMPOSE_FILE` to the base and image override files whenever the original or restore project uses an override. For the restore project, select the verified RC3 API and maintenance images in that override, load them locally and generate dedicated Compose secrets. The backup and restore scripts use the local API image selected by Compose.

```bash
restore_project=chatapp-restore-drill
export COMPOSE_FILE=docker-compose.yml:compose.release.yml
docker compose -p "$restore_project" up -d --no-build --wait postgres
bash infrastructure/scripts/restore-chatapp.sh "$restore_project" /absolute/path/to/backup-directory
```

The compiled media verifier runs inside the slim API image with the restricted runtime database role. It checks all attachment and story media references for valid paths, sizes and SHA-256 hashes. The restore marker remains until this check succeeds and prevents API startup after a failed restore. Use a new restore project on each drill. Check the schema, an existing bearer session, message positions, downloaded bytes and call history before relying on the archive. If restoring a pre-RC3 archive with the RC3 image, apply pending migrations, reconcile grants, and check drift before starting the restored API.

## Phase 1 Compose installation and upgrade

The Compose project is isolated from the existing `n8n` and `rideflow` projects. It starts its own PostgreSQL database and Redis cache; it does not attach to, migrate, or publish either existing service. PostgreSQL and Redis have no host port bindings. The API is bound only to `127.0.0.1:4080`, following the existing Caddy container's host-network proxy pattern.

Refresh the Oracle inventory before an approved deployment. The recorded host had 2 vCPU, 11 GiB of RAM and 7.9 GiB of free disk. Build and retain the release images off-host where possible. Confirm space for the new images, the database index build, and a separate backup. Use the existing Chatapp project name and named volumes. Keep one API replica, preserve the Caddy site, and check n8n and Hermes health before and after the maintenance window.

Use the same Compose project throughout. For the beta, set `project=chatapp-beta` and use the beta Compose array above. On a fresh install, generate all secrets with `bash infrastructure/scripts/create-compose-secrets.sh`. For an upgrade, take a verified backup using the currently deployed release first. Stop its API and web, retain its images and credentials in that release directory, and carry the existing private `secrets/` files into the new release. Run `bash infrastructure/scripts/create-compose-secrets.sh --upgrade` once in the new release to add the runtime and migration credentials. The old bootstrap password and Redis credentials continue to work with their volumes.

The API and maintenance images use UID/GID `1000:1000`. Redis also runs as `1000:1000` under the Compose command. On Linux, ensure `runtime_database_url`, `redis_url`, `redis_password`, `migration_database_url`, and any mounted provider or TURN credential are readable by that UID, with private file permissions. Compose file secrets are bind mounts. For an installation whose release operator already has UID 1000, owner-readable files are sufficient. Keep the bootstrap database password with the original Compose setup. The API service mounts only the runtime database credential. The one-shot migration service mounts only its migration database credential and uses the `maintenance` build target.

```bash
project=chatapp-backend
compose=(docker compose -p "$project" -f docker-compose.yml)
"${compose[@]}" config --quiet
"${compose[@]}" build api migrate redis
"${compose[@]}" up -d --wait postgres redis

# Existing volumes only. Use the locally built or loaded Phase 1 API image.
# bash infrastructure/scripts/prepare-chatapp-media.sh "$project" "$project-api"
bash infrastructure/scripts/configure-chatapp-database.sh "$project"
"${compose[@]}" run --rm --no-deps migrate
bash infrastructure/scripts/configure-chatapp-database.sh "$project"
"${compose[@]}" run --rm --no-deps migrate node scripts/prisma.ts diff
"${compose[@]}" up -d --no-build --wait api
curl -fsS http://127.0.0.1:4080/health/ready
```

The pre-migration role step transfers ownership of legacy Chatapp schema objects. The post-migration step reapplies the application grants, including read-only access to the Prisma migration ledger. Readiness requires the migrations bundled with the binary and rejects a privileged runtime role in production. Check password sign-in, a pre-upgrade session, an old message ID and position, a private attachment, and Socket.IO delivery using two eligible test accounts before opening traffic. The upload defaults are four simultaneous uploads, 512 MiB per account across attachments and stories, and a 1 GiB disk reserve. Older media stays readable when an account exceeds its quota.

### Rollback

Keep the previous Google-compatible release and its original configuration available. Stop the candidate API and web. Restart the previous release against the existing database and volume using its preserved Compose files and credentials. The Phase 1 index is additive and can remain during a code rollback. The old bootstrap role still exists for this emergency path. Use a build that supports existing Google-linked accounts if any were enrolled. Keep only one API running against the volume. Recheck existing sessions, private media, and n8n and Hermes health before reopening traffic.

For database or filesystem recovery, restore into a fresh project using the backup procedure above. Run the Phase 1 migration and grants steps if the archive came from an older release. The active project stays intact until the restored database and media pass continuity checks. A backup restore returns data to its snapshot time, so review writes after the snapshot before switching traffic.

## Existing Caddy integration

Set `CHAT_WEB_ORIGIN` to the exact public HTTPS origin on the production web server. Browser session and proxy mutations require the same origin. Set `API_TRUSTED_PROXY_IPS` only to exact immediate proxy addresses that overwrite untrusted forwarding headers. Otherwise API source limits use the immediate peer IP, so requests from a shared web proxy share a source budget.

The current Caddy container uses host networking and reads `/home/ubuntu/n8n/Caddyfile`. Preserve its existing site blocks. Choose the API hostname after DNS is pointed at the VPS, append the site block from `infrastructure/caddy/messaging-api.caddy` with that literal hostname, then validate before reloading:

```bash
docker exec caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker exec caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
```

The proxy reaches the API at `127.0.0.1:4080`; no new public listener is created. These commands are instructions only and have not been run on the VPS.

## Refresh the host inventory

The deployment plan uses the inventory already collected for this VPS. Rerun `bash infrastructure/scripts/oracle-inventory.sh` over the usual SSH session before deployment if the host has changed. It reports CPU architecture and count, RAM, swap, root disk capacity, Docker and Compose versions, container names, ports and disk usage. The command reads the host and does not change application state.

Review who owns ports 80 and 443, the current reverse-proxy site configuration, available memory and free disk space. Record the existing n8n and Hermes health and routing before choosing limits for the messaging stack. Keep credentials and private hostnames out of any shared output.

## Release preparation

The native release entry point works on a dedicated application checkout with Node and pnpm installed. It also serves as the build and migration sequence for the future Compose deployment.

1. Configure a dedicated messaging database and Redis endpoint. Set `DATABASE_URL` and `REDIS_URL`, or set `DATABASE_URL_FILE` and `REDIS_URL_FILE` to files containing the complete connection strings. Each setting has a single source. Files may end in a newline.
2. When using separate PostgreSQL roles, supply `MIGRATION_DATABASE_URL` or `MIGRATION_DATABASE_URL_FILE` for DDL. Both roles must point at the same database and public schema. Grant the runtime role schema usage and the table permissions it needs. Readiness requires SELECT on `users` and `messages`.
3. Run `bash infrastructure/scripts/prepare-release.sh`. It applies pending migrations only after the build and unit/HTTP tests succeed. A failed migration stops the script. Inspect Prisma's status and the failed transaction before resolving its history.
4. Start the built API with `pnpm start` under the selected process manager. Use `NODE_ENV=production` and password-bearing database and Redis connection strings. The starting bind address is `127.0.0.1:4080`. Check that the chosen address is free. A container with a private network typically listens on `0.0.0.0` inside the container.
5. Check the origin with `bash infrastructure/scripts/check-deployment.sh http://127.0.0.1:4080`, substituting the chosen port.

## Proxy integration after inventory review

`infrastructure/caddy/messaging-api.caddy` contains one site block. Replace its hostname with the chosen API hostname. The current Caddy container uses host networking, so it can reach the API published on host loopback at `127.0.0.1:4080`.

For an existing Caddy deployment, review the merged configuration and validate it with the same Caddy binary and environment as the running proxy. A different existing proxy can route the hostname to the same private API upstream. Choose DNS, certificate handling and any proxy reload only after inspecting the current setup.

## Oracle acceptance

| Check on the VPS | Expected result |
| --- | --- |
| Container/network/volume inventory | Messaging resources belong to a distinct Compose project |
| `pnpm db:status` against the messaging database | Both baseline migrations applied |
| Both health endpoints through the public HTTPS API domain | HTTP 200 and the expected JSON bodies |
| Simulated messaging Redis outage in a test deployment | Readiness returns 503, liveness stays 200, readiness recovers on reconnect |
| Compare pre/post routing and health for n8n and Hermes | Same routes and healthy services |
| Review published listeners and volumes | PostgreSQL, Redis and future private media are reachable only by intended services |

Before upgrading the private beta, recheck disk space and run the backup drill. Apply checked-in migrations to the Chatapp database only. The standalone public API exposure described above is a separate deployment option. No cloud credentials are included in this repository.
