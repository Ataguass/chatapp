# Backend verification

See the [Phase 5 release verification](phase-5-verification.md) for group calling, local media and messaging measurements, the Android harness and outstanding release gates.

See [Phase 4 direct calling](direct-calling.md) for the Google contention investigation, call lifecycle checks, restore evidence, and the physical-device release matrix.

## Phase 3 performance, Google and push verification

Phase 3 uses Phase 2 commit `58f6c5c949a4a89cb1b020f78f3d405383a17cb4`. No new database migration was added. PostgreSQL retains the message-position trigger and the account, session, membership and direct-chat locking rules. Changes were exercised with isolated data and fixtures. The Google and FCM server tests used simulated providers.

| Check | Evidence |
| --- | --- |
| Automated regression | All 108 Phase 2 tests and eight new tests passed on the final Linux amd64 run. `pnpm test` passed 49 tests and `pnpm test:integration` passed 67. TypeScript compiled and Prisma validation, deployment, drift and shell syntax checks passed. Earlier runs returned an intermittent `500` in existing Google expiry-lock tests. The final rerun passed both tests. Failed assertions now include the response body to make a recurrence diagnosable. |
| Production builds and ARM64 | The Linux amd64 web and API images built. Buildx produced the final Linux ARM64 API image. In emulation it applied all 22 migrations with zero drift, ran as UID `1000`, passed bearer registration and authentication, delivered a committed message to an authorized socket, and shut down cleanly. |
| Room membership and current bearer | A database lock held during membership removal blocked the queued recipient check. The removed socket received neither message. An authorized peer received both in order. A separate test verified that refreshing the bearer excluded an older connected socket while the current bearer received the committed message. |
| Google identity | The tests cover enrollment, sign-in, explicit password-protected linking, unlinking, recovery, continued password sign-in, and existing session continuity. Matching email did not grant a link. Two competing accounts claiming the same provider subject produced one link. The last authentication method stayed attached. Invalid, expired, wrong-audience, wrong-issuer, revoked, disabled and replayed proofs were rejected. |
| FCM HTTP v1 | Simulated responses cover one renewal after `401`, credential failures including `403`, transient `408`, `429` and `5xx`, unregistered-token cleanup and expiration before HTTP. Concurrent sends shared the OAuth bearer. Payloads carried generic text and allowlisted IDs. Repeated attempts for the same message kept the same Android and web notification tag. |
| Persistent queue | A separate worker process was killed after leasing two installations. Before lease expiration neither was reclaimed. After fixture-driven expiration, competing workers claimed each installation once and removed the invalid token. Regression tests also cover retry timing, preferences, mute, blocking, group removal, revoked devices, account deletion and token replacement. |
| Android emulator | Both debug APKs built with Gradle 8.9 and JDK 17. The Pixel 6 API 36 emulator ran one instrumentation test in each of three conditions against the final API image. All three passed. The test covered native password signup and sign-in, bearer rotation, device revocation, logout, and simulated notification routing followed by real API sync. Denied and granted notification states were asserted. Reinstall generated a new installation UUID. |
| Database and recovery | The 22 existing migrations applied to a fresh database with zero Prisma drift. A populated fixture from the 20-migration release upgraded with the original account IDs, password, session, message IDs and positions, and private media bytes. The encrypted backup restored these into a clean project. Missing referenced media led to readiness `503`. Runtime privileges and API UID `1000` were verified. |

### Pool diagnosis

The benchmark used one API at 0.75 vCPU and 768 MiB, PostgreSQL at one vCPU and 1,536 MiB, Redis at 0.25 vCPU and 256 MiB, and synthetic clients in a shared group. Each client attempted one 20-message history page and one acknowledged Socket.IO send per second, with a staggered start and eight seconds of traffic. Each pool started from a fresh API process. These are short local measurements on Docker Desktop. Compare them with a subsequent Oracle canary under ordinary n8n and Hermes activity.

| Baseline pool slots | 8 clients HTTP / ACK p95 (ms) | 24 clients HTTP / ACK p95 (ms) | 48 clients HTTP / ACK p95 (ms) | 48-client PostgreSQL lock-wait samples |
| ---: | ---: | ---: | ---: | ---: |
| 4 | 42.11 / 39.63 | 134.85 / 96.92 | 1,289.52 / 705.17 | 7 / 79 |
| 8 | 41.81 / 39.33 | 305.04 / 207.73 | 1,378.18 / 811.76 | 40 / 78 |
| 12 | 33.30 / 24.64 | 96.93 / 92.86 | 1,398.02 / 861.77 | 51 / 78 |

All three pools reached their configured connection count at 48 clients. The eight-slot API recorded 18 waiting queries at the closing snapshot and averaged 72.4% of one vCPU against a 75% cap, with 146.9 MiB RSS. Transaction admission p95 was 696.30 ms, the transaction body was 156.30 ms and socket send handling was 804.98 ms. The authorization and fan-out authorization p95 figures were 81.44 and 71.59 ms. Emit time alone was 3.28 ms p95. The stage recorded more than 1,000 membership SELECTs despite completing 344 sends, and roughly 900 separate user and session SELECTs. Socket budget p95 was 8.31 ms. API event-loop p95 of 80.74 ms coincided with the CPU ceiling. A larger pool increased contention on the conversation row updated by the message-position trigger. With 4, 8 and 12 slots, message insert query p95 was 22, 99 and 181 ms respectively. No baseline stage reported failed HTTP requests or ACKs.

The optimization consolidated bearer and group authorization queries, aggregated reaction summaries in one query, reduced duplicate history reads and batched locked recipient checks and Socket.IO encoding. Direct-chat pair locking and the message-position trigger were retained. The default pool remains eight. In a separate 25,000-row PostgreSQL fixture, comparing a `text` parameter against the fixed-width token hash scanned all rows in 6.893 ms. Casting the parameter to `char(64)` used the existing unique index and took 0.041 ms. Raw bearer predicates in authentication, membership access and fan-out now use the matching type. Room events queue in bounded per-conversation batches. When the live delivery queue fills, the database remains authoritative and clients can recover message state through the existing sync API.

### Before and after at eight pool slots

| Clients | Baseline HTTP / ACK p95 (ms) | Final HTTP / ACK p95 (ms) | Final HTTP / ACK successes | Final PostgreSQL lock-wait samples |
| ---: | ---: | ---: | ---: | ---: |
| 8 | 41.81 / 39.33 | 24.16 / 21.38 | 64 / 64 | 0 / 77 |
| 24 | 305.04 / 207.73 | 19.17 / 17.46 | 192 / 192 | 0 / 79 |
| 48 | 1,378.18 / 811.76 | 381.65 / 253.51 | 384 / 384 | 8 / 79 |
| 64 | — | 24.22 / 22.01 | 512 / 512 | 1 / 79 |
| 100 | — | 1,638.61 / 1,006.76 | 636 / 636 | 68 / 79 |

All final stages reported zero failed HTTP requests and ACKs. The 64- and 100-client stages used separate synthetic groups. The 100-client stage used two disposable network sources and retained the API's per-source limits. Throughput at 100 clients reached about 70.8 operations per second on each transport and latency rose substantially. The 64-client result was faster than the 48-client result in this sample. These short, separately seeded stages do not establish a production capacity ceiling.

At 48 clients, earlier optimized runs measured 53.90 / 54.90 ms and 242.62 / 181.23 ms. The final run met the Socket.IO ACK target of 300 ms. HTTP p95 exceeded the 200 ms target in two of the three optimized runs, including the final run. In that final run, average CPU was 48.7% of one vCPU, RSS was 144.6 MiB, and event-loop p95 was 30.92 ms. Authorization and fan-out authorization p95 fell to 4.86 and 8.27 ms. Measured transaction entry p95 fell to 126.62 ms. The Prisma connection-acquisition histogram recorded about 467 ms average wait in the baseline and 12 ms in the final stage, based on stage-start and stage-end counter deltas. The histogram bucket containing p95 had an upper bound of 1,000 ms in the baseline and 500 ms in the final stage. These bounds are distinct from the application's directly timed transaction admission.

### Changed files

| Files | Reason |
| --- | --- |
| `server/src/modules/auth/service.ts`, `server/src/modules/auth/account-lock.ts`, `server/src/modules/messages/service.ts` | Consolidate indexed bearer lookup and locked group access. Keep direct-chat locking, preserve history visibility, and aggregate reactions in one query. |
| `server/src/realtime/gateway.ts` | Share locked recipient checks across a bounded batch, encode each event once, and require the current bearer for recipient authorization. |
| `server/src/infrastructure/performance.ts`, `server/src/infrastructure/operations.ts`, `server/src/infrastructure/services.ts`, `server/src/config/settings.ts`, `server/src/index.ts`, `server/prisma/schema.prisma`, `server/scripts/staged-load.ts`, `docker-compose.yml` | Add opt-in private phase timings, Prisma pool metrics and PostgreSQL lock sampling. The Prisma generator flag changes diagnostics only. |
| `server/src/modules/notifications/service.ts`, `server/src/infrastructure/firebase-credentials.ts`, `infrastructure/docker-compose.firebase.example.yml` | Keep message data private, use notification replacement tags, retry provider timeouts, and enforce separate Auth and FCM principals. |
| `server/test/core/push-provider.test.ts`, `server/test/integration/backend.test.ts`, `server/test/integration/google-auth.test.ts`, `server/test/integration/push-worker.test.ts` | Cover provider behavior, room revocation, Google identity races, and worker recovery. |
| `integration/android/`, `docs/api.md`, `docs/deployment.md`, `docs/verification.md` | Supply the disposable Android harness, sync behavior, release and rollback procedures, and evidence. |

### External release checks

Phase 3 provider and device readiness requires authorized access to the Firebase project, two separately scoped service accounts, an isolated HTTPS endpoint with Firebase Android registration for the harness, a physical Android device, and a second test installation. These checks cover real Google proofs, FCM token registration and rotation, foreground and background delivery, delivery after ordinary process termination, force-stop behavior, permissions, notification taps and multiple installations. Production delivery stays disabled. Apple signing and APNs verification are deferred. The Oracle canary and an actual off-host backup destination remain separate release checks. See the [deployment and rollback runbook](deployment.md#phase-3-provider-verification-and-rollback) and [Android test matrix](../integration/android/README.md#live-provider-setup).

### Acceptance checklist

- [x] Phase 1 and Phase 2 history preserved and a dedicated Phase 3 branch created.
- [x] Tested multiple pool sizes and measured acquisition, transaction, PostgreSQL, authorization, fan-out, socket handler and process timing.
- [x] Repeated the 8, 24 and 48-client workloads and ran 64 and 100-client stages.
- [x] Met the 300 ms Socket.IO ACK p95 target at 48 clients in the final local run.
- [ ] Consistently meet the 200 ms HTTP p95 target at 48 clients. The final local run measured 381.65 ms.
- [x] Preserved session, membership, block, idempotency and message-position rules in local regression tests.
- [x] Verified Google enrollment, sign-in, link, unlink, recovery, invalid tokens and concurrent claims with simulated provider proofs.
- [x] Verified FCM authentication, retry and privacy with simulated responses and persistent lease recovery against PostgreSQL.
- [x] Built and exercised the Android harness on an emulator with a real disposable backend and synthetic notifications.
- [x] Validated separate read-only secret declarations and the disabled FCM default in Compose.
- [x] Ran 116 backend tests, TypeScript compilation, Prisma validation, and schema drift and protocol compatibility checks.
- [x] Built production images and ran the ARM64 database, authentication and Socket.IO smoke test in emulation.
- [x] Rehearsed the populated database upgrade and encrypted restore. Existing data, sessions and contracts remained compatible in the fixtures.
- [ ] Execute the Google and FCM provider checks using authorized staging credentials.
- [ ] Verify physical Android delivery in each lifecycle state and on multiple installations.
- [ ] Measure the Oracle canary and verify the actual off-host destination during an approved window.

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
