# Phase 5 release verification

Phase 5 branches from `ae9b954` on `codex/chatapp-phase-4`. The initial two runs of that exact checkout each passed 123 of 124 tests, with different timing-sensitive fixtures failing. The fixture-only baseline rerun passed all 124. The changes use a monotonic deadline in the Google lock fixture and explicitly mark a synthetic declined push job due before testing its dispatch.

## Implementation and changes

| Area | Files and rationale |
| --- | --- |
| Group calls | [Lifecycle service](../server/src/modules/group-calls/service.ts), [REST router](../server/src/modules/group-calls/router.ts), [LiveKit provider](../server/src/modules/group-calls/provider.ts) and [settings](../server/src/modules/group-calls/settings.ts) add persistent call state, serialized admission, room-scoped tokens, provider reconciliation and resource limits. |
| Direct call recovery | [History recovery](../server/src/modules/calls/history.ts) and [direct call lifecycle](../server/src/modules/calls/lifecycle.ts) complete a one-time restart reconciliation before new direct calls. An accepted call cannot evade recovery when its database timestamp appears newer than the API's startup clock. The [native restart regression](../server/test/integration/native.test.ts) simulates that clock difference. |
| Durable data | [Prisma schema](../server/prisma/schema.prisma) and [one additive migration](../server/prisma/migrations/20261127000300_group_calls/migration.sql) add five tables for calls, participants, invites, webhook IDs and push jobs. Triggers retire affected rooms within the transaction that changes group membership or permissions, blocks, session revocation or group deletion. Existing records keep their original tables, IDs and positions. |
| Database privileges | [Role provisioning](../infrastructure/scripts/configure-chatapp-database.sh) adds the queue and group-table grants needed by runtime handlers and revocation triggers. [Readiness](../server/src/infrastructure/services.ts) checks that the runtime can read the new tables after migration. |
| Transport and privacy | [API wiring](../server/src/app.ts), [runtime](../server/src/index.ts), [abuse budgets](../server/src/infrastructure/abuse-limits.ts) and [gateway](../server/src/realtime/gateway.ts) add a private signed webhook and authorized hint delivery. [Group push worker](../server/src/modules/group-calls/push.ts) and [FCM sender](../server/src/modules/notifications/service.ts) reuse the sender and lease pattern for state-checked, expiring device wake-ups. |
| Versions and contracts | [Pinned server dependency](../server/package.json), [lockfile](../pnpm-lock.yaml), [shared types](../packages/shared-types/index.d.ts), [generator](../server/scripts/contracts.mjs), [OpenAPI](../server/contracts/openapi.json) and [Socket.IO schema](../server/contracts/socketio.json) define the group calling interfaces. |
| Regression and mobile | [LiveKit provider tests](../server/test/core/group-call-provider.test.ts), [contracts](../server/test/core/contracts.test.ts), [backend integration](../server/test/integration/backend.test.ts), [group tests](../server/test/integration/group-calls.test.ts), [Google baseline fixture](../server/test/integration/google-auth.test.ts), [push baseline fixture](../server/test/integration/push-worker.test.ts) and the [Android harness](../integration/android/README.md) check compatibility, calling and notification behavior. |
| Operations | [LiveKit staging files](../infrastructure/livekit), [native integration](group-calling.md) and [deployment and rollback](group-call-operations.md) document how to measure, operate and stage the optional SFU. |

## Local functional verification

| Check | Result |
| --- | --- |
| Automated regression | 134 tests passed on Linux amd64, with 55 core/HTTP and 79 integration. Coverage includes direct calls, durable group calls, admission and revocation, API/Socket.IO contracts, authentication, media, stories and notification workers. |
| Production builds and database | The amd64 API and web production images built. TypeScript compilation, Prisma validation, fresh application of all 25 migrations and schema drift checks passed. The ARM64 API smoke in emulation exercised migrations, zero drift, UID 1000, durable direct call authentication and the default-disabled group flag. |
| Production database roles | The release applied all migrations as the non-superuser migration role, then ran the production-mode API under the restricted runtime role. Verified readiness, room creation and media join, signed webhook writes, and room deletion triggered by removing a member. The test checked runtime access to the call queue and exclusion from schema creation, migration-ledger writes and membership in the migration role. |
| Upgrade and restore | A populated Phase 4 database upgraded from 24 to 25 migrations. An age-encrypted local PostgreSQL and media archive decrypted to matching snapshot checksums and restored into an empty disposable target. Verified the original account ID, password sign-in, pre-migration bearer, message ID and position, attachment and story media checksums, and direct and group call history. The remote storage location and its credentials remain part of staging and production verification. |
| Dependencies | `pnpm audit --prod --json` returned zero advisories from the configured npm registry. OS image and non-npm provider scans were outside this dependency check. |
| PostgreSQL and Redis failure | The disposable local drill stopped each separately. Readiness and authenticated call access returned `503`, liveness stayed `200`, and readiness and access recovered when the dependency returned. |
| API and LiveKit process restart | A disposable group call and bearer survived an actual API restart. With the SFU stopped, readiness and message writes still passed and new room creation returned `503`. Restarting the SFU marked its former room `room_lost` and a new room and grant worked. |
| Provider simulation | Tests used the LiveKit SDK with local HTTP fixtures and a simulated lifecycle adapter. Checked narrowly scoped grants, malformed or expired webhook authorization, duplicates and delayed events, room service timeouts, durable retry after a failed deletion, membership/device revocation, blocking, group deletion, and synthetic push eligibility. |
| Real local LiveKit and Chromium | Two headless Chromium clients connected with synthetic microphone and camera. Chatapp synchronized presence, media identities and track state. A fresh API grant rejoined after disconnect, and the running SFU returned `401` for a correctly signed fixture grant expired beyond its clock tolerance. Member removal disconnected media in 179 ms in the first run and 190 ms in the release run. The old room grant failed and an ordinary message write still succeeded. The release run recorded 12 signed SFU webhook events. |
| Contract compatibility | Compared both generated contracts with `ae9b954`. Every existing REST path and schema and every existing Socket.IO event and definition matched. The generated files passed the regeneration check. |
| Online Socket.IO invitation | A live socket outside the group room received the invitation and loaded the pending REST state. After the socket subscribed to the conversation, canceling emitted a call update and REST returned `canceled`. |
| Android | Debug and instrumentation APKs built with JDK 17. The final release API passed all three tests on an API 36 emulator with notification and media permissions denied, and again with permissions granted. Group admission, participant lookup, leave and a stale simulated wake-up used the disposable API. An intervening rerun received a room-creation `503` during parallel local builds. The final run explicitly waited for its LiveKit fixture to become healthy. |

## Local LiveKit capacity

Docker Desktop ran LiveKit v1.13.11 with a 0.75 CPU and 512 MiB cap. Each row used a 20-second synthetic audio/video sample with the pinned LiveKit CLI. Media counters are before/after differences. Join is mean SFU signaling latency. Jitter and RTT are track-report means, pooled across directions and track types. Room create includes the Docker CLI startup. Cleanup starts at load-client completion and includes polling and the departure timeout.

| Rooms × total participants | Media publishers + subscribers per room | Received tracks | Loss | Room create | Join mean | Jitter / RTT mean | Peak CPU / RAM | Media ingress / egress | Cleanup |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 × 3 | 2 + 1 | 4/4 | 0% | 905 ms | 7.33 ms | 23.29 / 1.23 ms | 8.59% / 24.69 MiB | 4.76 / 2.71 MB | 7.75 s |
| 1 × 6 | 3 + 3 | 18/18 | 0% | 569 ms | 1.67 ms | 18.84 / 1.21 ms | 12.80% / 39.80 MiB | 6.73 / 11.72 MB | 5.71 s |
| 1 × 10 | 5 + 5 | 50/50 | 0% | 719 ms | 2.20 ms | 31.28 / 1.52 ms | 22.38% / 57.13 MiB | 12.02 / 35.52 MB | 13.96 s |
| 2 × 3, fresh SFU | 2 + 1 | 8/8 total | 0% | 723 and 1,155 ms | 5.50 ms | 61.89 / 1.07 ms | 14.47% / 32.38 MiB | 9.30 / 5.42 MB | 1.99 s |

The first two-room attempt immediately following the ten-participant stage failed its second room admission with `could not find any available nodes`. The fresh two-room run succeeded and both rooms cleaned up. Subscriber receive rates were 1.1, 4.5 and 13.0 Mbps for the single-room stages, and approximately 2.2 Mbps total for the fresh two-room stage. The Chromium smoke separately measured 66 ms for REST room creation, 43 ms for two concurrent REST grants and 347 ms for two WebRTC connections. These short samples covered synthetic media carriage in the local network. Sustained call quality, bandwidth and capacity on Oracle and cellular networks remain unmeasured.

### Messaging alongside media

The Phase 3 workload sent eight HTTP messages and eight Socket.IO sends per client, per stage. Each media stage used one six-connection LiveKit room. Each run used a single API with the Phase 3 database pool setting for the benchmark and separate PostgreSQL, Redis and LiveKit CPU limits.

| Concurrent messaging clients | Messages per path per run | Group off HTTP / ACK p95 | With six media connections HTTP / ACK p95 |
| --- | ---: | ---: | ---: |
| 8 | 64 | 28.22 / 26.72 ms | 26.53 / 25.37 ms |
| 24 | 192 | 25.42 / 23.28 ms | 27.15 / 25.27 ms |
| 48 | 384 | 29.75 / 29.30 ms | 84.97 / 104.56 ms |

Both variants reported zero failed writes and ACKs. At 48 messaging clients, p95 rose by 55.22 ms for HTTP and 75.26 ms for Socket.IO while median latency rose about 1 ms. Six of 79 PostgreSQL samples observed lock waits with media and zero of 79 did with group calling off. This was one sequence of short local stages while other local verification work was active. Before enabling group calls, compare repeated host windows under representative n8n and Hermes load.

## Release readiness

| Scope | Status and acceptance evidence |
| --- | --- |
| Implementation | Group calling, invitations, authorization, cleanup, client contracts and local tooling implemented in the Phase 5 branch. Runtime defaults keep group calling and FCM off. |
| Local verification | Automated suite, disposable database upgrade and encrypted restore, pinned LiveKit, mixed capacity and Android emulator were exercised. Staging Compose validation, read-only inventory script syntax, and a local restricted SFU startup with the staging template passed. The separate OS image audit, off-host backup target and physical-device cases remain open. |
| Staging verification | Pending an isolated HTTPS/WSS environment with private webhook delivery, an authorized staging FCM sender and Google identity setup, physical Android devices on Wi-Fi and cellular, and validated ICE/TURN, relay, permissions and background behavior. Repeat elapsed token expiry there with synchronized clocks. The local timed browser attempt gave inconsistent results, so the expiry check above used an already-expired signed fixture. See the [device matrix](../integration/android/README.md#group-calls). |
| Oracle production | Pending separate approval, refreshed read-only host inventory and VNIC metrics, sustained shared-host workload canary, Prisma runtime-role grants, Caddy/TLS and firewall validation, encrypted off-host restore and versioned image checks. Leave group calling and delivery disabled. |
| iOS | The API and realtime contracts are usable by future native clients. APNs, signing and real-device media remain open. This phase involved no Apple Developer membership. |

The [operations runbook](group-call-operations.md) covers host inventory, flags, release images, staged deployment, monitoring, rollback and recovery.
