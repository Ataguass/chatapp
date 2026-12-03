# Web Phase 9.1 acceptance hardening

The local baseline is `889e648543a7f34855cea00e8a7da49f821f51c3` on `codex/web-phase-9`. Backend RC3 is `40e65b4c55489d949258477073ba775fef4c26d3`. This report stops at manual acceptance.

## 1. Performance reconciliation

The historical Phase 8 history-paint median of 116.0 ms is a navigation-to-paint proxy. Its fixture returns 150 messages in one response and uses DevTools interception for synthetic HTTP, including a simulated Socket.IO token outage. It records two animation frames after the target DOM appears. The Phase 9 matched-history figure is navigation-to-DOM for the first 50 messages in a real local Socket.IO session with a synthetic RC3-shaped REST service, a fixture inbox of 25, 150, or 500 rows, and portal and subscription work that the smaller fixture omits. Those timings answer different questions.

The two 5,000-message prepend figures have more similar boundaries. Both start immediately before clicking the older-messages control and end when the additional 50 rows are visible to a MutationObserver. They exclude the preceding scroll positioning and preparation frames. Both keep all 5,000 rows mounted. The archive's historical Phase 8 p95 of 318.9 ms is the largest of four runs. The Phase 9 baseline's 1,199.9 ms is the largest of three runs on the Phase 8 inbox-order hotfix, not the exact Phase 8 release. The archives have browser, build, sample and dataset metadata. They lack comparable CPU, memory-pressure and clock/frequency telemetry for the historical runs.

The new 20-pair navigation rerun uses the historical fixture, the exact Phase 8 Windows standalone release artifact and the Phase 9 production build. Both execute sequentially in Edge 158.0.4370.45 with a 1440×900 viewport, disabled browser cache and GPU, reduced motion, the same media assets and alternating build order. The workstation has an Intel Core i5-12450HX, 12 logical processors and about 16 GiB of memory. Its physical GPUs are outside these software-rendered browser measurements.

| Warm navigation metric | Phase 8 median / p95 | Phase 9 median / p95 |
| --- | ---: | ---: |
| History response JSON ready | 108.4 / 224.0 ms | 115.3 / 197.7 ms |
| 150-row history DOM ready | 116.2 / 241.1 ms | 127.2 / 215.9 ms |
| 150-row history paint proxy | 134.8 / 272.4 ms | 151.3 / 247.8 ms |
| Login first contentful paint | 88.0 / 160.0 ms | 72.0 / 140.0 ms |
| DevTools script time | 26.5 / 42.8 ms | 23.0 / 39.6 ms |
| DevTools layout time | 10.8 / 21.9 ms | 11.7 / 20.3 ms |
| DevTools style recalculation | 9.7 / 14.4 ms | 8.0 / 13.8 ms |

Both builds recorded seven requests and 55 observed DOM mutation records at the median. Browser persistence reads took about 0.1 ms at the median. Comparison of the timing boundaries shows later fixture response parsing, a small increase in layout and a longer median wait before the paint proxy. It provides limited evidence of a CPU or style regression in the 150-row workload. The 16.5 ms paint median difference remains visible, and the Phase 9 p95 is 24.6 ms lower in this fixture. The DevTools components span the profiled interval. They cannot be added to reconstruct the narrow paint metric.

The 20-pair 5,000-message comparison used the exact Phase 8 release and Phase 9 production artifacts in the same server mode. Both received the same fixed text, participant and avatar fixtures, the same 50-row REST pages, and real local Socket.IO events. The runs alternated which build went first and kept networking and browser settings fixed. There were seven paired observations each for 25 and 150 inbox rows, and six pairs for 500 inbox rows. Each scroll run sampled 45 frame intervals. The pooled p95 uses nearest rank, so it is the second-largest of 20 samples for each build. The individual inbox-size tails are descriptive only.

| Full workspace metric | Phase 8 median / p95 | Phase 9 median / p95 |
| --- | ---: | ---: |
| 5,000-message final prepend | 793.0 / 1,126.3 ms | 559.7 / 941.1 ms |
| Initial inbox DOM | 928.8 / 1,279.1 ms | 713.0 / 1,147.0 ms |
| Initial 50-message history DOM | 983.8 / 1,279.2 ms | 786.2 / 1,147.1 ms |
| 5,000-message read receipt | 422.3 / 627.5 ms | 439.9 / 547.1 ms |
| 5,000-message reaction | 276.4 / 331.8 ms | 261.4 / 366.4 ms |
| Per-run scroll-frame p95 | 33.4 / 50.0 ms | 33.4 / 50.0 ms |

The same Phase 8 release ranged from 250.7 to 318.9 ms in its historical four samples and reached 1,126.3 ms at p95 in the new 20-sample run. The larger matched comparison retains the initial inbox and history improvements in aggregate. The subgroups vary. For example, the slowest 500-inbox DOM observation increased from 1,279 to 1,428 ms across six samples, while its median fell from 1,078 to 881 ms. This is evidence of a workload-sensitive tail, with limited confidence at that subgroup size.

The Windows power scheme was Balanced. The host monitor recorded 354 five-second observations during the stress run. Busy CPU ranged from 11% to 55% with a 26% median. Available RAM ranged from 813 to 7,057 MiB with a 1,385 MiB median. Both versions used the same live workstation and the measurements preserve that variation. The historical four-run sample has no equivalent monitor trace. Host pressure, browser lifecycle and sample size therefore remain confounding variables when comparing the 318.9 ms historical value to any current p95.

The final candidate was also compared against the exact Phase 8 build in 24 cache-disabled startup pairs, eight for each inbox size. The two renderers were warmed before testing. The browser resupplied session, Socket.IO and message data from the same fixture instead of traversing 99 older pages. Each paint proxy completes after two animation frames. A 25th pair recorded CPU profiles and is excluded from the timing table.

| Startup metric | Phase 8 median / p95 | Phase 9.1 median / p95 |
| --- | ---: | ---: |
| Inbox DOM | 216.6 / 344.5 ms | 197.1 / 276.8 ms |
| Inbox paint proxy | 260.0 / 394.2 ms | 240.5 / 361.4 ms |
| Initial history DOM | 240.1 / 374.7 ms | 215.5 / 276.9 ms |
| Initial history paint proxy | 290.6 / 403.4 ms | 248.8 / 361.4 ms |

An earlier 24-pair run before the image-card polish recorded inbox DOM at 206.4/328.8 ms for Phase 8 and 210.2/293.6 ms for Phase 9.1. It recorded the history paint proxy at 282.7/417.9 ms and 278.8/393.2 ms respectively. The image-card rule has no target in the text-only startup fixture. The two runs show the size of timing variation on this host and do not establish a startup benefit from the CSS change.

The final build added 1,535 encoded JavaScript bytes against Phase 8. Both builds made four conversation-list requests and two history requests at the median, with pages and reconnects contributing to the totals. Code inspection traced overlapping snapshots to startup and the first successful Socket.IO connection in `app/page.tsx`. The post-connect snapshot closes a permission and membership gap, so it remains in place. Memoizing the sorted inbox avoids repeating date parsing and sorting for UI-only updates without coalescing network or membership changes. The diagnostic samples contained scroll-to-tail layout work, network processing and largely minified render frames. Cross-navigation CDP counters sometimes reset. The profiles and DOM observations provide a directional comparison and do not quantify React render counts for individual components. The matched startup evidence did not justify broader rendering or layout changes.

## 2. Inbox ordering and RC3 follow-up

The Phase 9 failure matched real records in the disposable database. The prior group message was stored at `09:25:37.306Z`. The direct message submitted after the group write completed was stored at `09:25:36.588Z`, 718 ms earlier, with position 2 in the direct conversation. Both arrived in the client. The direct preview and unread count updated while the timestamp comparator kept the group first.

- `server/prisma/schema.prisma:521` defines message `created_at` as a millisecond-precision PostgreSQL timestamp with `now()` as its default. `server/src/modules/messages/service.ts:241` starts the authorized transaction. The `message.create` at line 255 supplies neither the timestamp nor the position. A read-only PostgreSQL probe confirmed that `now()` is the transaction-start timestamp and stays fixed while the wall and statement clocks advance.
- PostgreSQL can record timestamp order different from commit order when transactions overlap. This case used sequential calls in the release test, with browser operations between them. That rules out an earlier-started direct transaction overtaking the group in this trace. The database timestamp moved backwards between those transactions. The available logs establish the reversed records. They do not identify the host or VM timekeeping component that caused the step.
- `server/prisma/migrations/20261124000100_message_order/migration.sql:23` advances position within each conversation. Positions are authoritative for that conversation's visible transcript and latest preview. They cannot be compared across two conversations. `server/src/modules/messages/router.ts:143` publishes creation after the write returns. Different clients can receive the resulting events at different times.
- RC3 conversation pages return metadata and membership order without a latest-message summary or inbox revision. See `server/src/modules/conversations/service.ts:45` and `:139`. `app/page.tsx` loads the selected timeline and replays visited inactive timelines on reconnect. A fresh browser can lack the activity of unvisited chats, even when another browser knows it.

The frontend now uses the last known visible message in server position order for each preview, falls back to the creation timestamp for a chat without known messages, and breaks equal cross-chat activity timestamps by conversation ID. It reuses the sort result when a draft, selection, mute state or typing indicator changes without changing the sort inputs. It never uses client wall time or Socket.IO arrival order for this key. Replayed older positions and duplicate IDs do not replace the latest preview. Two views with the same authoritative inputs get the same result.

The focused unit test reproduces the 718 ms inversion, identical timestamps, lower-position delivery after a newer message and repeated message IDs. The browser test uses real RC3 sessions and Socket.IO. It sets only the returned message timestamps and list order in the HTTP fixture to exercise a deterministic tie in two separate contexts, across refresh and reconnect. Run it with `pnpm --filter @messaging/web test:inbox` or the full `test:release` suite.

**Backend decision for final acceptance.** Exact newest-activity ordering across clock regression, fresh clients and missed events needs an additive RC3 successor change. The proposed design is a durable monotonic activity key allocated inside the authorized message transaction, and an authorization-filtered inbox summary carrying the key and latest visible message metadata. The corresponding socket update must carry the same key as REST. Preserve existing timestamps, positions and idempotency. Build a deterministic historical baseline without claiming preexisting records can be reconstructed into commit order. A bare sequence allocated before the commits does not guarantee commit order, so define the serialization point, load-profile it and verify reversed clock, overlapping transactions, membership changes, hidden and deleted messages, delayed delivery, duplicate delivery, reconnect and cold reload before rollout. No backend implementation is part of Phase 9.1.

## 3. Visual review

The Phase 9 reference gallery contains 31 before-and-after pairs. The current gallery adds ten captures from the installed Brave browser using the isolated synthetic project. I reviewed desktop at 1440 px, tablet at 768 px, and mobile at 390 px in Light and Dark. The review covered bubble size, consecutive spacing, timestamp alignment, sidebar density, navigation, the composer, and contextual actions.

A long filename made a desktop image bubble 620 px wide around a 290 px photo. The gallery regression reproduced that geometry before the fix. Constraining the image card reduced the same bubble to 310 px with the filename still wrapping and the full filename available to assistive technology. The current captures wait for the photo to decode. The Brave layout probe found no horizontal overflow or receipt overlap in the measured views. The sidebar drag expanded the list from 344 to 378 px and persisted after reload. The loading and inbox error screenshots use injected responses. The offline screenshot uses Brave's offline mode while previously loaded messages remain visible.

[Previous 31-pair gallery](C:/Users/Polna/.codex/visualizations/2026/11/22/01a204a4-f90a-7b13-b551-3d3b7db481b3/chatapp-web9-evidence/gallery.html) · [Current Brave gallery](C:/Users/Polna/.codex/visualizations/2026/11/22/01a204a4-f90a-7b13-b551-3d3b7db481b3/chatapp-web91-evidence/brave-gallery.html) · [Attachment width before polish](C:/Users/Polna/.codex/visualizations/2026/11/22/01a204a4-f90a-7b13-b551-3d3b7db481b3/chatapp-web91-evidence/attachment-layout-before.png) · [Attachment width after polish](C:/Users/Polna/.codex/visualizations/2026/11/22/01a204a4-f90a-7b13-b551-3d3b7db481b3/chatapp-web91-evidence/brave/desktop-dark.png)

## 4. Brave manual acceptance

The manual project uses its own PostgreSQL and media volumes under `chatapp-web91-manual`. It runs with fresh synthetic credentials and a local TLS certificate. FCM, LiveKit, Google and external TURN are disabled. PostgreSQL and Redis stay on the Compose network. The HTTPS gateway, renderer and API listen on loopback only.

- [Frontend](https://127.0.0.1:14391)
- [Backend readiness](http://127.0.0.1:14491/health/ready)
- The renderer behind the HTTPS gateway listens on `http://127.0.0.1:14392`.

Run PowerShell from any directory.

```powershell
$chatapp = 'C:/Users/Polna/.codex/visualizations/2026/11/22/01a204a4-f90a-7b13-b551-3d3b7db481b3/chatapp-phase91-manual/manual.ps1'
& $chatapp Start
& $chatapp OpenA
& $chatapp OpenB
```

Use `manual_maya` in the first Brave window and `manual_rowan` in the second. The launchers create separate Brave profiles and trust only the public-key pin for this fixture. The machine certificate store and regular Brave profile are outside the setup. [Local synthetic test credentials](C:/Users/Polna/.codex/visualizations/2026/11/22/01a204a4-f90a-7b13-b551-3d3b7db481b3/chatapp-phase91-manual/test-accounts.json)

1. In Maya's window, open **Weekend Trail Club**. From Rowan's window send a direct message to Maya. Confirm that the inbox changes and that the open group stays selected.
2. Switch to the direct chat. Send consecutive short messages and a long message. Inspect compact spacing, timestamps, reply, modify, reaction, delete and read receipts.
3. Drag the desktop divider and adjust it using the keyboard. Reload the page and check the saved width. At common tablet and phone widths check navigation, scrolling, touch controls and the composer in both themes.
4. Upload and preview an image and a document. Cancel an upload before sending. Check the gallery, image viewer and story navigation.
5. Go offline with Brave's Network tools. Check that previously loaded messages remain readable and the offline state is visible. Reconnect and verify messages catch up without changing accounts.
6. Make a voice and a video call using the other Brave window. Inspect permission feedback, mute, end and call history. Use headphones or mute a microphone if both windows share a room.
7. Refresh both windows. A chat the browser has never loaded can still fall back to its creation time, as described in the RC3 ordering limitation above.

```powershell
& $chatapp Status
& $chatapp Stop
# Start again, preserving this project's synthetic data.
& $chatapp Start
```

The start, stop and restart sequence passed. Seeded rows and uploads survived the restart. The final smoke check returned 200 for the API readiness endpoint, HTTPS page, JavaScript asset and same-origin Socket.IO handshake, and 401 for an anonymous session.

## 5. Final verification

Next.js production build and TypeScript compilation passed. The lint command reported that the web package has no lint script.

| Suite | Passed leaf cases | Suite wrappers |
| --- | ---: | ---: |
| Unit | 32 | 0 |
| HTTP integration | 5 | 0 |
| Workspace and groups | 16 | 3 |
| Design | 6 | 1 |
| Mixed-height history | 1 | 0 |
| Media and stories | 6 | 1 |
| Accessibility and responsive layouts | 5 | 1 |
| Release journeys and deterministic inbox | 6 | 0 |
| Compatibility | 20 | 5 |
| Direct calling | 9 | 1 |
| Total | 106 | 12 |

There are 91 distinct test definitions when the five compatibility definitions are counted once each. Their execution in four engines produces 106 distinct leaf cases. The target inbox test also passed by itself and is counted once under release journeys. After the attachment fix, I reran the production build, TypeScript, media, history, design, accessibility, release and compatibility checks. Their repeated cases do not increase the unique counts.

Edge failed one leaf and two wrappers in each combined compatibility run. The first attempt showed live audio with the remote video track missing in one context. The second showed a muted remote video track with no decoded frames. Both isolated Edge retries passed all five scenarios, with decoded remote video in both contexts. The cause of the intermittent failure remains open. The table uses the final per-engine outcomes. Chromium and Firefox also verified local media flow. Playwright WebKit exercised the unavailable-device path. The separate direct-call suite passed all nine real-loopback scenarios using synthetic media, including API restart, session revocation, and cleanup.

Edge accessibility automation returned zero findings in 16 scans, and all 24 responsive cases passed. Hosted CI, actual Safari, physical mobile devices, manual screen readers and cross-network TURN remain unverified.

Local release acceptance and Android development require explicit approval. Oracle staging remains on hold.
