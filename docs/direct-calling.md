# Phase 4 direct calling

Phase 4 branches from `c67765c` on `codex/chatapp-phase-3`. The live Google and FCM release gates carry forward. Production FCM stays disabled.

## Authentication prerequisite

The Phase 3 expiry tests deliberately block the Google replay-marker INSERT and signup-grant DELETE on PostgreSQL locks while their credentials approach expiration. The original intermittent runs showed HTTP `500` at around the Prisma transaction limit. Reproducing both lock paths past the deadline against the unchanged Phase 3 API produced two HTTP `500` results with Prisma `P2028`. A Google-confirmed recovery-code mutation also encountered a `500` in the first targeted rerun. The fault was an unhandled interactive transaction deadline reached during database lock contention. The original tests relied on the transaction remaining usable after the PostgreSQL lock cleared.

Google proof and grant transactions now use PostgreSQL's transaction-local four-second lock budget. That is shorter than the existing five-second default transaction deadline. On a lock-budget or closed-transaction error, the transaction rolls back. If the scoped proof or grant expired, the API returns its existing `401` error. Otherwise it returns `503 auth_temporarily_unavailable` with the normal retry header on the production HTTP handler. The fallback uses PostgreSQL's clock when the application clock lags. The test checks both requests finish while a separate transaction still holds the locks and can retry after release without either proof having been spent. The existing expiry regressions still require `401` and assert there is no unauthorized session, account, or recovery-code write.

The local API build passed TypeScript compilation, Prisma validation and migration drift checks, 49 core/HTTP tests, and 68 integration tests. This includes all 116 baseline tests and one new contention test. These checks use PostgreSQL and Redis in disposable Docker containers with simulated Firebase proofs.

Five concurrent test workers each ran ten repetitions of both original PostgreSQL expiry-lock tests with independent fixture accounts and explicit lock-wait checks. Linked sign-in passed 50 of 50 and signup passed 50 of 50. The release gate therefore covers 100 successful expiry-lock executions. The recovery-code expiry regression and the new sustained contention test passed in the full suite.

## Existing implementation

| Component | Current behavior at the Phase 3 baseline | Phase 4 dependency |
| --- | --- | --- |
| `server/src/realtime/calls.ts` | Validates SDP and ICE messages, routes voice and video signaling to a single accepted socket, and sends existing incoming, accepted and ended events. Keeps active call ownership and the 45-second ring timer in memory. Returns `call_peer_offline` when the recipient has no eligible socket and ends active calls on disconnect. | Keep the event envelopes and bounded signaling payloads. Resolve participants and select the winning device within a database transaction. Explicitly define socket resume and process restart behavior. |
| `server/src/modules/calls/history.ts` and `server/prisma/schema.prisma` | Persists participant-scoped history with start, acceptance and end timestamps. `accept` updates history before signaling rechecks authorization. End writes occur asynchronously. Startup lazily marks unfinished records as interrupted. | Reuse the rows and existing history routes. Make invitation and transition writes authoritative and preserve existing history data. |
| `server/src/modules/calls/ice.ts` and `router.ts` | Authenticated `/v1/calls/ice` issues HMAC credentials with ten-minute expiry. Relay configuration is independent of signaling. | Keep short-lived credentials and add a disposable UDP/TCP/TLS and forced-relay verification matrix. |
| `server/src/modules/notifications/worker.ts` | PostgreSQL-backed message push leases enforce current eligibility and retry with jitter. The message data contract contains only IDs and generic text. | Add call wake-up and missed-call jobs with call-specific expiry and authorization at dispatch. The client always fetches authoritative invitation state before ringing. |
| `integration/android` | Authenticates using Android bearer tokens, stores a stable installation ID and handles generic message notifications. | Extend the test harness with invitation and history operations and lifecycle checks. Keep live background delivery and network changes in the physical-device gate. |

## Implementation sequence

1. Add durable state and device ownership columns to existing call rows. Add a separate PostgreSQL queue for call notifications. Backfill legacy states from history and preserve history response fields. Rehearse migration and rollback.
2. Apply session and direct-conversation authorization inside each mutation. Use ordered participant locks and row transitions for concurrent starts and acceptance. Test duplicate IDs, both directions of simultaneous calls, blocking, revocation, expiry, cancellation, and terminal idempotency.
3. Bridge existing Socket.IO start, accept, end and signal events to the durable service. Add explicit rebind on reconnect with bounded interruption windows. Keep the existing offer, answer and ICE validation. Treat media connectivity as a client report. An API restart terminates active signaling state consistently.
4. Add invitation retrieval and narrow lifecycle endpoints, update generated contracts, and extend the Android harness. Verify HTTP and socket contracts, push privacy, stale notification handling and history privacy.
5. Verify Coturn security, latency and resource use against local fixtures. Rehearse backups and an ARM64 API smoke. Document the two-device release matrix separately from emulator, injected notification and forced relay results.

## Durable lifecycle

| State | Transition and meaning |
| --- | --- |
| `initiated` | The server reserves the participant pair. A successful start moves to `ringing` in that same transaction. |
| `ringing` | The 45-second invitation is available to the recipient. PostgreSQL owns the deadline even when push delivery is delayed or absent. |
| `accepted` | One recipient device won the atomic acceptance. Competing devices receive `call_unavailable`; the winner can retry the acceptance. Selected devices have 20 seconds to attach or resume. |
| `connecting`, `connected` | A selected device can report negotiation or media loss. Both selected devices must report `connected` before the server records it. This state is a client report and provides no independent media proof. |
| `declined`, `canceled`, `ended` | Decline is recipient-only while ringing. Cancel is caller-only from the selected calling device while ringing. End is available on either selected device. Replays of a successful terminal command do not create a second transition. |
| `busy` | A new call UUID collided with another active call for one of its participants. The attempt is terminal and visible in private history. |
| `missed`, `expired` | The sweeper records an unanswered ring as missed. An acceptance request reaching the locked row after its deadline marks the invitation expired. Both timeout outcomes may enqueue a missed call notification. |
| `failed` | A block, selected-session revocation, reconnect timeout, or API restart invalidates active signaling. Existing history reason codes still describe the terminal outcome. |

`POST /v1/calls` takes `{ callId, conversationId, kind }`. Use one UUID per attempt and retain it for retries. The response is `201` when created or `200` when the same calling installation retries the same operation. An incompatible reuse returns `409 call_id_used`. The direct conversation and both participants must remain eligible at start. `GET /v1/calls/invitations` discovers pending calls on open or reconnect. `GET /v1/calls/{callId}/invitation` returns state, the exclusive expiry, and whether the caller's own device is selected. Only `ringing` with an unexpired deadline is actionable.

Use `POST /v1/calls/{callId}/accept`, `/decline`, `/cancel`, `/end`, `/resume`, `/connecting`, and `/connected` for state transitions. Keep the same bearer and call UUID on a retry and honor `Retry-After`. `401` means current session authorization failed, `403` means membership, blocking, role or selected-device authorization denied the request, `404` hides other users' invitations, and `409 call_unavailable` means the transition lost a race, the invitation expired, or another device was selected. The existing history paths and response fields remain available. Device identifiers, session identifiers, SDP and ICE candidates are excluded from history responses.

`call:start`, `call:incoming`, `call:accept`, `call:accepted`, `call:signal`, and `call:end` use their previous wire envelopes. A start with zero online devices now succeeds as a durable invite. Connected devices that lose acceptance receive `call:ended` with `answered_elsewhere`. Call `call:resume` from a connected socket on a selected device to rebind it before the deadline. The peer receives `call:resumed` and may renegotiate. Restart ICE with a fresh offer on the selected caller socket and use the existing offer, answer and candidate payloads. The current browser may end its media on signaling disconnect, so backend resume coverage and local relay coverage are separate from a Wi-Fi/cellular handoff claim. Following an API restart, unexpired pending invitations remain discoverable and previously accepted calls become `failed` with `interrupted`. A client process that terminates must retrieve the invitation or history when it opens again. [WebRTC ICE restart](https://www.w3.org/TR/webrtc/#dom-rtcpeerconnection-restartice)

## Call wake-ups

The existing FCM HTTP v1 sender consumes durable call jobs after checking current membership, blocking, preferences, token ownership and active sessions. Eligible offline installations receive an expiring data-only `{ type: "incoming_call", callId }` hint. Online devices use Socket.IO. `{ type: "missed_call", callId }` uses generic text. The queue never sends caller identity, media kind, message text, SDP, or ICE candidates. Because an in-flight provider request can outlast cancellation or acceptance, a receiver always fetches authoritative state before ringing. Push is best effort. A client that missed the event discovers the call through the pending endpoint. Notification tags replace duplicate display entries when the platform supports replacement.

## Deployment and rollback

Use the existing single-API deployment, database role separation, backup and readiness procedure. Both migrations are additive. The first backfills state from existing call history. The second creates the call notification queue. Before an approved rollout, take an encrypted stopped-writer backup. Apply the migrations using the migration role, verify schema drift and runtime grants, and exercise both existing history and new invitation endpoints. Keep production FCM disabled. Check the shared VPS services during the approved canary. For a code rollback, stop the candidate and restore the Phase 3 API and web images against the existing volumes. Leave the additive schema and all call history in place. Pending Phase 4 calls cease ringing under the Phase 3 client. Use the existing encrypted restore workflow in a fresh project if data recovery is needed. [Deployment runbook](deployment.md)

### Coturn on Oracle

Use the [private Coturn configuration template](../infrastructure/coturn/turnserver.oracle.conf.example) with the VNIC private address, public IPv4 mapping, a dedicated DNS hostname, real TLS files, and a dedicated shared secret stored outside Git. The API mounts the same secret read-only and publishes `turn:TURN_HOSTNAME:3478?transport=udp`, `turn:TURN_HOSTNAME:3478?transport=tcp`, and `turns:TURN_HOSTNAME:5349?transport=tcp` in `CALL_ICE_URLS`. It issues ten-minute credentials through authenticated `/v1/calls/ice`. Treat the expiry as the deadline for establishing a new allocation. Allow UDP and TCP 3478, TLS over TCP 5349, and UDP 49160–49259 in the Oracle network and host firewall. The TCP and TLS URLs carry the client-to-TURN leg, with UDP media relay endpoints. The quota bounds allocations and per-direction bandwidth on the shared VPS. Private, loopback, link-local, and multicast peers are blocked by the template or Coturn's defaults. Validate the configured release and relay addresses before approving any firewall changes. [Coturn configuration](https://github.com/coturn/coturn/blob/master/examples/etc/turnserver.conf)

## Physical Android verification

Run in isolated staging with two physical Android devices and an additional installation of the callee's account for the multi-device case. Record device and OS versions, network, provider state, selected candidate types and the final history reason. Keep production push disabled. [Android call notification styles](https://developer.android.com/develop/ui/views/notifications/call-style) · [Android foreground-service requirements](https://developer.android.com/develop/background-work/services/fgs/service-types)

| Check | Expected observation |
| --- | --- |
| Wi-Fi to Wi-Fi, Wi-Fi to cellular, cellular to cellular | Audio and video flow both ways. Record the chosen ICE pair and signaling times. |
| Forced relay | Verify both audio and video over UDP. Repeat using the TCP and TLS TURN client transports where the devices and networks support them. |
| Network switching and ICE restart | Rebind within the 20-second window. Record whether media recovers and how long it takes. If the deadline passes, verify failed history and no stale invite. |
| Incoming call in background or after normal process termination | The real FCM hint leads to a fresh state lookup before a notification or ringing. Force-stop is a separate Android case. |
| Cancel before delivery, expiry, and missed call | Delayed hints for canceled and expired calls never ring. Missed notices and private history still work. |
| Two callee installations | One acceptance commits. The other connected device stops showing an incoming call. An offline device with a stale hint rejects it after fetching state. |

The Android development harness exercises permission requests and generic notifications. It uses no background microphone or camera access, foreground service, full-screen intent, or native media pipeline. A physical Android media and background-ringing implementation remains a release gate.

## Local performance

`server/scripts/staged-calls.ts` used four concurrent pairs. It discarded one warm-up call per pair and measured 20 calls on the local API with 0.75 vCPU, 768 MiB RAM and eight PostgreSQL connections. PostgreSQL ran at one vCPU and Redis at 0.25 vCPU. These timings cover signaling and committed state only. Android and ARM64 verification work was also active on the host.

| Measurement | p50 | p95 |
| --- | ---: | ---: |
| HTTP invitation creation | 81.19 ms | 94.20 ms |
| Start request through the peer's incoming event | 85.44 ms | 100.17 ms |
| Accept request through ACK and the caller's accepted event | 105.58 ms | 160.73 ms |
| Offer frame to peer's signal event | 16.10 ms | 72.18 ms |

Every measured call ended and zero fixture calls remained open. The API profile window, which includes client registration and warm-up, recorded 51.57% of one vCPU on average, 136.18 MiB RSS, and 22.25 ms event-loop p95. The isolated Chromium trial measured synthetic media setup in 443 ms for UDP audio and 505 ms for TCP video plus audio. Both peers selected relay-to-relay candidate pairs, received audio RTP, and decoded video in the video trial. Expired, incorrect and empty synthetic credentials did not produce relay candidates. TLS 1.3 completed with the expected hostname and trusted disposable certificate. The TLS check verified the listener and certificate. Media transfer on the TLS leg remains in the device matrix. Coturn used 17.89 MiB in the post-run Docker sample.

## Changed files and migration evidence

| Files | Purpose |
| --- | --- |
| `server/src/modules/auth/google-transaction.ts`, `google-service.ts`, `account-lifecycle.ts`, `account-lock.ts`, and `server/src/modules/messages/service.ts` | Bound Google lock waits, distinguish expired from retryable auth failures, and enforce the current stored session deadline after membership locking. |
| `server/prisma/migrations/20261127000100_durable_direct_calls/` and `20261127000200_direct_call_push/` | Backfill durable state without replacing call IDs or history fields. Add a separate leased push queue indexed by deadline and installation. |
| `server/src/modules/calls/lifecycle.ts`, `router.ts`, `history.ts`, `push.ts`, `server/src/realtime/calls.ts`, and `gateway.ts` | Handle participant authorization, state transitions, cleanup, history, Socket.IO bridging and notification eligibility. |
| `server/src/index.ts`, `server/src/app.ts`, `server/src/infrastructure/abuse-limits.ts`, and `server/src/modules/notifications/service.ts` | Wire production lifecycle and worker entry points, reuse the call rate budget, and allowlist notification metadata. |
| `packages/shared-types/index.d.ts`, `server/scripts/contracts.mjs`, and generated `server/contracts/` | Describe the invitation state, actions, and resumed event using the existing contract generators. |
| `apps/web/app/direct-call.tsx`, `integration/android/`, and `infrastructure/coturn/turnserver.oracle.conf.example` | Add the authoritative frontend state check, Android test controls and private relay template. |
| `server/test/`, `server/scripts/staged-calls.ts`, and `docs/` | Validate races and contract behavior and document performance, deployment and release gates. |

The disposable upgrade started on the Phase 3 schema with a populated account, session, positioned message, private attachment and legacy `offline` call record. It applied both migrations and updated the legacy call's state to `missed` while retaining its original history reason. The rehearsal stopped the API to capture a PostgreSQL custom dump and media tar, then restored both into fresh disposable storage. It verified the original bearer, password sign-in, message ID and position, attachment hash, and both old and new call records. The restore exercised the local database and media format. The actual encrypted off-host destination remains a release check.

## Release checks

The final AMD64 backend suite passed 50 core/HTTP tests and 74 integration tests, including all 116 Phase 3 tests. TypeScript, the production API and web builds, Prisma validation, all 24 migrations, and drift checks passed locally. The test suite validates regenerated OpenAPI and Socket.IO schemas against the implemented handlers. It exercises held-lock expiry and competing acceptance, stale notification suppression, selected-device rebind and revocation, worker process death and lease reclaim, and an actual API restart. Separate Redis and PostgreSQL outages kept liveness at `200` and returned retryable `503` from the call API until readiness recovered.

An earlier suite run observed a socket closing before PostgreSQL reached the same deadline. The corrected test explicitly holds its writer until the database reports the deadline reached. Authorization checks the locked session's stored expiry after membership admission. A separate deterministic test uses an older authenticated snapshot and a shorter stored session deadline. Earlier migration smoke tests found a foreign-key update-action mismatch. Both unpublished migration constraints now match Prisma, and the final database has zero drift.

Both Android APKs built with Gradle 8.9 and JDK 17. On the Pixel 6 API 36 emulator, both instrumentation tests passed twice, once with notification, microphone and camera permissions denied and once with all three granted. The call test used the real local API and injected notification hints. It verified lookup, acceptance, resume, end, cancellation, stale-wake suppression, and call history. An earlier instrumentation attempt reported a process crash. The successful rerun asserted permissions from inside the app and ran with diagnostics enabled. Live FCM and physical Wi-Fi/cellular call media remain separate gates.

The final production ARM64 API image built with Buildx. Its emulated smoke ran as UID `1000`, applied all 24 migrations with zero drift, registered two accounts, created a direct invitation over Socket.IO, accepted it from the selected recipient, checked the persisted state over REST, and shut down cleanly.

### Acceptance checklist

- [x] Reproduced the Phase 3 Google `500` responses, verified the retry and rollback behavior, and passed both original expiry tests 50 times each.
- [x] Audited and reused direct-call, history, TURN credentials, and existing Socket.IO contracts.
- [x] Verified durable invites, duplicate starts, one-device acceptance, cancellation and expiry races, and private history.
- [x] Verified stale notification suppression, call lease recovery after process death, and generic call payloads with a simulated provider.
- [x] Verified socket rebind, selected-session revocation and restart behavior in local integration tests.
- [x] Validated 101 REST operations and Socket.IO's 15 incoming and 22 outgoing events with regenerated contract artifacts.
- [x] Passed the 124-test backend suite, TypeScript, Prisma validation, migrations, schema drift, and production AMD64 Docker builds.
- [x] Verified populated upgrade, preserved data, restored call history and media, and Redis/PostgreSQL outage recovery locally.
- [x] Measured local call setup, signaling, resource use, and cleanup. Verified forced UDP audio and TCP video plus audio, expired credentials, and the TLS listener.
- [x] Built the Android harness and passed both emulator tests with permissions denied and granted.
- [x] Built the production ARM64 API and verified a durable direct call in emulation.
- [ ] Verify real Google and FCM in authorized staging, including background wake-ups and the second call installation.
- [ ] Run the physical-device network, TLS media and ICE renegotiation matrix over reachable test infrastructure.
- [ ] Rehearse the encrypted off-host destination and Oracle canary during an approved rollout.
