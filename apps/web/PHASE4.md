# Web Phase 4

Phase 4 builds on the Forest workspace at `88fbf53` on the local `codex/web-phase-4` branch. The backend remains RC3 at `40e65b4`. The application continues to use the same-origin web proxy, HttpOnly session cookies, and the frozen RC3 REST and Socket.IO contracts.

## Local drafts and send queue

| Record under `chatapp.chat.v1.<account>.` | Contents | Retention |
| --- | --- | --- |
| `draft:<conversation>` | Pointer to the current draft revision and update time | 7 days |
| `text:<revision>` | Draft text, revision and update time | 7 days from editing. Confirmation removes the submitted revision. |
| `send:<clientMessageId>` | Conversation, text, optional reply, file name if applicable, draft revision, enqueue time, status, attempt count and next retry time | 24 hours from enqueue, 64 queued sends per account |

Records are pruned when the workspace reads the store. They contain local plaintext and have no server backup. The store holds no access or refresh tokens. In browsers with storage and Web Locks, each account has a shared queue and independent draft keys. Draft changes are synced across tabs, with the most recent edit to a conversation becoming its active draft. Confirmation deletes the original draft revision even if another tab has already edited it.

Once a send is queued, its original client ID, text and reply remain fixed through retries. The queue processes each conversation in order. A failed head remains ahead of later messages until it succeeds or the user discards it. An in-progress state left by a closed browser can be retried with the original ID. Automatic retries use bounded backoff, respect Retry-After, and stop after three attempts. A manual retry can start another bounded cycle. Browser networking, a successful HTTP response, a socket message and history replay all participate in recovery. A committed message shown in the timeline is the sent state.

Web Locks coordinate processing across same-origin tabs. Enqueue uses a separate short lock so composing can continue during a slow send or upload. An unavailable browser-store operation falls back to memory and displays a warning. Older browsers without Web Locks use a tab-local queue.

The web proxy checks the queued send's account against the owner of the exact RC3 token used for the request. A stale tab cannot replay text using another account's cookies. Explicit logout and account deletion clear that account's local records in the current browser. Session expiry and password changes pause sending and allow same-account recovery after sign-in. Other accounts open separate stores. Group access denial and removal clear the affected conversation's in-memory view and local queue. Browser-supplied account hints add protection for the web queue. RC3 still enforces all authentication, membership and idempotency rules. Verification checked that repeating a committed client ID produced one stored message. It does not establish exactly-once delivery across every failure mode.

Attachment bytes stay in the tab that chose the file. The queue can retry an interrupted upload in that tab with the same ID. After restart or in another tab, a missing file has an explicit unavailable state and can be dismissed. A server-confirmed message with the same ID can still reconcile that entry. Reattaching the file later constitutes a new send. During an in-flight request, cancellation waits for that operation to settle. If a request committed before its response was lost, discarding its queue entry cannot retract the server's message.

## RC3 feature parity

| Area | Status | Frozen contract or limitation |
| --- | --- | --- |
| Direct conversation, replies, edits, copies, forwards and deletion | Existing behaviors retained | Conversation and message routes in `server/src/modules/conversations/router.ts` and `server/src/modules/messages/router.ts` |
| Reactions | Toggle common reactions in Message actions and apply live updates | `POST` and `DELETE /v1/conversations/:id/messages/:messageId/reactions`, `message:reaction`. Incremental sync omits reactions on older cached messages. A recent-page refresh reconciles them within the latest 50 messages. |
| Typing | Live, throttled, time-limited indicators for direct and group conversations | `typing:start` and `typing:stop` for joined rooms |
| Delivery and read | Visible status on own messages and group counts when cursor position is known | Read and delivery cursor APIs and Socket.IO updates. A read cursor without a known timeline rank cannot justify a read label on older messages. |
| Unread and reconnect | Deduplicate observed unread events, sync visited conversations and reset observed unread on read acknowledgements | The RC3 conversation list lacks exact server-wide unread totals. A freshly opened browser can only count messages it observes. |
| Group title and membership | Create, rename, list members, add, remove, assign or revoke admin, transfer ownership and leave with server-authorized controls | Group role changes refresh permissions and suppress controls while membership is stale. `PATCH /v1/conversations/:id` accepts only `title`. |
| Invitations | Create, preview, dismiss, accept, revoke | RC3 uses reusable invite links. Decline dismisses the invitation locally. There is no recipient decline endpoint. |
| Group notification settings | Existing mute preference retained | `GET/PATCH /v1/conversations/:id/settings`. Push delivery remains disabled. |
| Shared images and files | Media and file lists in conversation details, lazy image previews, access checks and earlier-page loading | Uses authorized paginated message history. RC3 has no dedicated attachment index. Deleted rows are removed through message updates. Opens and availability checks keep the private same-origin URL. |
| Blocking and private data | Existing controls retained | RC3 blocks, invalidates conversation access, and checks private file access. |

## File responsibilities

- `lib/chat-storage.ts`, `lib/durable-outbox.ts` and `lib/use-chat-queue.ts` own local state, recovery transitions, retry bounds and coordination.
- `lib/browser-session.ts`, `lib/use-session.ts`, `lib/client-api.ts` and `app/api/backend/[...path]/route.ts` connect shared browser cookie changes to an account-scoped workspace and protect queued writes against account switches.
- `lib/conversation-signals.ts`, `lib/use-conversation-signals.ts`, `app/page.tsx` and `app/message-row.tsx` apply validated timeline, typing, reaction and cursor data.
- `app/conversation-details.tsx`, `app/conversation-media.tsx` and `app/styles/forest.css` provide the group and private shared-file UI within the existing themes.
- `test/unit`, `test/integration`, `test/browser` and the test support files exercise the storage, proxy and actual RC3 flows.

## Verification

| Final run | Result |
| --- | --- |
| Unit tests | 15 passed, including 7 new storage, recovery and cursor tests |
| HTTP integration tests | 5 passed, including an account mismatch and two retries of the same client message ID after an uncertain response |
| Messaging browser scenarios | 16 passed, consisting of 8 baseline and 8 new scenarios |
| Design browser scenarios | 6 passed, including nine viewport widths, 200% CSS zoom and contrast samples |
| TypeScript and Next.js 16.4.6 production build | Both exited 0 |

The 42 scenario count excludes four browser test wrappers. No scenario was skipped. The group and messaging tests used the existing loopback-only RC3 fixture with synthetic accounts and data. The browser tests verified restart recovery on a real Chromium process, logout/revocation behavior through the gateway, two-tab ordering, live group controls, attachment deletion and access loss, and keyboard interaction. Transport failures and quota exhaustion were injected locally. Earlier runs exposed a stale debugger port, invitation selector ambiguity, and a fixture rate limit after repeated registrations. The final run used the corrected harness and reset only the disposable limiter.

Five screenshots show the failed-send recovery view, group reaction, tablet admin panel, phone member permissions and phone shared-file view. The device sizes are emulated in installed Edge. Firefox, Safari, screen readers and physical devices remain unverified.

The production comparison used the same local headless Edge benchmark with three runs and identical fixed responses representing 150 messages. It measures browser rendering with software rendering and no network throttling. It does not measure the real RC3 actor check or deployed network performance.

| Measurement | Phase 3 | Phase 4 |
| --- | ---: | ---: |
| Median login first contentful paint | 68 ms | 64 ms |
| Encoded login JavaScript | 176,342 bytes | 181,683 bytes |
| Median time to detect 150 message rows | 140.9 ms | 131.1 ms |
| Median run's p95 scroll frame interval | 16.7 ms | 16.8 ms |
| Frames slower than 32 ms across all runs | 0 | 0 |

Encoded login JavaScript grew by 5,341 bytes, around 3.0%. Hardware and production latency require separate measurements.

## Web Phase 5 proposal

Start with the existing story and media contracts. Prioritize resilient uploads, inaccessible and deleted media feedback, story view state and audience management. Test actual image, video and audio behavior on Chromium, Safari and Firefox, then test touch and accessibility on physical iOS and Android devices. Any dedicated attachment index or server-side unread total would require separate backend approval.
