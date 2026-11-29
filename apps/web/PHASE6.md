# Web Phase 6 calling and performance

The frontend baseline is `1a5921e2baa10c42b8b2fbed4ca9ebdacfbb870a`. This phase targets backend RC3 at `40e65b4c55489d949258477073ba775fef4c26d3` and uses local disposable services.

## Phase 5 performance investigation

The Phase 5 report captured three runs for each build and found 350 → 577 ms to render history and 115 → 218 ms to move between stories. The Phase 6 investigation used production builds from both accepted revisions, a single headless Edge session, identical fixture responses, a cache-disabled 3.2 MiB synthetic PNG and a 1,440 × 900 viewport. It alternated version order within each workload and excluded two warm-up pairs. There were 40 measured runs per version, with 20 text-only histories and 20 histories of 149 text messages plus a visible image. Absolute timings use in-page marks and differ from the older CDP polling measurement. p95 uses nearest rank and is reported with the median.

| Milestone | Phase 4 median / p95 | Phase 5 median / p95 |
| --- | ---: | ---: |
| 150 rows inserted, from navigation | 110.6 / 134.4 ms | 110.9 / 130.0 ms |
| History paint proxy, two animation frames after insertion | 128.0 / 154.8 ms | 127.4 / 146.8 ms |
| History JSON ready, from navigation | 102.0 / 123.3 ms | 101.2 / 120.3 ms |
| History JSON ready to rows inserted | 9.3 / 13.3 ms | 9.8 / 14.6 ms |
| Inline image decoded, from navigation | 204.4 / 278.1 ms | 199.9 / 218.8 ms |
| Open and decode first photo story | 73.9 / 106.2 ms | 80.9 / 94.9 ms |
| Navigate and decode the second photo story | 79.6 / 111.1 ms | 77.8 / 93.6 ms |
| Scroll frame interval p95, aggregated per run | 16.7 / 16.8 ms | 16.7 / 16.8 ms |
| Renderer script duration through initial history | 23.0 / 25.2 ms | 23.5 / 27.7 ms |
| Renderer layout duration | 9.7 / 16.3 ms | 10.3 / 12.7 ms |
| Renderer style recalculation duration | 6.2 / 10.0 ms | 6.7 / 8.6 ms |
| Synchronous local-storage reads | 0.1 / 0.2 ms | 0.1 / 0.2 ms |

The earlier 20-pair diagnostic measured two Phase 5 paint outliers at 196 and 246 ms. In the 246 ms sample, history JSON was first available at 218 ms and the rows were inserted 12.3 ms later. The balanced 40-pair rerun showed comparable first history and improved story transition tails in the measured workload. Run order and navigation/fixture response variability contributed to the earlier estimates. No micro-optimization was introduced on the strength of those results.

Code review found that timeline memoization and merge/sort already span the two revisions. Phase 5 added a lazy attachment preview path and stable menu/viewer callbacks. Both builds made 86 measured storage reads and recorded 204 median child-list mutations through first paint. Mutation counts characterize DOM work and do not measure React render counts. Phase 5 mounts its story viewer after authorized metadata and records the view separately. Its playback interval waits for decoded media and remains paused with reduced motion. The compared Phase 4 navigation returned via the story list and selected the second photo. Phase 5 used Next. Scroll intervals stayed stable with the bounded glass surfaces. The renderer counters cover style, layout and script activity. They do not isolate GPU compositing or quantify behavior on physical devices. Encoded startup JavaScript grew 4,026 bytes, from 181,698 to 185,724. The controlled sample supports proceeding with the calling phase.

## Direct-call contract matrix

REST paths below are the RC3 endpoints. Browser requests use the existing authenticated same-origin gateway under `/api/backend/`.

| Workflow | RC3 contract | Browser implications |
| --- | --- | --- |
| Initiate voice or video | `POST /v1/calls`; `call:start` with `{callId, conversationId, kind}` | One UUID per logical attempt. REST returns 201 or an idempotent 200 for matching initiator, device, conversation and kind. A successful socket start additionally binds the caller for signaling. The call must belong to a direct conversation. |
| Discover durable invitations | `GET /v1/calls/invitations`, `GET /v1/calls/{callId}/invitation`, `call:incoming` | Treat the socket event as a hint. Validate the item with the server and discover outstanding invitations on reconnect and session initialization. RC3 returns at most eight current incoming invitations and a 45-second ring deadline. |
| Accept or decline | `call:accept` with acknowledgment; `POST /v1/calls/{callId}/accept` or `/decline`; `call:accepted` | Socket acceptance also binds the recipient for signaling. The server selects a recipient device. Repeat acceptance for that selected device can succeed. Other recipient devices may receive `call:ended` with `answered_elsewhere`. Tabs sharing a session and device require their own coordination. |
| Cancel or end | `POST /v1/calls/{callId}/cancel` or `/end`; legacy `call:end` without acknowledgment; `call:ended` | Use the explicit operation for the current role and state. The server authorizes the owning device. A ringing recipient declines and the caller cancels. Refresh history after a terminal change. |
| Missed and expired calls | Invitation read or action and periodic RC3 sweep | RC3 uses database time. An expired invitation can become `missed` or `expired` with `no_answer`. Device time can shorten the UI timer but server responses determine whether actions remain valid. |
| History | `GET /v1/calls/history?cursor=…`, `GET /v1/calls/{callId}` | Results include direction, kind, start, acceptance, end and end reason. A calculated interval starts at acceptance, since the history record contains no media-connected timestamp. A ringing event is not a guarantee the user answered. |
| ICE and media | `GET /v1/calls/ice`; `call:signal` with `{callId, signal}` in both directions | ICE configuration is authenticated with optional short-lived TURN credentials. Send the caller offer, recipient answer and ICE candidates only over the bound sockets. RC3 checks accepted state and conversation access. Signaling events have no delivery acknowledgment or replay. |
| Media status | `POST /v1/calls/{callId}/connecting` or `/connected` | The backend reports `connected` after both sides report media. Local UI should also observe the browser's actual peer connection and remote media. |
| Reconnect | `call:resume` with acknowledgment, `call:resumed`, `POST /v1/calls/{callId}/resume` | Socket resume replaces the side's binding and notifies the peer. REST resume updates durable state alone. Accepted calls get a 20-second reconnection window. A resumed peer connection may require fresh negotiation. |
| Browser and API restart | Invitation read, history read and socket resume | A browser refresh loses media objects. Only continue an accepted call if the selected device still owns an eligible record and new media is established. During API startup recovery, RC3 marks accepted or legacy unfinished calls `failed` with `interrupted`. A still-unexpired ringing invitation can survive a restart. |
| Session ownership and access | Authenticated REST; Socket.IO handshake and `session:authenticate`; selected device and session checks in lifecycle | Actor identity, current conversation access and selected device gate operations. Revoked or expired selected sessions can make the durable call terminal. Clear local media and call affordances on session loss. |

The authoritative definitions and implementation are `server/contracts/openapi.json`, `server/contracts/socketio.json`, `server/src/modules/calls/router.ts`, `server/src/modules/calls/lifecycle.ts`, `server/src/modules/calls/history.ts`, `server/src/modules/calls/ice.ts`, `server/src/realtime/calls.ts` and `server/src/realtime/gateway.ts`.

## Calling state model

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Initiating: Place call
    Idle --> Incoming: Current durable invitation
    Initiating --> Ringing: Server accepts initiation
    Incoming --> Connecting: Selected recipient accepts
    Ringing --> Connecting: Recipient accepted
    Connecting --> Active: Peer media connects
    Connecting --> Reconnecting: Transport interrupted
    Active --> Reconnecting: Transport or media interrupted
    Reconnecting --> Connecting: Authorized resume
    Incoming --> Declined: Reject invitation
    Ringing --> Declined: Recipient rejects
    Incoming --> Missed: Server expires invitation
    Ringing --> Missed: No answer
    Ringing --> Ended: Cancel
    Incoming --> Ended: Canceled or answered elsewhere
    Active --> Ended: Hang up
    Connecting --> Ended: Call terminated
    Initiating --> Failed: Permission or initiation failure
    Connecting --> Failed: Media or signaling failure
    Reconnecting --> Failed: Reconnect window expired or server invalidates call
    Declined --> Idle
    Missed --> Idle
    Ended --> Idle
    Failed --> Idle
```

These are the intended browser states. The backend's durable invitation view, record timestamps and terminal reasons have separate fields.

## Frontend implementation

- `lib/calls/use-direct-call.ts` owns the active call, invitation discovery and acceptance, reconnect deadlines, browser-tab ownership, transient write recovery and terminal cleanup. It stores a call ID scoped to the current account in `sessionStorage` for reload recovery. It stores no media or signaling credentials. An eligible reload asks the user to resume media explicitly.
- `lib/calls/protocol.ts` maps the same-origin REST and Socket.IO operations and translates server status. `peer.ts` serializes SDP and ICE handling, buffers candidates before the matching description and closes the connection on teardown. `media.ts` captures audio and camera separately, preserves voice when a video device is unavailable, replaces a video track when another permitted camera exists, and stops captured tracks.
- `app/direct-call.tsx` owns the call panel, remote audio or video, local preview and accessible controls. Duration starts when the browser connection has remote audio and reports connected. The timer lives in the panel so its ticks leave the conversation render alone. Voice and invitation states use bounded glass. Visible video uses an opaque stage and an unblurred panel.
- `lib/calls/history.ts` and `app/call-history.tsx` distinguish a missed invitation from decline, cancel, no answer and interruption. They show direction, type, start time and acceptance-to-end duration when available. History refreshes after terminal actions and after the authenticated socket reconnects.
- `app/page.tsx` remains the workspace entry point. It provides the authenticated socket and shows the feature UI. `DESIGN.md` describes the calling states and the React Native handoff.

### Recovery behavior and limits

An incoming socket event triggers a durable invitation lookup. The lookup also runs after socket connection and when the page becomes visible. The recipient verifies that an invitation is current before displaying it. An accepted call only moves back to Connected after media is usable. Browser reload restores an eligible call on the selected device and requires an explicit Resume call action. An RC3 restart intentionally terminates active calls and leaves terminal evidence in history. A current pending ringing invitation can still be discovered after an API restart. Web Push and background wake-up are outside this run.

Web Locks coordinate tabs of the same account and origin where supported. RC3 chooses the recipient device and checks the authenticated session. An independent browser profile or a browser without Web Locks has no shared browser lock. Platform autoplay can require the user to select Play call audio. Audio-output routing is feature-detected against the browser picker and sink APIs. Camera switch requires a second permitted video input. Cross-network and TURN, actual device selection, physical phones, screen readers, Safari and Firefox require separate verification. [W3C WebRTC Recommendation](https://www.w3.org/TR/webrtc/) and [W3C Audio Output Devices API](https://www.w3.org/TR/audio-output/).

The RC3 call budget is shared between the account's REST and socket operations. The browser respects the server's `Retry-After` and gives eligible affected writes a bounded retry while the account remains active. If the browser is closed before a failed end can be confirmed, RC3 expiry and disconnect recovery remain authoritative.

### Accessibility and evidence

Call controls use text labels, stateful accessible names for microphone and camera toggles, a polite connection-state announcement and a visible keyboard focus indicator. Reduced-motion behavior uses the existing Forest preference. The call panel keeps 44 CSS px controls and safe-area spacing on the mobile layout. The browser tests exercise keyboard modality, visible focus and panel bounds. They use an emulated mobile viewport in headless Edge.

Sampled rendered colors put the light connection label at approximately 16.0:1 and the dark connection label at 12.1:1 against its representative composite background. The dark Accept label measured 7.6:1, and the sampled Decline and End call labels measured 7.2:1. These are spot checks of the displayed interface. They do not establish full accessibility conformance.

The screenshots use synthetic accounts, RTC test-camera frames and local services. Incoming, active, reconnecting and history states are shown in light and dark examples. No cross-network or production media traveled through the fixture.

## Verification commands

| Suite | Command | Coverage |
| --- | --- | --- |
| Phase 4 and Phase 5 regression foundation | `pnpm --filter @messaging/web test` | Unit, HTTP, workspace browser and design suites |
| Media and story regression | `pnpm --filter @messaging/web test:media` | Actual RC3 media, interrupted uploads and synthetic expiry |
| Direct calling | `pnpm --filter @messaging/web test:calls` | Two browser profiles, a competing same-profile tab, real RTP and simulated device errors |
| Compile and build | `pnpm --filter @messaging/web typecheck` and `pnpm --filter @messaging/web build` | TypeScript and production Next.js output |

The browser verification starts a separate Next.js server on loopback and uses the authenticated RC3 API and socket. The calling suite's disposable mode expires its synthetic invite with a database update and restarts only the test API. Browser restarts exercise the real persistent profile. The legacy harness waits for Chromium to flush the profile and checks the restored queue record before assertions about on-screen failure state. The existing decline scenario now expects the recorded declined outcome, and the calling suite separately covers a genuine missed call.

### Results

| Executed verification | Result |
| --- | --- |
| Unit | 21 passed, including 2 new call-history tests |
| HTTP integration | 5 passed |
| Messaging and groups browser tests | 16 scenarios passed |
| Forest design browser tests | 6 scenarios passed |
| Media and stories browser tests | 6 scenarios passed |
| Direct call browser tests | 9 scenarios passed |
| Production build and TypeScript | Passed |

All 52 Phase 5 tests and scenarios passed. The combined count of 63 excludes test suite wrappers. The calling run verified incoming and outgoing calls, actual two-sided audio and decoded video, mute and camera controls, a competing same-profile tab, disconnected invitation discovery, browser refresh, expiry, restart interruption and session revocation. Negotiate and connect operations went through RC3 and both browser peers. Microphone denial, unavailable hardware, camera denial and an offline browser status were controlled by the harness. Actual RTP traveled between two independent Edge profiles with generated capture devices. The tests also checked closed peer connections, detached peer callbacks and ended local tracks after repeated hang-ups. Browser-wide listener and process-level leak profiling remains unverified.

The final desktop scroll sample used 15 messages and 60 animation frames per state. It measured 16.7 ms p95 idle, 16.7 ms during voice and 33.4 ms during video. DevTools attributed about 8.7%, 5.4% and 2.6% of sample wall time to renderer tasks, and reported 11.0, 11.2 and 9.8 MiB of JS heap, respectively. These are individual renderer samples. They exclude media threads, GPU work, process memory and physical-device performance. Video remained slower in the local software-rendered sample after reducing panel compositing. The gallery contains 14 light and dark desktop, tablet and mobile screenshots from the synthetic call workflows.

## Deferred LiveKit group calling

`GET /v1/group-calls/capabilities` reports whether the backend admits group calls and includes participant and reconnect limits. The optional router also exposes `POST /v1/group-calls`, invitation reads, participant reads, cursor-based history and `accept`, `decline`, `join`, `leave`, `cancel` and `end` actions by call ID. Socket events are `group_call:invitation`, `group_call:updated` and `group_call:participants`.

A future client should request admission with `accept` for a pending invitation or `join` for an eligible room. Both return a short-lived token, LiveKit URL and expiry. Keep the token in memory. The participant list distinguishes `reserved`, `connected`, `disconnected` and `left` and includes a reconnect deadline and published media states. Reconcile those states against RC3 when socket hints arrive, reacquire admission for an eligible reconnect, and release the provider room and local media on leave. Group role or membership changes require fresh backend authorization. Capacity, network traversal, webhook verification, provider credentials and public ingress require infrastructure and load verification. The group-call provider remains disabled for Phase 6.

## Recommended Web Phase 7

Validate direct calls with real hardware, representative browsers, restricted networks and verified TURN relays before broad rollout. Exercise permission changes, audio routes, foreground and background transitions, and repeat the production history and calling benchmarks on physical devices. Use the results to prioritize browser-specific fixes and complete accessibility testing. Review native permissions and platform call-entry requirements as a separate design task.
