# Chatapp Android design and integration handoff

This document describes the locally verified web reference for RC3. The web branch is a design and behavior reference for a future React Native app. Android implementation, external credentials and production rollout require separate approval.

## Design foundations

The six brand colors are Deep Forest `#051F20`, Midnight Green `#0B2B26`, Forest Green `#163832`, Pine Green `#235347`, Sage Green `#8EB69B` and Mint White `#DAF1DE`.

| Semantic role | Light | Dark |
| --- | --- | --- |
| Background | Mint White | Deep Forest |
| Panel and elevated | `#F2FAF2`, `#FBFDF9` | Midnight Green, Forest Green |
| Primary action and label | Pine Green, Mint White | Sage Green, Deep Forest |
| Primary and muted text | Deep Forest, `#365B4D` | Mint White, `#AACBB1` |
| Selected row | `#D4EBD8` | `#1C493D` |
| Incoming and outgoing bubble | `#F5FCF4`, Pine Green | Forest Green, Pine Green |
| Visible focus | Pine Green | `#B4DDBC` |
| Destructive action | `#853B37` with `#FFF2EB` text | `#853B37` with `#FFF2EB` text |

Start from Android system appearance and provide explicit Light and Dark overrides. Preserve contrast for status, control borders and focus in all themes. Keep messages and video stage opaque. On Android, use a solid semantic panel by default. Apply native glass only to bounded sheet, header or composer surfaces after validating on physical devices. Respect reduced motion and high-contrast preferences.

Use Android system sans with scalable typography. Suggested sizes are 24–28 sp for workspace titles, 18 sp for sheet headings, 16 sp for conversation and body text, and 12–14 sp for metadata and labels. Use 4, 8, 12, 16, 24 and 32 dp spacing. Use about 10 dp control, 15 dp bubble, 16 dp card and 22 dp panel radii. Keep minimum interactive targets at 48 dp with 18–24 dp stroke icons. Use subtle elevation on floating panels, leave message rows flat and use a stronger shadow for modal surfaces. Avoid nesting translucent effects.

| Surface | Native behavior |
| --- | --- |
| Sign in and registration | Labeled fields, password-manager autofill, primary action, recovery route, consistent focus and announced errors. Show provider actions only when configured. |
| Inbox | Avatars, name, time, preview, unread badge and draft preview. Preserve actual RC3 ordering and show explicit loading, empty and recovery states. |
| Conversation | One dedicated navigation screen with back, conversation details and actions, then transcript and safe-area-aware composer. Use incoming and outgoing alignment consistently. Keep multiline and unbroken text readable. |
| Composer and messages | Editable drafts, quote and edit affordances, previews and progress. Keep visual and spoken distinction between pending, failed and confirmed messages. Offer contextual retry or discard. |
| Group details | Member and role list, scoped actions, type/member permissions, shared media and a confirmation that begins on the safe action. |
| Media and story viewers | Full-screen media, dismiss/download where allowed, previous and next, labeled video actions, media lifetime and expired/error feedback. Use explicit next/previous when reduced motion is active. |
| Calls | Compact invitation or voice panel, video stage with a self-preview, labeled mute/camera toggles, visible accept/decline/end, reconnect status and duration once media connects. Keep device choices conditional on verified OS capability. |
| Settings and dialogs | Chats, Calls and Settings as stable top-level destinations. Use native sheets and dialogs with focus restoration, readable form errors and safe-area spacing. |

## Application state and native boundaries

- Keep bearer tokens in platform-backed encrypted storage. Use a single-flight refresh operation. Treat confirmed revocation separately from rate limiting or transient network failure. Purge current-account credentials and according to the product policy clear its pending sends and drafts on explicit logout. Preserve account separation during temporary outages and account switches.
- Partition drafts by account and conversation. Keep the queued message payload and a stable client message ID across application restarts. Match server acknowledgments to the original request. Retries of a logical send reuse its ID. Keep uploaded bytes protected by platform storage and permission boundaries. If retaining a platform file URI, revalidate access after process restart and ask for the original file again when needed.
- Maintain ordered conversations and messages from RC3 cursors. Use the latest supported message position for catch-up, retain visible items on transient failures and restore the visible anchor when older messages are prepended. Merge realtime, REST and pending items by identity. Reconcile edits, deletes, reactions, unread and delivery/read state. Treat typing as ephemeral and expire it.
- Scope group capabilities to current server membership and role. Remove stale write controls after membership changes and refresh permissions. Preserve blocked or removed outcomes across reconnect. Do not reuse private media bytes after access changes.
- Send uploads using the contract's content type, name, client message ID and optional reply metadata. Show progress and bounded retry. Keep private paths server-authorized and avoid persistent cached plaintext when continued access cannot be validated.
- Treat the backend story deadline and audience as authoritative. Handle expired/deleted and unauthorized reads as unavailable. Keep playback local, pause on background and fetch fresh content after a reconnect. Use verified caption encodings from the RC3 contract.
- Use the direct-call states and transition diagram in [Web Phase 6](PHASE6.md). Treat inbound socket hints as discovery prompts, use the durable invitation endpoint, respect selected-device ownership and clean up tracks, timers and peer connections on terminal states. Restore ringing only while eligible. For connected calls, show reconnecting until the peer confirms actual transport/media. RC3 restart may mark accepted calls interrupted.
- Do not translate localStorage, Web Locks, cookies, JS DOM anchors or HTML audio/video behavior directly. Use Android secure storage plus an account-scoped durable queue, native navigation and appropriate platform media resources.

## RC3 integration map

| Flow | Contract reference |
| --- | --- |
| Native session | `POST /v1/auth/register`, `/login`, `/refresh` and authenticated `/me`, `/logout` routes within `/v1/auth`. Bearer tokens for native REST. Use the existing password/reset/recovery-code contracts. |
| Conversation pages | `/v1/conversations/page` with its supplied cursor. `GET /v1/conversations/{id}/messages` with `before` for older pages and conversation `sync` with its change cursor after reconnect. Keep cursor values opaque. |
| Writes | `POST /v1/conversations/{id}/messages` takes `clientMessageId`. Attachments use the RC3 raw upload route and supported headers. Use the REST response to reconcile ownership, message ID and order. |
| Realtime | Socket.IO authenticated with the current access token. Rejoin authorized subscriptions and fetch missed changes. Handle revocation, membership changes, message updates and receipt events from the verified schema. |
| Stories and media | `/v1/stories`, feed, views and audience routes. Fetch authorized attachment/story paths with the session. Honor item removal, file quotas and story authorization. |
| Calls | `/v1/calls/ice`, durable invitations and history. Use only the existing call Socket.IO signaling events. Validate invitation generation/ownership and obtain time-limited ICE configuration. |
| Retry and errors | Handle RC3 status and structured error codes. Use bounded retry with server retry timing for 429 and relevant transient failures. Do not blindly retry denied writes or regenerate a client ID after an uncertain outcome. |

Authoritative references are the frozen [REST OpenAPI](../../server/contracts/openapi.json) and [Socket.IO schema](../../server/contracts/socketio.json). Keep runtime auth data out of native logs. Maintain independent verification of your native app behaviors rather than inheriting web browser claims.

## Android development order

1. Translate the dedicated mobile reference gallery into a Figma component library with light/dark variables and clickable navigation, including composer, errors, media and call controls. Validate touch, scaling, contrast and TalkBack on a physical device.
2. Initialize the approved React Native project and integrate bearer sessions, secure storage and navigation. Verify signup/login, refresh, logout, recovery and actor isolation against disposable RC3.
3. Implement inbox, direct messaging and group permissions with durable drafts/outbox and reconnect sync. Exercise process death, permission changes and long histories.
4. Add private media and stories. Verify permissions and original-file recovery on Android, and close the access/expiry cases with real devices.
5. Integrate direct media, foreground and interruption cases with physical audio/video and verified TURN. Evaluate FCM separately with Android notification and background-call requirements. Leave LiveKit group calling behind provider, membership, capacity and deployment gates.
6. Complete native accessibility, release packaging and operational sign-off. Oracle and public deployment remain separate from mobile feature completion.
