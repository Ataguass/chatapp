# Web Phase 8 release acceptance

The frontend starts from `c41cb4baeb311b8c58a3b7c0a8065d430dccc50d`. Phase 8 is scoped to the web application, its tests, CI and handoff. RC3 remains at `40e65b4c55489d949258477073ba775fef4c26d3`. See [setup and deployment](README.md), [Forest design](DESIGN.md), and the [Android design and integration handoff](ANDROID-HANDOFF.md).

## Pagination investigation

The old 647 ms Phase 6 and 1,101 ms Phase 7 p95 measurements came from separate six-run windows with uneven startup and scroll timings. The Phase 8 rerun of the accepted build reached 435.0 ms p95 at 5,000 loaded rows. It did not reproduce the earlier 1,101 ms spike. The timeline still did more work as pages accumulated. It recreated grouping for every row, reconciled thousands of keyed siblings, and read the transcript's scroll height during anchor restoration.

The benchmark loads real 50-item cursor sequences from a deterministic RC3-shaped synthetic REST fixture and uses a local Socket.IO server. It keeps all 5,000 rows mounted in both builds. Measurements use Windows Edge 158.0.4370.45, production Next.js, a software-rendered 1440×900 viewport, reduced motion, disabled browser caching and no network throttling. There were four samples per build. Each per-run scroll observation measures 45 intervals. p95 uses nearest rank. In four samples, p95 is the maximum and should be read accordingly.

| Loaded rows | Phase 7 prepend median / p95 | Phase 8 prepend median / p95 | Per-run scroll p95 Phase 7 → 8 |
| ---: | ---: | ---: | ---: |
| 100 | 20.8 / 23.0 ms | 24.4 / 27.7 ms | 16.8 → 16.8 ms |
| 500 | 33.6 / 39.2 ms | 33.2 / 49.1 ms | 16.8 → 33.4 ms |
| 1,000 | 64.7 / 76.0 ms | 58.6 / 71.3 ms | 16.8 → 16.8 ms |
| 5,000 | 353.8 / 435.0 ms | 260.6 / 318.9 ms | 33.4 → 16.8 ms |

The final prepend p95 improved 26.7% from the fresh baseline. The original 1,101 ms spike remains historical context rather than a matched comparator. At 5,000 rows, reaction update median/p95 changed from 232.4/340.2 to 262.9/274.2 ms. Receipt updates changed from 229.4/256.0 to 209.0/258.3 ms, and return to the loaded conversation from 779.8/922.8 to 712.6/785.6 ms. The reaction median and the 500-row scroll tail were slower in these small samples.

DevTools counters around the final scripted page, including preparation frames, attributed 455 ms to layout versus 19 ms to script on one Phase 7 trace. The corresponding Phase 8 sample attributed 453 ms to layout and 11 ms to script. Layout remained the larger share. These counters bracket the full traced preparation and commit interval. They do not represent a breakdown of the narrower click-to-DOM metric. The JS trace also contains selector checks from the benchmark itself.

The change groups rows by stable server-position ranges, keeps grouping context across chunk boundaries, and compares message, receipt and selection inputs for unchanged chunks. The outer pane can keep full-height DOM sections while layout containment limits descendant work. There is no estimated height, virtual list or windowing. Existing deduplication, chronological merge, pending/failed rows, private media URLs and scroll anchor remain authoritative. The underlying timeline still grows with loaded history, so an extreme history can still be expensive on low-end hardware.

## Final performance verification

The paired navigation fixture ran 20 cold browser contexts per revision in interleaved order after warmup. It used matched Next.js production builds, synthetic RC3 responses, cache disabled and identical PNG bytes. The login measurement starts at navigation, list/history at the recorded workspace action, and gallery at opening shared media. Image and gallery runs used the 10 image-enabled contexts per revision.

| Task | Samples per revision | Phase 7 median / p95 | Phase 8 median / p95 |
| --- | ---: | ---: | ---: |
| Login first contentful paint | 20 | 72.0 / 84.0 ms | 72.0 / 88.0 ms |
| Login controls ready | 20 | 149.2 / 163.4 ms | 147.1 / 154.5 ms |
| Initial history DOM | 20 | 91.4 / 110.2 ms | 97.3 / 113.3 ms |
| Initial history paint | 20 | 110.0 / 137.2 ms | 116.0 / 129.9 ms |
| Photo-story first slide | 20 | 66.4 / 87.6 ms | 67.6 / 93.7 ms |
| Photo-story next slide | 20 | 68.1 / 78.4 ms | 72.5 / 101.9 ms |
| Inline PNG decode | 10 | 181.5 / 194.6 ms | 175.1 / 244.9 ms |
| Shared media gallery render and image decode | 10 | 18.4 / 43.6 ms | 18.4 / 21.0 ms |
| Idle per-run scroll-frame p95 | 20 | 16.8 / 16.8 ms | 16.8 / 16.8 ms |
| JavaScript encoded transfer on login and app entry | 20 | 190,406 / 190,406 B | 190,774 / 190,774 B |

The separate four-sample history stress batch measured inbox-ready at 223.3/327.3 ms and 361.1/414.7 ms, and initial history DOM at 239.4/337.6 ms and 379.7/414.8 ms. That run measured two non-interleaved build batches. The more controlled interleaved navigation comparison shows a small initial-history median cost with a lower paint p95. It does not attribute the standalone inbox difference to a specific cause. The photo transition and inline image tails were slower. These timings remain estimates for a single Windows host with synthetic media and software rendering. The 5,000-row workspace observations above cover conversation switching, older pages, receipt updates and reaction updates.

## Browser, accessibility and responsive results

| Environment | Production workspace checks | Calling |
| --- | --- | --- |
| Microsoft Edge 158.0.4370.45 | 5/5 scenarios | Connected voice and decoded two-way local video |
| Chromium 143.0.7499.4 | 5/5 scenarios | Connected voice and decoded two-way local video |
| Firefox 144.0.2 | 5/5 scenarios | Connected voice and decoded two-way local video |
| Playwright WebKit 26.0 on Windows | 5/5 scenarios with capability fallback | Missing capture/peer support in the test environment. Verified error feedback only. |

The rerun followed an intermittent Edge remote-video timeout. Both peers now report the video readiness state and use the existing tap-to-play fallback when the browser presents it. The passing matrix still requires actual decoded remote video where the engine exposes capture and peer interfaces.

Edge axe-core produced zero findings on 16 populated page states including both themes. All five named keyboard, accessibility and reflow scenarios passed. Twelve layout cases covered nine viewport widths, landscape, reduced-height composer space and zoom-equivalent reflow. Tablet and mobile were tested in Light and Dark. The keyboard checks exercised authentication and confirmation dialogs, accessible naming, menu operation, focus restoration, story playback and profile/settings. Manual screen-reader speech, native safe areas, actual Safari and physical-device behavior remain unverified.

## Build and CI evidence

The dependency install used the checked-in lockfile with Node 24.22.1 and pnpm 10.34.9. TypeScript and Next.js 16.4.6 production build passed. The Windows x64 standalone archive smoke on a freshly extracted tree returned 200 for the login HTML, 200 for a referenced JavaScript asset, and the expected 401 for an anonymous session. The packer preserves Next's pnpm dependency junctions and contains no runtime secrets. The artifact manifest records the commit, build ID, exact archive size and SHA-256. Windows smoke evidence is scoped to this artifact and disposable loopback RC3. A production target should rebuild using its own OS and Node architecture under the recorded release inputs.

CI declares frozen installation, web typecheck, unit, HTTP, browser, design, accessibility and release workflows, plus production build and a pinned disposable RC3. The existing web package has no lint script. Hosted Ubuntu execution remains unverified.


## Calling and TURN

The direct-call regression used independent Edge profiles against disposable RC3. All nine named call scenarios passed. They covered incoming and outgoing media, durable invitations, competing tabs, permission and hardware failure handling, expiry, revocation, browser recovery, and interruption on API restart. Browser-generated microphones and cameras produced real RTP. Captured screenshots and WebRTC stats are scoped to local generated tracks.

| Local scroll, 15 messages | Edge frame samples | Phase 7 median / p95 | Phase 8 median / p95 | Phase 8 median renderer task time |
| --- | ---: | ---: | ---: | ---: |
| Idle | 420 | 16.7 / 16.8 ms | 16.7 / 16.7 ms | 3.6% |
| Active voice | 420 | 16.7 / 16.8 ms | 16.7 / 16.7 ms | 4.1% |
| Active video with preview | 420 | 33.3 / 33.4 ms | 33.3 / 33.4 ms | 2.5% |

The Phase 8 run used seven 60-frame windows per state, a 1440×860 desktop and 390×844 peer. Both sides received media, including 640×480 video. Across four alternating calls, both peers and their handlers closed and all tracks ended after each call. Post-GC JS heap on the desktop was 3.5, 3.5, 3.5 and 3.6 MiB. This bounded four-call sample measures renderer tasks and JavaScript heap only. The harness keeps diagnostic references and does not establish long-duration memory behavior. Video has the same headless software frame cadence previously measured. The client retains its video quality and self-preview.

Four local TCP relay-only calls passed with Coturn. Two voice and two video calls received media on both browsers. Both ends of every selected ICE pair were relay candidates. A separate UDP browser run timed out before the active state. A repeat STUN binding probe after startup received three replies from the loopback UDP listener. A second browser relay run again timed out. Both peers remained in ICE gathering with zero local or remote relay candidates and no candidate pairs. The failure is in UDP relay candidate acquisition within this fixture. Basic STUN reachability was verified, and these observations leave the exact TURN allocation, forwarding or browser cause open. External networks, TLS TURN, actual Safari media, physical microphone/camera and hardware frame rate remain outside this local acceptance.


## Feature parity and end-to-end acceptance

The release suite, existing browser and integration suites, and hardware limitations determine the status here. The [REST](../../server/contracts/openapi.json) and [Socket.IO](../../server/contracts/socketio.json) contracts are authoritative.

| Area | Acceptance coverage | Status and boundary |
| --- | --- | --- |
| Account and session | Web registration, login, profile, password changes, recovery codes, device revoke, sign-out, account switch, refresh failures and session recovery | Local RC3 workflows. Microsoft/Apple identity and password email flows are outside the implemented web scope. Google provider verification needs configured provider credentials and separate approval. |
| Messaging | Direct/group sends, edits, replies, reactions, delete, typing, delivery/read receipts, unread, older pages, persistent drafts, outbox, duplicate prevention, browser restart and reconnect | Local real RC3 cases. Browser persistence falls back to the current tab when storage/locks are unavailable. |
| Groups | Group creation and invitations, roles, renaming, group sends, shared media and membership revocation | Supported group chat. Locked or removed members lose relevant permissions. Group calls require optional LiveKit infrastructure. |
| Attachments | Select, preview, upload, cancellation, retry, reselect, authorized image/video/file access, download affordance and unavailable state | Local fixtures use real RC3 private URLs. The API has no private-thumbnail listing pipeline. Previously delivered pixels remain outside recall. |
| Stories | Publish with supported audience, playback and navigation, viewer list, delete, expiry and unauthorized private media | Local synthetic story fixtures. Audience and lifetime are enforced by RC3. |
| Direct calls | Durable invitations, accept/decline/cancel, expiry, mute, video, reconnection, history, browser/API restart and cleanup | Real local media with browser-generated tracks. Hardware switch, audio routing, actual Safari and external network use require independent verification. |
| Provider-dependent features | Web/native push delivery, background call wake-up and LiveKit group rooms | Disabled or deferred pending deployment, credentials, device and capacity evidence. |
| Deferred enhancements | Native app, E2EE, public rollout and virtualized history | Outside this phase. |

## Privacy and reliability

Browser route handlers forward authenticated requests and keep private media out of shared caches with no-store responses. Cookies are HttpOnly and Secure in production. The socket token is held in memory. Explicit logout clears the current account’s stored drafts and outbox records. Account keys, Web Locks and actor checks limit cross-account playback. Browser file bytes remain tab-local, and restart recovery asks for the original supported file again. Temporary server failures retain cached view state and pending sends. RC3 authorization and expiry still determine whether a fresh private media request is permitted.

The suite uses controlled account, network and upload faults. It checks real server storage for lost-response duplicates and actor boundaries. A simulated permission denial or service interruption is reported separately from generated but real local audio/video delivery and from physical-device use.

## Design and accessibility verification

The build preserves the six Forest colors, Light, Dark and System settings, shared typography, radius, spacing and focus tokens. The change is limited to timeline rendering and preserves the existing desktop, tablet, and mobile visuals. Successful screens are taken from the actual application with synthetic data. The mobile reference gallery is intended as Figma input for later native design.

The browser audit covers the nine existing widths, landscape, reduced keyboard height and zoom-equivalent reflow. It exercises focus visibility and restoration, name/label semantics, accessible dialog behavior, status and error feedback, reduced motion and touch targets. Automated axe-core results and manual keyboard checks are separate from screen-reader and physical-device evidence. This phase does not assert full WCAG 2.2 AA conformance.

## Browser and deployment boundary

The production browser suites use isolated HTTPS and the actual RC3 web gateway. Edge, Chromium and Firefox run local generated-device RTC. Playwright WebKit on Windows exercises browser behavior and the unavailable-media path when its capture/peer interfaces are absent. Safari on macOS/iOS and physical Android browsers require their own matrix. No hosted CI or Oracle execution is part of this release.

Production requires a trusted HTTPS reverse proxy, a private Next/API listener, exact origin configuration, same-origin Socket.IO upgrades and no persistent cache for private media. Provider keys are runtime secrets. The backend code, contracts, schema, tag and rollout gates stay frozen.

## Automated acceptance results

| Suite | Named checks passed |
| --- | ---: |
| Unit tests, including stable timeline grouping | 28 |
| HTTP integration against RC3 | 5 |
| Messaging, group and design browser scenarios | 22 |
| Media and story scenarios | 6 |
| Direct call scenarios | 9 |
| Mixed-height cursor prepend, focus and scroll position | 1 |
| Production accessibility and reflow | 5 |
| Production browser compatibility | 20 |
| New RC3 release journeys | 3 |
| **Total** | **99** |

Counts follow Phase 7's convention and exclude nested suite wrappers and repeated runs. All 94 inherited checks and five new checks passed. The original multi-tab uncertain-send scenario now arms the failure before the second tab opens and waits for eligible retry state under its shared lock. Its single committed write, stable ID and ordered successor assertions still run. Local application compilation, production build, artifact smoke and CI fixture shell syntax also passed. The optional lint command exited successfully with no configured checks.

## Release acceptance and gates

- [x] Maintained all 94 inherited checks and passed the five new checks.
- [x] Verified the RC3 account, messaging, group, attachments, stories and calling workflows locally with explicit browser/media boundaries.
- [x] TypeScript and production Next.js build passed. Extracted Windows x64 artifact smoke passed.
- [x] Reproduced and improved the large-history tail under a matched benchmark. Remaining small-sample latency and software-rendered video limitations are recorded.
- [x] Verified Forest theme consistency, nine widths, keyboard behavior and local accessibility checks. Generated the web gallery and mobile Figma reference gallery.
- [x] Completed setup, CI, parity and Android design/integration handoff. No critical frontend defect reproduced in the accepted local scope.
- [x] Verified the RC3 tag and compared the frozen backend, contract and infrastructure paths against the release commit.

Recommend local web release acceptance in the tested scope. Keep public deployment gated on Oracle's authorized security assessment, hosted CI, production-target build/proxy validation, real Safari and physical device checks, assistive-technology review and external TURN qualification. UDP local relay, network conditions beyond loopback and hardware video performance remain explicit gaps. Google, FCM and LiveKit have their own configuration and provider acceptance gates and were not enabled here. See [Android development sequence](ANDROID-HANDOFF.md).


## Changed files

- `app/message-row.tsx`, `lib/timeline-chunks.ts` and `app/styles/refinement.css` implement stable render grouping and bounded layout.
- `test/unit/timeline-chunks.test.ts` tests stable boundaries, chronology and fallback keys. `test/browser/phase-seven-history.test.mjs` adds mixed-height, focus and attachment checks. `test/browser/phase-four.test.mjs` synchronizes the two-tab fault fixture. `test/browser/phase-eight-release.test.mjs` exercises account, story, messaging and group lifecycles. Existing acceptance screenshots and fixture support are extended in `test/browser` and `test/support`.
- `test/performance/workspace.mjs` adds optional DevTools script/layout sampling and a focused CPU profile. The video-scroll harness reports relay candidate and pair state without logging credentials or candidate addresses. `.github/workflows/web.yml` and `package.json` register the new local suite.
- `README.md`, `DESIGN.md`, and `ANDROID-HANDOFF.md` record reproducibility, the design reference and the native integration plan.
