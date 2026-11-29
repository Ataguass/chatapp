# Web Phase 3 verification

Phase 3 is a frontend-only change from web baseline `882a772` on `codex/web-phase-3`. The test environment used an isolated, loopback-only RC3 API, PostgreSQL and Redis project. The RC3 tag resolves to `40e65b4`. The cached amd64 API, migration and Redis images matched the RC3 manifest. All 26 RC3 migrations applied to the disposable database. Oracle execution and native development remain outside this phase.

## What changed

| Files under apps/web | Purpose |
| --- | --- |
| `app/layout.tsx`, `lib/theme.ts`, `app/appearance.tsx` | Early theme selection, native theme control, preference persistence and phone viewport behavior |
| `app/globals.css`, `app/styles/tokens.css`, `app/styles/forest.css` | Centralized palette, glass with solid fallbacks, shared controls, responsive shell and theme styling for existing feature screens |
| `app/auth-screen.tsx`, `app/chat-settings.tsx` | Responsive glass authentication and an Appearance settings section that retains the compact-message preference |
| `app/page.tsx`, `app/message-row.tsx` | Groups filter, draft previews, connection states, date and message grouping, message rendering, attachment staging, case-specific feedback and a latest-message action |
| `app/ui.tsx`, `app/chat-dialog.tsx`, `app/conversation-details.tsx` | Shared icons and skeletons, labeled drawer and phone sheet, group administration actions that wrap below member names |
| `app/stories.tsx` | Story loading, retry and a lifetime indicator alongside the existing expiry and audience controls |
| `app/direct-call.tsx`, `app/call-history.tsx` | Themed call panel and history, empty and outage states, history refresh on the existing call-ended notification |
| `next.config.ts` | Hide the development indicator in local screenshots |
| `package.json`, `test/support/run-local.mjs`, `test/unit/theme.test.ts`, `test/browser/design.test.mjs` | Theme tests, responsive and accessibility checks, real RC3 scenarios, and opt-in screenshot capture |
| `DESIGN.md`, `PHASE3.md` | Design tokens, component responsibilities, native design handoff and verification evidence |

Call QA reproduced a stale Ringing state when moving immediately from Decline to Calls. The history view could fetch before the durable decline completed. It now refreshes when RC3 emits its existing `call:ended` event, and the browser scenario checks that the actual recorded call appears as missed.

## Test matrix

| Check | Scenario coverage |
| --- | --- |
| Unit | 8/8 passed. All 6 Phase 2 tests plus theme parsing and pre-paint bootstrap. |
| HTTP integration | 4/4 passed. Actual RC3 auth and refresh, concurrent rotation, upstream outage recovery, and send idempotency after a dropped response. |
| Browser regression | 8/8 passed. Actual socket token recovery, drafts, deduplication, missed-message sync, history and auth outage recovery, focus restoration and connection visibility. |
| Browser design | 6/6 passed. Theme persistence and system choice, nine widths and long content, staged attachment cancellation and send, contrast and reduced motion, real story and incoming call, controlled story-feed outage and retry. |
| Production checks | TypeScript compilation and Next.js 16.4.6 production build both exited 0. The project has no lint task configured. |

Browser evidence was collected with headless Edge against the disposable RC3 stack. Failure tests supplied controlled 503 or dropped-response conditions and then exercised real recovery. A few Next development logs report aborted requests as the browser navigates or closes a dialog. Scenario results are recorded independently of those development messages.

### Responsive and accessibility

The workspace matrix checks 320, 360, 390, 430, 768, 1024, 1280, 1440 and 1920 CSS px. It covers connection visibility, composer fit, unbroken message wrapping, trimmed long names, phone back navigation, responsive details and 200% CSS zoom at a 640 px viewport. The test also verifies that member actions wrap below the names inside the mobile details sheet.

The browser exercised Enter and Escape, keyboard tab containment and focus restoration, reduced-motion styles, and early theme assignment. Screenshot review checked visible focus. Contrast checks derive backgrounds from screenshots of rendered surfaces. For normal-text samples the acceptance threshold is 4.5:1. For the details icon it is 3:1. Physical keyboard resizing, screen readers and formal conformance remain unverified.

| Rendered sample | Light | Dark |
| --- | ---: | ---: |
| Incoming message text | 16.44:1 | 10.70:1 |
| Outgoing message text | 7.34:1 | 7.34:1 |
| Chat subtitle against glass | 7.11:1 | 8.76:1 |
| Selected conversation preview | 10.13:1 | 6.01:1 |
| Send control icon against its fill | 7.34:1 | 7.61:1 |
| Details icon against glass | 7.11:1 | 8.76:1 |

### Production performance

Both builds ran locally in headless Edge with software rendering, the same intercepted REST fixture of 150 messages, browser cache disabled and no throttling. The repeated viewport and scroll script used three samples per build. First contentful paint and timeline readiness are medians.

| Measurement | Phase 2 | Phase 3 |
| --- | ---: | ---: |
| First contentful paint, login | 68 ms | 68 ms |
| Encoded login JavaScript | 174,289 bytes | 176,342 bytes |
| 150 message rows detected | 175.4 ms | 140.9 ms |
| Scroll frame interval, p95 | 16.7 ms | 16.7 ms |
| Total frames slower than 32 ms | 1 | 0 |

The login bundle added 2,053 encoded bytes, around 1.2%. A preliminary run on the preceding build logged one 948 ms first paint. The three final-build samples were 72, 44 and 68 ms. These are local measurements with small samples and do not estimate production network or physical device performance.

### Screenshot evidence

The gallery contains 24 synthetic-data screenshots across desktop, tablet and phone. Both themes are represented. Six additional captures compare the Phase 2 and Phase 3 production builds using identical synthetic fixtures. For a repeatable gallery run, set `WEB_DESIGN_SCREENSHOTS` to an output directory and run `pnpm --filter @messaging/web test:design` with `RC3_API_URL` pointing to the disposable backend.

## Release boundaries

- Theme, compact-message preferences and responsive presentation are locally verified in Chromium. Firefox, Safari, screen readers and physical Android and iOS devices remain open for verification.
- The browser displayed and declined an actual incoming voice invitation created through the RC3 API. Device permissions, active voice and video media, TURN, Google sign-in, real FCM and LiveKit were outside this local test run.
- Durable restart recovery for drafts and sends, comprehensive group parity, shared files and media, search, and presence and read/delivery integrations remain candidates for Web Phase 4. Story parity and full calling remain separate later phases.
- Phase 4 acceptance should include restoration of pending state in a fresh browser process, stable send IDs across restarts, race-safe group mutation and authorization, and browser plus physical-device interaction checks.
