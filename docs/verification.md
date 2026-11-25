# Backend verification

## Phase 2 native and reliability checks

Phase 2 branches from `81682865822b4b21ad0b14eb430a9eea1a04bc81`, the preserved Phase 1 implementation. Local verification used disposable Docker projects with synthetic accounts and media, Node 24.22.3, PostgreSQL 16, Redis 7.4, and Caddy 2.10.2. The device client exercised Android, iOS and desktop platform values and used the real REST and Socket.IO transports.

| Check | Observed result |
| --- | --- |
| Regression suite | 108 passed, including all 103 Phase 1 tests. TypeScript, Prisma validation, migration deploy and schema drift checks passed. One interim lock-order regression started its competing write before the fixture held the target lock. The test now waits for that lock before starting the write. |
| Contracts | The generated OpenAPI 3.1 document passed `openapi-spec-validator` 0.7.2 and covers 91 operations. Socket.IO schemas cover 14 incoming and 21 outgoing events. The regression suite checks route coverage, schema regeneration, and representative wire envelopes. |
| Production images and ARM64 | The Linux amd64 API and web images built. Buildx produced a Linux ARM64 API image. An emulated runtime smoke ran as UID `1000` against disposable PostgreSQL and Redis, applied all 22 migrations with zero drift, and passed native registration, bearer authentication, Socket.IO and graceful shutdown. |
| HTTPS and protocol | An isolated Caddy site trusted by a local CA forwarded bearer headers and upgraded Socket.IO. Native ingress returned `404` for `/metrics` and `/health/ready`. The private beta still required its browser password. |
| Identity | Exactly one concurrent refresh succeeded. Replaying the consumed token after simulating lost delivery returned `401`. Signing in recovered access with the same installation device. The current push token replaced the older one. FCM stayed disabled. |
| Durable messaging | The native fixture recovered a committed send with a lost acknowledgement after transport interruption and a real API process restart. It checked duplicate and out-of-order application, direct and group writes, edits, reactions, redaction, read cursors, and byte-identical attachment download. |
| Abuse and monitoring | The native test exercised HTTP `429`, a socket budget denial, and loopback-only metrics. During separate PostgreSQL and Redis outages, liveness stayed `200`, readiness returned `503`, and the bearer API returned a retryable `503`. Restarting each dependency restored readiness. |
| Upgrade and recovery | The 20-migration Phase 1 fixture upgraded to 22 migrations. Runtime database permissions and UID `1000` remained in use. An age-encrypted snapshot restored to a fresh project with the original account IDs, password sign-in, access token, message IDs and positions, and attachment bytes. Removing a referenced media file kept the damaged target unready. A separate test verified project-scoped retention and preservation of the previous freshness marker after failed encryption. |

A transactional outbox was evaluated for realtime delivery. The restart and missed-broadcast tests reconciled to the persisted message and revision state. The current mobile contract uses Socket.IO as a live update path and PostgreSQL sync for authoritative recovery. Durable downstream delivery requirements, if introduced, would trigger a separate outbox decision.

### PostgreSQL query plans

`infrastructure/scripts/benchmark-chatapp.sql` seeded 20,000 messages, 100 group members and installations, 25,000 expired sessions, and 100 active sessions. The times below are PostgreSQL execution times for a sampled run, with the working set already analyzed. They exclude network and application latency.

| Query | Execution time |
| --- | ---: |
| History page using the existing message-position index | 0.065 ms |
| Sync page using the existing revision index | 0.044 ms |
| Active membership lookup | 0.020 ms |
| Push fan-out eligibility | 2.165 ms |
| Cleanup candidate query before the trial index | 9.261 ms |
| Cleanup candidate query with `(expires_at, id)` | 0.095 ms |

The expiry query moved from a sequential scan and sort to an index scan. Phase 2 adds only that measured performance index. Installation uniqueness is a separate correctness constraint.

### Staged local load test

`server/scripts/staged-load.ts` used a single API replica with the production Compose CPU limit of 0.75 vCPU, a 48-member synthetic group, and an eight-connection runtime pool. Each active client attempted one 20-message HTTP history request and one acknowledged socket send per second. Stages lasted about nine seconds including the final requests. The Docker Desktop host was running an ARM64 build concurrently. Results characterize this local workload.

| Connected clients | HTTP / socket successes per second | HTTP p50 / p95 / p99 ms | Socket ACK p50 / p95 / p99 ms | Errors | Peak runtime DB connections |
| ---: | --- | --- | --- | ---: | ---: |
| 8 | 7.27 / 7.27 | 21.46 / 35.32 / 39.83 | 17.38 / 25.87 / 31.41 | 0 | 3 |
| 24 | 21.65 / 21.65 | 17.02 / 31.18 / 40.77 | 13.34 / 21.96 / 33.20 | 0 | 8 |
| 48 | 34.50 / 34.50 | 1201.18 / 1887.15 / 1911.54 | 577.13 / 1233.75 / 1299.14 | 0 | 8 |

At 48 clients, sampled peaks were 79.69% CPU and 102 MiB for the API, 38.89% and 81.15 MiB for PostgreSQL, and 3.17% and 3.91 MiB for Redis. The eight-connection runtime pool was observed at its configured ceiling. The 48-client latency marks saturation in this workload. Re-measure on Oracle under ordinary n8n and Hermes traffic before using these numbers for a production canary.

Live Firebase, physical devices, Oracle canary execution, and verification against an actual off-host backup destination remain separate release gates. The encrypted archive test used a simulated off-host directory and a disposable identity. [Deployment and recovery procedure](deployment.md#phase-2-native-ingress-and-operations)

## Phase 1 release hardening

The implementation branch is `codex/chatapp-phase-1`, based on `24dc9cb2ff66e8ce7c2e27dd73d32892f0c81e24`. The Oracle branch and the original Google-auth branch were preserved. Checks used Docker Desktop on Linux amd64 with Node 24.22.3, PostgreSQL 16 and Redis 7.4. Provider tests used synthetic credentials and HTTP responses. The Compose rehearsal used disposable projects, volumes and fixture accounts.

| Check | Verification |
| --- | --- |
| Automated tests | **103 passed, 0 failed.** `pnpm test` passed 44 tests and `pnpm test:integration` passed 59. This includes all 89 baseline tests. |
| Production builds | API TypeScript compile and Prisma Client generation succeeded. The unchanged web Dockerfile also built successfully. Base and beta Compose configurations parsed. |
| Fresh schema | Prisma validation passed and all 20 migrations applied. The fresh Compose database accepted writes through the restricted role and Prisma reported no drift. |
| Populated upgrade | Upgraded the 19-migration `24dc9cb` database and an older root-owned media volume. Liveness/readiness changed from `200/503` to `200/200`. Account IDs, password sign-in, an already-issued access token, two message IDs and positions, and attachment bytes and digest survived. |
| Database and container privileges | The API ran with UID/GID `1000:1000`. The runtime role was denied DDL and migration-ledger writes, had no table-truncation privilege, and could not assume the migration role. These checks passed on fresh, upgraded, and restored databases. |
| Secrets and release scripts | The credential upgrade preserved all four old secret files byte for byte and created two separate database role files. Bash syntax and Git whitespace checks passed. |
| Backup and restoration | The existing snapshot and restore flow recovered the populated upgraded database and private media in a fresh project. The restored API was ready and the same records, message positions, access token, and bytes verified. |
| Authorization regressions | Integration tests use PostgreSQL lock barriers for group removal, joining and leaving rooms, blocking, revoked sessions, and expiry during a write. An authorized Socket.IO recipient still receives a message created through REST. |
| Upload and provider regressions | Coverage includes concurrent, interrupted, oversize, quota and low-disk cases, stale-file reconciliation, sender OAuth refresh, permission and third-party credential errors, `429`, `5xx`, unregistered tokens, and notification expiry. |

Run `pnpm test`, `pnpm test:integration`, `pnpm build`, `pnpm db:validate`, and `pnpm db:drift` in a disposable environment. Integration files run sequentially because they share a database. The concurrency cases still use simultaneous operations and explicit database barriers. The first parallel-file run returned an account-deletion `409`. A later run hit the existing Google expiry test's database-clock wait limit. The wait margin was increased without changing its expiry assertion.

`FCM_DELIVERY_ENABLED` remains `false`. Oracle ARM64 and production verification, live Google and FCM credentials, push on real devices, broader rate limits, and shared-host capacity checks are separate release gates. See the [deployment and rollback procedure](deployment.md#phase-1-compose-installation-and-upgrade).

## Foundation verification

The source was exercised on Linux x86-64 with Node.js 22.18.0, pnpm 10.32.1, Prisma 6.19.3, PostgreSQL 16.15, Redis 7.4.7 and Caddy 2.10.2. The database and cache used disposable local credentials.

| Check | Observed result |
| --- | --- |
| Frozen dependency install, Prisma validation and client generation | Passed |
| TypeScript compilation | Passed |
| Core and HTTP tests | 14 passed |
| Database and Redis integration tests | 8 passed |
| Six simultaneous inserts with the same client message ID | One message persisted and five duplicates were rejected |
| Fresh PostgreSQL database | Both migrations applied |
| Second migration run / migration status / schema diff | No pending migrations, database up to date, no difference detected |
| API before schema migration | Liveness 200, readiness 503 |
| API with migrated database and authenticated Redis | Liveness and readiness 200 |
| Caddy validation and loopback HTTP proxy | Site block validated and both proxied endpoint bodies matched |
| Stop Redis, then restart it | Liveness 200 throughout the sampled outage, readiness 503 during the outage and 200 after reconnect |
| Stop PostgreSQL, then restart it | Liveness 200 throughout the sampled outage, readiness 503 during the outage and 200 after reconnect |
| SIGTERM after recovery | Clean process exit with status 0 |

GitHub Actions configuration and shell syntax were checked locally during the foundation milestone.

## Backend release verification

The Linux production API and web images built successfully. The backend passed 15 core and HTTP tests and 22 integration tests against disposable PostgreSQL 16 and Redis 7.4 containers.

| Check | Observed result |
| --- | --- |
| Fresh migrations and upgrade from the ten-migration beta schema | All 18 migrations applied. Prisma found no schema drift. |
| Upgrade with an existing chat message | The original ID and position survived. The sync endpoint returned subsequent edits. |
| Device revocation and account changes | Old access and refresh tokens were rejected. Account deletion removed personal records and retained the peer's messages. |
| Groups and reconnect | Invite limits and roles were enforced. Removed members lost history access. Edits, reactions, and personal deletions synchronized. |
| Private media and stories | Tests covered oversize and invalid files, range requests, forwarding, audience checks, blocks and expiry. |
| Notifications and administration | A test transport exercised durable retries. Mutes, read positions and blocks prevented dispatch. Admin routes enforced the configured privilege. |
| Direct calls | Two local WebSocket clients established signaling. Call history was private, and blocking ended the selected call. |
| Compiled web proxy | Secure HttpOnly cookies, device listing, story publishing and password-change cookie clearing passed. |

These checks used local infrastructure. Firebase delivery to a real device and TURN relay between Wi-Fi and cellular clients require separate environment verification.

## Chat UI and calling verification

The production web build was exercised in Chromium at desktop, tablet, 375 px phone, and phone landscape sizes. The browser checks covered sending and replying, forwarding, both deletion scopes, saving a profile, notification preferences, device revocation, group invitation redemption, and publishing a story.

For the direct-call test, each browser ran on its own isolated Docker network. Both fetched short-lived credentials from Chatapp's `/v1/calls/ice` API. With WebRTC forced to use relay candidates, each browser selected a Coturn UDP relay pair and received audio RTP. In the video test, both browsers also decoded video frames. Both calls appeared in call history. A physical phone on cellular data remains a separate test.

### LiveKit capacity sample

LiveKit 1.13.11 ran locally with a two-CPU and 1 GiB container limit. The official LiveKit CLI 2.20.1 ran each VP8 workload for 25 seconds with the 3×3 subscriber layout. CPU and memory peaks below are sampled Docker readings. Throughput is the CLI's combined receive bitrate across subscribers.

| Audio and video publishers | Subscribers | Tracks received | Packet loss | Sampled peak CPU | Sampled peak memory | Subscriber throughput |
| --- | --- | --- | --- | --- | --- | --- |
| 3 | 3 | 18 of 18 | 0% | 21.7% | 80 MiB | 14.0 Mbps |
| 6 | 6 | 72 of 72 | 0% | 39.5% | 115 MiB | 25.4 Mbps |

These measurements come from Docker Desktop on a local x86-64 host. Benchmark the Oracle VPS during normal n8n and Hermes activity before enabling group video there. [LiveKit load-test reference](https://docs.livekit.io/reference/developer-tools/livekit-cli/perf/)
