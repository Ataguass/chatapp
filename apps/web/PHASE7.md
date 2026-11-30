# Web Phase 7 verification and operational handoff

The Phase 7 branch starts at frontend commit `5570572`. Local browser verification uses the frozen RC3 backend at `40e65b4`. See [design and Android handoff](DESIGN.md), [Web verification and production topology](README.md), [REST contracts](../../server/contracts/openapi.json) and [Socket.IO contracts](../../server/contracts/socketio.json).

## Executive summary

The release candidate preserves the Forest palette and its light, dark and system modes. It narrows call subscriptions to calling components, reduces avoidable inbox and timeline work, improves focus movement in dialogs and stories, releases private video resources on exit, and discards malformed outbox records without deleting valid account data. The existing outbox, upload, story and calling contracts remain in effect.

## Video-call scrolling

The benchmark ran an isolated production Next.js build behind an HTTPS loopback gateway with same-origin Socket.IO to RC3. Two independent Edge profiles used generated media at the negotiated resolution. Each of seven runs per state sampled 60 frames with the same fixture and software GPU-disabled browser configuration.

| State | Phase 6 median / p95 | Phase 7 median / p95 |
| --- | ---: | ---: |
| Idle | 16.7 / 16.8 ms | 16.7 / 16.8 ms |
| Live voice | 16.7 / 16.8 ms | 16.7 / 16.8 ms |
| Live video | 33.3 / 33.4 ms | 33.3 / 33.4 ms |

The video stage held the 33.4 ms p95 even without scrolling, while the workspace recorded zero render visits. Turning off the workspace backdrop filters and trying containment, isolated layers and mirror changes did not move the interval. For attribution, temporarily suppressing paint of the self-preview while preserving RTP returned p95 to 16.8 ms. The observed limit is tied to concurrent live video presentation under software headless Edge. The measurements do not identify a GPU driver or measure hardware GPU and media thread use. The shipping UI retains video quality and the self-preview.

A separate call snapshot store sends detailed media and lifecycle updates to the overlay. Start controls observe only busy state and history observes its own refresh counter. The elapsed-time interval remains inside the call panel. The store test checks duplicate snapshots and unsubscription. Repeated real calls also check ended tracks, closed peers and detached peer callbacks. Conversation scrolling remains independent of the call timer.

Four successive calls with explicit garbage collection between hang-ups reported retained renderer JS heap at 3.4, 3.5, 3.5 and 3.6 MiB. Each of the two browsers closed four peer connections, detached their callbacks and stopped six captured tracks across two voice and two video calls. These samples exclude decoder buffers, GPU memory and the browser process. They establish resource cleanup for the exercised sessions.

The relay-only run used a cached Coturn image pinned by digest, a separate local container and a disposable RC3 credential. Docker Desktop's UDP loopback attempt timed out before active media. The TCP listener bound to 127.0.0.1 completed two voice and two video calls. Both browsers reported `relay` for both selected ICE candidate endpoints and received RTP. The fixture forced relay in the browser harness, with no application setting change. It was removed after the test. Public TURN reachability, UDP and TLS in production, restrictive networks and external cross-network media remain unverified.

## Conversation and inbox performance

Each production build ran six headless Edge samples at 1440 × 900 with authentic Socket.IO transport and deterministic RC3-shaped REST payloads. It started at 50 messages, loaded older 50-message pages to 100, 500, 1,000 and 5,000, and exercised inboxes of 25, 150 and 500 conversations. React keeps message rows keyed by ID, memoizes unchanged items and reuses quoted message references. Receipt checks share a precomputed lookup. Inbox names and search keys are prepared once per conversation-list revision and individual row rendering is memoized. These changes retain full rows, server ordering, search and pagination semantics.

| Message rows | Last 50-row prepend Phase 6 median / p95 | Phase 7 median / p95 | Scroll interval p95 of runs Phase 6 → 7 |
| ---: | ---: | ---: | ---: |
| 100 | 21 / 34 ms | 23 / 43 ms | 16.8 → 16.8 ms |
| 500 | 41 / 51 ms | 64 / 89 ms | 16.8 → 16.8 ms |
| 1,000 | 80 / 163 ms | 114 / 160 ms | 16.8 → 33.3 ms |
| 5,000 | 490 / 647 ms | 455 / 1,101 ms | 33.4 → 50.1 ms |

At 5,000 rows, the median reaction update fell from 251 to 166 ms, read receipt from 255 to 231 ms, incoming message from 231 to 191 ms, and switching back to the loaded conversation from 881 to 804 ms. Their p95 values were 371 → 373, 276 → 530, 381 → 357 and 948 → 2,102 ms. The two slowest Phase 7 runs also slowed unrelated startup and frame measurements. The final three candidate last-page timings were 417, 329 and 494 ms. The aggregate tails remain materially worse in this small, sequential benchmark. The data cannot distinguish host scheduling from all application work.

Across the inbox sizes, median search was 32.2 → 32.4 ms, selection 99 → 84 ms, unread updates 30 → 36 ms, draft markers 33.7 → 33.9 ms and realtime insertion 34.3 → 34.2 ms. In the two 500-row runs per build, initial inbox display measured medians of 448 → 387 ms, search 26 → 28 ms, selection 92 → 83 ms and unread update 43 → 64 ms. The 25- and 150-row inbox medians were 338 → 372 ms and 326 → 516 ms. The fixture observed one lazy avatar request in its populated viewport. Its DOM and memory figures characterize that fixture only.

The first 5,000-row snapshots had about 78,000 DOM nodes and 37.7 → 37.1 MiB of renderer JS heap. Full DOM retention is a plausible scalability cost and the benchmark shows where it becomes visible. Virtualization remains a future decision because it needs separate variable-height, focus and media-loading verification. A separate real RC3 regression wrote 105 messages, loaded three pages, confirmed exact order and held the visible row within two pixels on prepend. The synthetic benchmark saw about 0.1 px drift at the measured 100-row boundary.

## Paired startup and media timings

Twenty interleaved production runs per release used identical intercepted responses, a 150-message fixture and the same 3.2 MiB image with browser caching disabled. View order alternated within the text and inline-image conditions. Figures are median / nearest-rank p95. They describe software headless Edge on the local Windows workstation.

| Measure | Phase 6 | Phase 7 |
| --- | ---: | ---: |
| Login form ready | 150.8 / 303.8 ms | 152.9 / 297.7 ms |
| Login first contentful paint | 70 / 160 ms | 70 / 180 ms |
| History paint proxy | 116.0 / 366.9 ms | 119.5 / 361.4 ms |
| Inline image decoded from navigation | 178.1 / 529.2 ms | 192.1 / 551.1 ms |
| First photo story | 65.8 / 175.7 ms | 77.1 / 193.9 ms |
| Next photo story | 66.4 / 158.8 ms | 65.7 / 182.6 ms |
| Scroll interval p95, aggregated per run | 16.8 / 33.3 ms | 16.8 / 16.8 ms |
| Encoded startup JavaScript | 189,133 bytes | 190,406 bytes |

The encoded JavaScript increase was 1,273 bytes, about 0.7%. Startup and Next story medians remained within a few milliseconds. First-story and inline-image medians and some tails were slower in the local sample. The benchmark uses in-page readiness marks and excludes actual RC3 and internet transfer time.

## Browser storage and private media

The web app uses account-keyed localStorage records with Web Locks for multi-tab writes. There is no product IndexedDB database or upgrade path to exercise. A v1 outbox regression exercises valid records, malformed JSON and invalid fields alongside a different account's queue. The existing tests exercise retention, quota failures, reload, account switching and session revocation. Same-account drafts expire after seven days and outbox entries after 24 hours. Explicit sign-out clears the current account's queue and drafts. File bytes and short-lived socket tokens remain in memory. In browsers without usable storage or Web Locks, the queue falls back to the current tab.

Attachment and story URLs remain same-origin, authorized through RC3, and served with `Cache-Control: no-store`. Galleries still need the original file for an image preview because RC3 has no private thumbnail endpoint. Lazy loading, limited preview fetch priority and asynchronous decoding avoid most offscreen work. No persistent media cache was introduced. The browser cannot recall bytes already delivered and may keep a currently rendered image until its view is removed. Fresh denied requests and the tested logout, story expiry and conversation-removal paths preserve access restrictions.

Gallery status requests abort on unmount. Video viewers detach the source, pause and reset the media element when they leave a file. Asset loading state is scoped by source. Upload handlers detach when a transfer settles and consecutive equal display percentages are coalesced. Browser checks cover preview URL revocation and the detached video element. They do not claim browser-wide leak detection, precise object reclamation or long-running process memory stability.

## Production browser matrix

The production build ran behind a disposable HTTPS gateway with secure cookies and same-origin REST and Socket.IO. Each engine exercised authentication, navigation, theme switching, smooth reflow, persistent drafts, the outbox, attachment upload, private retrieval, stories, reconnect and logout. The fixtures used only synthetic accounts and data.

| Browser | Version | Core workflows | Direct calling |
| --- | --- | --- | --- |
| Microsoft Edge | 158.0.4370.45 | Passed | Local voice and decoded video in two synthetic contexts |
| Playwright Chromium | 143.0.7499.4 | Passed | Local voice and decoded video in two synthetic contexts |
| Playwright Firefox | 144.0.2 | Passed | Local voice and decoded video in two synthetic contexts |
| Playwright WebKit on Windows | 26.0 | Passed | Unavailable-media feedback. The tested binary lacked the peer API. |
| Safari, physical Android and iOS browsers | Unverified | Device lab required | Device lab and network verification required |

The four desktop test engines exposed IndexedDB, localStorage, Web Locks and secure-context APIs. The app uses localStorage as described above. The compatibility fault suite exercised an auth outage, a 650 ms delay on history/sync, actual socket reconnect and catch-up, and a committed send whose response was dropped. Receipt of exactly one durable message was checked against the RC3 response. Existing tests exercise overlapping refresh, expired sessions, interrupted uploads and reconnect during active calls. A revocation and API restart cannot be represented by a locally active call after authority is lost.

## Accessibility and responsive layouts

Registration and sign-in focus follow the visible form. Group-member confirmation presents a named group, focuses Cancel, and returns focus to the action disclosure. Closing nested dialogs can restore focus inside the remaining dialog. Explicit Previous and Next story actions maintain useful focus on the next screen. The visual story timer is excluded from the accessibility tree to prevent repeated progress updates. Existing accessible announcements and reduced-motion behavior remain in place.

The Chromium and Edge production audits ran axe-core 4.11.1 with WCAG 2.0, 2.1 and 2.2 A/AA tags. They reported zero violations across the automated rules in the 15 Chromium and 16 final Edge states. Incomplete axe rules that require human review remain in the JSON evidence. Browser keyboard input checks names, focus containment, restoration, member-menu navigation, reduced-motion behavior and the forced-colors switch fallback. The recorded 12 viewport cases include all nine requested widths, 844×390 landscape, a 390×474 keyboard-height proxy, and 320×550 CSS px reflow representing a 200% zoom window. They check document and transcript overflow, composer reachability and a 44 CSS px send target. The zoom-equivalent viewport test does not exercise physical browser zoom controls. A separate legacy design test applies 200% CSS zoom. Actual NVDA, Narrator and VoiceOver output and physical safe-area/keyboard behavior remain unverified.

The evidence gallery shows the registration and group confirmation focus states in both builds. The candidate screenshot moves the confirmation focus from the disappearing menu control to Cancel. When the group dialog closes, the test waits for its frame-scheduled focus restoration.

## Production and CI

The existing Next.js App Router uses dynamic imports for media and story modules, same-origin handlers and system fonts. This phase adds no production package and leaves the lockfile intact. The BFF keeps request timeouts, structured errors and no-store policies. Expected aborted reads produced intermittent Next `ResponseAborted` messages during fixture navigation. The compatibility suite collects uncaught browser page errors and asserted none through logout. Source review found no production global error boundary with an explicit retry flow. Full deployment validation still includes the real HTTPS reverse proxy, production logs and release artifacts.

The web workflow uses frozen lockfile installation, an archived RC3 Compose stack with disposable secrets and explicit browser/tool versions, the existing frontend test suites, and production-mode browser verification over loopback TLS. The bash fixture helper passed syntax validation locally. No lint script is present in the package. Hosted CI has not run. Full requirements and local usage are in [the web runbook](README.md).

## Test results

| Suite | Executed result |
| --- | --- |
| Unit | 26 passed |
| HTTP integration | 5 passed |
| Messaging, group and design browser regressions | 22 scenarios passed |
| Media and stories | 6 scenarios passed after fixing a test fixture expression that had returned a DOM element over the debugger |
| Direct calling | 9 scenarios passed, including disposable API restart and invitation expiry |
| Real RC3 history and scroll anchor | 1 scenario passed |
| Production accessibility and reflow | 5 scenarios passed |
| Production browser compatibility | 20 scenarios passed across four engines |
| TypeScript and Next.js production build | Passed |

The 94 scenario total preserves all 63 Phase 6 checks. It excludes nested suite wrappers and counts repeat checks once. The separate Chromium compatibility rerun also scanned both voice and video panels in both themes against the same axe-core rule set and found no violations in those panels. No screen-reader session was performed.

## Changed files

- `app/page.tsx`, `app/inbox-rows.tsx`, `app/message-row.tsx` and `lib/conversation-signals.ts` reduce inbox, receipt, and timeline work.
- `app/call-workspace.tsx`, `app/direct-call.tsx`, `lib/calls/use-direct-call.ts` and `lib/calls/view-store.ts` isolate call updates and test snapshot cleanup.
- `app/auth-screen.tsx`, `app/chat-dialog.tsx`, `app/chat-settings.tsx`, `app/conversation-details.tsx`, `app/stories.tsx` and `app/story-viewer.tsx` refine focus and semantic labels.
- `app/conversation-media.tsx`, `app/media-asset.tsx`, `lib/upload-media.ts` and `lib/chat-storage.ts` harden media and outbox lifecycle.
- `test/browser`, `test/performance`, `test/support` and `test/unit` contain repeatable verification. `.github/workflows/web.yml`, `package.json`, `DESIGN.md` and `README.md` contain CI and handoff updates.

## Phase 8 acceptance plan

Start with the locally verified artifacts, then run hosted CI, Safari and physical-browser checks. Include assistive-technology walkthroughs, physical keyboard and rotation, real audio routes and cameras, and representative two-network TURN paths. Repeat the 5,000-row timing and active-video benchmark under balanced conditions on hardware before setting release targets. The slower large-timeline tail and hardware video scrolling are unresolved performance gates. Keep Oracle execution, production provider activation and native app work behind their existing approvals. RC3 deployment security sign-off remains a separate gate.
