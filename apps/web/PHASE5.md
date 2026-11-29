# Web Phase 5 implementation report

This phase refines the Forest messaging workspace and completes priority private-media and story workflows. The frontend baseline is `278fc21`. The backend tag remains `v1.0.0-rc.3` at `40e65b4`. The six brand colors, persistent themes and same-origin authentication remain the foundation.

## Visual findings and changes

Phase 4 used heavy weights across headings, form labels and controls. Borders competed with message content, the composer occupied an opaque strip, and group actions made each member look like an administrative form. Two desktop status labels repeated the same connection information.

Phase 5 uses 27 px/600 page titles, 17 px/600 section headings, 15 px conversation names and body text, and subdued metadata. The compact rail, simpler rows and floating composer create more space for the timeline. Mint highlights and translucent surfaces distinguish panels across both themes. The checkpoint experiment with more extensive translucent composition dropped frames in headless Edge, so the final treatment uses opaque timeline surfaces, static navigation gradients and blur on bounded surfaces.

Conversation details prioritize group identity and member roles. Member actions are keyboard-accessible disclosures, and destructive actions retain confirmation. Mute, notification and density controls use semantic switches. Queued and failed messages show contextual icon controls, and editing takes place in the composer without replacing the saved draft. The selected chat has one visible desktop connection indicator. Mobile inbox and chat views each retain their own status.

## RC3 feature parity

| Area | Implemented behavior | Contract and limitation |
| --- | --- | --- |
| Conversation upload | Validate supported MIME and default size limits, preview the file, show measured transfer progress, cancel and retry | Raw request to `POST /v1/conversations/:id/attachments` with `X-Client-Message-Id`. RC3 can enforce stricter size and quota policy. After browser transfer reaches 100%, the server may still be processing. |
| Interrupted attachment | Recover in the same tab. After restart, reselect the exact original file up to 10 MiB, then retry with the original ID. | The 24-hour outbox can retain filename, MIME, size and a SHA-256 fingerprint. File bytes stay in memory. Large files and older records lack a fingerprint and require a new send if the original tab closes. Cancellation cannot undo a request already committed by RC3. |
| Gallery and viewer | Authorized lazy images, video preview and playback, file metadata and download, zoom and keyboard movement | Shared discovery uses loaded, paginated messages. RC3 provides no separate listing endpoint, thumbnail endpoint or poster service. Media requests use private conversation or story routes. |
| Story composition | Text or supported photo/MP4, preview, optional compatible caption, reusable upload ID, progress and cancellation | `POST /v1/stories` and `POST /v1/stories/media`. The raw media route accepts captions in `X-Message-Text`. The web form limits this to one line of basic Latin text. JSON text stories support Unicode and multiple lines. |
| Story audience | Read and save account-level connections, everyone, selected and excluded policies | `GET/PATCH /v1/stories/privacy`. RC3 applies the policy at the account level. The composer does not imply an audience attached only to one post. |
| Story viewing | Viewed rings, author/expiry, previous and next, image and text playback, video controls, view confirmation/retry and author viewer lists | RC3 remains authoritative for story visibility and expiry. Images and text can advance after playback. Video advances manually. Reduced motion and background tabs pause automatic movement. Browser timers provide presentation only. |
| Story expiry and deletion | Remove stale feed items on unavailable results; show unavailable states; close an expired active item when the client deadline is observed | Metadata and media calls remain authorized RC3 reads. Previously delivered pixels cannot be recalled. The isolated expiry test changes only the synthetic row in the disposable database. |
| Queued writes and authorization | Stable IDs, same-account validation, group role and membership protections | The Next same-origin proxy verifies the authenticated actor before protected queued sends and story creation. RC3 endpoints, access checks and schema are unchanged. |

## Changed files

- `app/styles/refinement.css`, `app/styles/media-stories.css` and `app/layout.tsx` provide the shared visual and responsive treatment.
- `app/page.tsx`, `app/message-row.tsx`, `app/ui.tsx` and `app/chat-settings.tsx` refine the inbox, timeline, composer, menus, toggles and connection display.
- `app/conversation-details.tsx`, `app/conversation-media.tsx`, `app/chat-dialog.tsx`, `app/media-asset.tsx` and `app/media-viewer.tsx` provide group details, the gallery and private viewer.
- `app/stories.tsx` and `app/story-viewer.tsx` retain the existing RC3 story controls and add captioned uploads, playback and expiry feedback.
- `lib/media.ts`, `lib/upload-media.ts`, `lib/chat-storage.ts`, `lib/use-chat-queue.ts` and the web API gateway implement validated private paths, upload progress, cancellation and recovery.
- `test/browser`, `test/unit/media.test.ts`, the test runner and fault fixture extend verification. `DESIGN.md` records the updated Android design handoff.

## Accessibility and responsive review

The review targets WCAG 2.2 AA for the changed workflows. Headless Edge exercised keyboard navigation, contextual menus and their Escape behavior, confirmation dialog focus restoration, accessible names, reduced motion and rendered control hit areas. The layout suite exercised nine viewport widths and 200% CSS zoom. The media suite also uses reduced mobile viewport height as a software-keyboard proxy and checks horizontal overflow and composer reachability. Screen-reader output, physical keyboards and devices, mobile browser chrome, Safari and Firefox remain unverified.

The contrast checks sampled pixels from the rendered themes. The chat subtitle over glass measured 6.92:1 in light and 8.96:1 in dark. The selected conversation preview measured 10.13:1 and 6.01:1. The send icon measured 7.34:1 and 7.61:1. The original focus and contrast assertions remain in the regression suite.

## Automated verification

| Command or suite | Executed result |
| --- | --- |
| `pnpm --filter @messaging/web test` unit suite | 19 passed, including 4 Phase 5 tests |
| HTTP integration suite | 5 passed |
| Messaging and group browser suite | 16 scenarios passed |
| Forest design browser suite | 6 scenarios passed |
| `pnpm --filter @messaging/web test:media` | 6 Phase 5 browser scenarios passed |
| `pnpm --filter @messaging/web build` | Optimized production build passed |
| `pnpm --filter @messaging/web typecheck` | TypeScript compilation passed |

All 42 Phase 4 tests and scenarios still pass. The combined count of 52 excludes browser suite wrappers. No tests were skipped. The media suite runs separately so both runs can use the existing RC3 signup limit. The isolated loopback backend ran the RC3 code and schema with synthetic users. The browser used the real same-origin gateway for private media, seeking and upload handling, group membership enforcement and story visibility. It injected a temporary upload failure and client interruption. The expiry check made a synthetic story expire in the disposable database, then verified that the browser showed it as unavailable and that its private bytes could no longer be fetched.

The evidence gallery contains 26 responsive screenshots from the running frontend and three paired Phase 4 and 5 comparisons. The synthetic reservoir image and short video exercise image sizing and playback. `DESIGN.md` documents the typography, spacing, component states and Android design handoff.

## Production browser measurements

The local headless Edge runs used production builds and identical intercepted REST responses. The timeline fixture contained 150 messages. The media fixture returned the same 3.2 MB synthetic PNG with the browser cache disabled. Values are medians of three runs unless specified.

| Measurement | Phase 4 | Phase 5 |
| --- | ---: | ---: |
| Login first contentful paint | 216 ms | 60 ms |
| Encoded login JavaScript | 181,698 bytes | 185,724 bytes |
| Time to render 150 messages | 350 ms | 577 ms |
| Scroll frame interval p95 | 16.8 ms | 16.8 ms |
| Frames over 32 ms across the three runs | 0 | 0 |
| Inline image decode from navigation | 666 ms | 374 ms |
| Opening the first photo story | 264 ms | 117 ms |
| Moving between photo stories in the paired navigation run | 115 ms | 218 ms |

The Phase 4 story transition used the Back control and then opened another story. Phase 5 used the new Next control. Opening the first story in that second run measured 112 ms in Phase 4 and 222 ms in Phase 5. Inline image decode also varied between runs. The Phase 5 cold login reached 3,164 ms in one run. The experiment isolates client behavior with mocked responses. It shows comparable sampled scrolling and a 2.2% increase in login JavaScript. It leaves performance parity for initial history rendering and media transitions unverified. The real RC3 browser run additionally recorded a 1,028 ms full-screen image open and a 1,135 ms manual story transition using a local development server. These are local timings and exclude physical-device performance.

## Recommended Web Phase 6

Start with direct-call invitation discovery and reconnect behavior using the existing call contracts. Verify incoming, outgoing and interrupted calls, device permission feedback, and voice/video recovery across desktop and physical phones. Keep provider activation and any new call infrastructure behind separate approval.
