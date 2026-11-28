# Stage C staging plan for Chatapp v1.0.0-rc.3

**Execution held.** This plan requires explicit execution approval and sign-off on the outstanding container security assessment for the exact images. Verify the RC3 commit and ARM64 image IDs against the release manifest, and verify the artifact checksums before loading any image. RC2 remains at commit `51f6b919a4aa08de857009295743b9b48ca338e9`.

The supplied Oracle inventory lists ARM64, 2 cores, 11.65 GiB RAM, 9.24 GiB available RAM and 19.74 GiB available storage. Existing Chatapp, n8n and Hermes remain in service. Confirm the live kernel, Compose context, available port, free space on each relevant mount and existing workload baseline before starting any staging container.

## Stage configuration

Keep the proposed isolated Compose project `chatapp-stage-rc2` with its own working directory, secrets, network, PostgreSQL database, Redis instance and media volume. The project name is retained from the original proposal. The image override selects **RC3**. Use synthetic data, no public DNS or Caddy change during the initial run, and a single API bound to `127.0.0.1:14090`. PostgreSQL, Redis and operations endpoints have no host port bindings.

Use the release checkout's `docker-compose.yml` with the following proposed `compose.stage.yml`:

```yaml
services:
  api:
    image: chatapp-api:v1.0.0-rc.3-arm64
    platform: linux/arm64
    cpus: 0.45
    mem_limit: 640m
    environment:
      FCM_DELIVERY_ENABLED: "false"
      GROUP_CALLS_ENABLED: "false"
      GOOGLE_AUTH_MODE: disabled
      MEDIA_MAX_CONCURRENT_UPLOADS: "2"
      MEDIA_MIN_FREE_BYTES: "12884901888"
  postgres:
    platform: linux/arm64
    cpus: 0.35
    mem_limit: 768m
    command: ["postgres", "-c", "shared_buffers=128MB", "-c", "work_mem=4MB", "-c", "max_connections=24"]
  redis:
    image: chatapp-redis:v1.0.0-rc.3-arm64
    platform: linux/arm64
    cpus: 0.10
    mem_limit: 192m
    command:
      - >-
        exec redis-server --save "" --appendonly no --maxmemory 96mb
        --maxmemory-policy noeviction --requirepass "$$(cat /run/secrets/redis_password)"
  migrate:
    image: chatapp-migrate:v1.0.0-rc.3-arm64
    platform: linux/arm64
    cpus: 0.25
    mem_limit: 512m
```

Set `COMPOSE_FILE=docker-compose.yml:compose.stage.yml` and `CHAT_API_HOST_PORT=14090` for Compose and every backup, restore and database-role command that targets this configuration. Render and review the effective configuration before use. Use the verified local release images and `--no-build`. Keep the LiveKit and web services outside the project. The steady-state caps are 0.90 core and 1,600 MiB. Run one-shot maintenance with the staging API stopped. Keep at least 12 GiB free at peak after allowing for transfer archives, loaded images, volume growth, logs and backup or restore scratch. Move the restore drill off-host if that reservation would be breached.

## Preflight and verification order

1. Check incumbent Chatapp, n8n and Hermes and record their container state, image IDs and Caddy config hash. Check the last independently verified encrypted incumbent backup. A new incumbent backup that needs downtime requires a separate maintenance window.
2. Verify pinned Redis on the native ARM64 kernel. Require UID 1000, authenticated `PING`, unauthenticated rejection, test-key TTL and clean restart. Stop if the copy-on-write safety check rejects the host. Leave that check enabled.
3. Bring up staging PostgreSQL and Redis. Configure the distinct runtime and migration roles. Deploy migrations in the one-shot service, reconcile runtime grants and check Prisma migration status and zero drift. Start the non-root API and check private `/health/live` and `/health/ready`.
4. Check native bearer authentication, Socket.IO connection and acknowledgement, message send, offline catch-up, restart recovery, and authorization on private media. Use local synthetic story fixtures to verify concurrent view retries create one row, a contended view can return `503` with `Retry-After`, and expired story metadata and GET, HEAD and range downloads stay closed after an API restart. Use a controlled clock fixture off-host for backward database-clock tests. Record request IDs and sanitized Prisma codes and lock waits if an unexpected `500` recurs.
5. Drain and stop the staging API for a database and media backup. Use a dedicated off-host destination with age encryption and verify checksums. Restore to an empty `chatapp-restore-*` project with the verified RC3 image and its compiled verifier. Check that the restore marker is cleared only after verifying media sizes and hashes. Check readiness, an existing session, message positions, attachment and story bytes, and call history before relying on the backup. See [backup and restore instructions](deployment.md#back-up-and-rehearse-recovery).
6. Record a 15-minute incumbent baseline. Run loopback-only stages of 2, 5 and 10 connected sockets with 0.5, 1 and 2 HTTP requests per second respectively. Hold each level for five minutes. Measure latency, errors, database lock and pool waits, Redis memory, and host CPU, memory and disk pressure. Check incumbent health between stages.

Abort the load and pause staging on an incumbent health failure, a sustained 20% increase in incumbent latency, host CPU above 75% for three minutes, available RAM below 2.5 GiB for one minute, any OOM, free storage below 12 GiB, or an unexpected story `500` or privacy failure. Run the deliberate contention check separately from ordinary load. These checks assess coexistence on the supplied instance.

## HTTPS and rollback

A later approved ingress step may add a separate staging hostname through the existing Caddy proxy. Restrict it to approved tester networks. Route `/v1/*` and `/socket.io` to the verified loopback upstream and trust only the immediate verified proxy. Leave health and metrics private. Validate the full config before reload, then test TLS, bearer auth and a Socket.IO upgrade and reconnect from a native client. Recheck existing Chatapp, n8n and Hermes routes.

To abort, stop staging traffic and stage containers, retain volumes and logs, and revert the staging-only Caddy route if it was added. If recovery is needed, restore the matching staging database and media pair into a fresh project. Keep the additive migration and preserve the RC2 artifacts. Check incumbent service health before closing the rollback.
