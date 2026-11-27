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
