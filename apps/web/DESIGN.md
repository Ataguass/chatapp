# Chatapp Forest design system

Chatapp Web uses the frozen v1.0.0-rc.3 backend at 40e65b4. Authentication, the inbox, messaging, group management, private media, stories, calls and account settings share the Forest palette.

## Color and themes

| Foundation | Hex | Application |
| --- | --- | --- |
| Deep Forest | #051F20 | Dark canvas and text on light surfaces |
| Midnight Green | #0B2B26 | Dark navigation and glass base |
| Forest Green | #163832 | Dark elevated surfaces and incoming messages |
| Pine Green | #235347 | Outgoing bubbles and light primary controls |
| Sage Green | #8EB69B | Dark primary controls and green accents |
| Mint White | #DAF1DE | Light canvas and text on dark surfaces |

| Semantic role | Light | Dark |
| --- | --- | --- |
| Page and secondary surface | Mint White and #F2FAF2 | Deep Forest and Midnight Green |
| Elevated surface | #FBFDF9 | Forest Green |
| Glass | Light surface at 72% opacity with a Mint highlight | Midnight Green at 72% opacity with a Mint highlight |
| Primary and secondary text | Deep Forest and #365B4D | Mint White and #AACBB1 |
| Action and action text | Pine Green and Mint White | Sage Green and Deep Forest |
| Selection and hover | #D4EBD8 | #1C493D |
| Divider and control outline | #AFCCBA and #648D78 | #315C4D and #65947B |
| Focus ring | Pine Green | #B4DDBC |
| Incoming bubble | #F5FCF4 | Forest Green |
| Outgoing bubble | Pine Green with Mint White | Pine Green with Mint White |
| Positive, warning and error text | #285843, #77531F, #852D2B | #A6D6AF, #F0C68D, #FFB9B0 |

The web values live in `app/styles/tokens.css`. The theme picker uses System, Light and Dark. Explicit selection persists under `chatapp.theme` and applies in the document head before the body paints. In System, CSS follows the OS on supported browsers. Compact message preferences keep their original storage key. Appearance storage contains display preferences.

Glass uses an 18 px backdrop blur on the header, floating composer, authentication card and dialogs. Navigation and the inbox use static tonal gradients. Soft green backgrounds and thin highlights distinguish layers. The timeline and message bubbles use opaque surfaces. Reduced-transparency preferences and browsers without backdrop-filter support use a solid surface.

## Typography and spacing

| Role | Size | Weight and treatment |
| --- | --- | --- |
| Authentication display | 40–68 px | 600, tight tracking, 1.06 line height |
| Workspace and form title | 27 px | 600, tight tracking |
| Section and dialog title | 17 px | 600 |
| Conversation title | 14–17 px | 600, single line where space is limited |
| Message | 15 px | Regular, 1.47 line height, wrap unbroken text |
| Form field | 15–16 px | Regular, 16 px at phone widths |
| Supporting text | 12–15 px | Muted foreground |
| Time and keyboard hint | 11–12 px | Tabular figures for time |
| Controls | 13–15 px | 550, accessible names on icon-only buttons |

Use the platform system sans stack. Keep 4, 8, 12, 16, 24 and 32 px spacing increments and 10 px control, 15 px bubble, 16 px card and 22 px panel radii. Avatars are 42 px in the inbox and 66 px in conversation details. Button icons are generally 18–21 px inside a 44 px control. Use 140 ms control feedback and 180 ms single-entry transitions. Keep reduced-motion states static while scrolling.

Use a 3 px visible focus ring. Distinguish failed, pending, selected and offline states with labels or control semantics. Retain loaded data during failures and put recovery actions beside the relevant status.

## Component inventory

| Pattern | Implementation |
| --- | --- |
| Buttons, fields and tabs | Shared CSS for primary, quiet, destructive, icon and text buttons. Native labeled inputs, checkboxes, selects and pressed-state tabs. |
| Menus and confirmation | ContextActions keeps member actions and emoji insertion in labeled disclosures. Arrow keys move between actions, and Escape restores trigger focus. Server-authorized destructive actions retain confirmation. |
| Dialog | ChatDialog uses the browser’s modal focus scope, Escape and trigger restoration. Conversation details use the side drawer or a full-height phone sheet. Image, video and story viewers have full-screen phone layouts. |
| Avatars and icons | Avatar supports optional images and initials fallback. Icon supplies stroke icons. |
| Status and feedback | Connection status, unread badges, history retry, field errors, empty states and the dismissible toast communicate text and color. |
| Loading and progress | SkeletonList has announced, static placeholders. UploadProgress distinguishes browser bytes sent from server processing. Stories have separate expiry and playback indicators. |
| Timeline | MessageRow renders groups, timestamps, replies, edits, deletion, attachments, reaction summaries and send acknowledgement. The outbox owns pending and failed attempts. |
| Composer | Text, emoji insertion, reply, inline edit and image/video attachment previews share a keyboard-accessible floating layout. A staged attachment can be removed or sent. Sending it preserves the text draft. |
| Private media | Grid previews use same-origin private links. The viewer offers zoom, file information, previous and next, and download. Videos use native controls. |
| Appearance | ThemePicker serves authentication, the desktop rail and Settings. |

Desktop uses a 69 px rail, a 278–338 px inbox and an 860 px preferred timeline width. From 761–1020 px the rail and inbox narrow. At 760 px and below the inbox and transcript are separate views, with bottom navigation outside open chats. The composer stays within the chat viewport and includes safe-area spacing. The mobile details sheet maintains the same focus behavior as the desktop drawer. The viewport opts into content resizing for virtual keyboards where supported.

## Frontend architecture

- `app/layout.tsx` owns the head bootstrap and viewport. `app/globals.css` defines shared controls and layout. `app/styles` holds the palette and Forest treatments.
- `app/page.tsx` owns workspace orchestration, conversation selection, drafts, data and feature entry points. `app/message-row.tsx` renders a stored message. `app/appearance.tsx`, `app/ui.tsx` and `app/chat-dialog.tsx` provide shared presentation.
- `app/auth-screen.tsx`, `app/chat-settings.tsx`, `app/account-security.tsx`, `app/conversation-details.tsx`, `app/stories.tsx`, `app/direct-call.tsx` and `app/call-history.tsx` own their feature interfaces.
- `lib/use-session.ts`, `lib/browser-session.ts`, `lib/realtime-connection.ts`, `lib/timeline-sync.ts`, `lib/message-history.ts` and `lib/message-outbox.ts` retain their Phase 2 responsibilities. The browser uses the same-origin API layer and authenticated Socket.IO connection.
- `test/unit`, `test/integration` and `test/browser` hold logic, RC3 gateway and installed Chromium verification.

## Android and iOS handoff

Use the [final Android design and integration specification](ANDROID-HANDOFF.md) for the native project. It maps product behavior to Android conventions and identifies web-specific infrastructure and verification limits.

Translate the semantic roles and states into shared React Native theme data. Start from the OS appearance preference. Reuse the spacing grid and system fonts with Dynamic Type or font scaling. Use navigation stacks for inbox → conversation → details, plus top-level tabs for Chats, Calls and Settings. Provide at least 44 pt iOS and 48 dp Android targets, platform-accessible dialogs and visible hardware keyboard focus.

Start from an opaque Midnight Green or light elevated surface. Evaluate OS-native material or blur on a few surfaces after measuring on hardware. Keep bubbles opaque. Map errors, notifications, offline status and actions to platform announcements. Test screen-reader traversal, large text, safe areas, keyboard resize and reduced motion on each platform.

For the Android handoff, use 16 sp chat text, 12 sp secondary information and 24–28 sp workspace titles. Preserve the three main levels of navigation and adopt a contextual member sheet with accessible role labels. Use Android system photo and file pickers and give users an explicit reselect action if permissions or local file access disappear. Keep the gallery at two columns on phones and retain file sizes and accessible names. Reserve the top safe area for back or close, and keep media navigation and download within the thumb-reachable area. Story playback requires manual movement in reduced-motion mode. Keep expiry and content authorization backed by the server.

### Direct calling

Use the existing Forest semantic surfaces and accents for an incoming invitation sheet, a compact active voice panel and a video surface with an inset self-preview. Keep caller identity, call type and state visible. Group the accept, decline, mute, camera and hang-up actions. Keep audio-route and camera-switch controls conditional on device support. Preserve a visible keyboard or accessibility focus indicator and the existing 48 dp Android and 44 pt iOS target guidance.

Treat a realtime event as a discovery hint. Request the current invitation and allow the backend to select the receiving device. Keep signaling, peer media, permissions, history and the call state coordinator separate. Start the visible call timer after media actually connects. Release audio routing, tracks and peer state on terminal events. Recover a call only after checking device ownership, the server deadline and media availability. Apple and Android background calling, foreground-service or CallKit behavior and push delivery require native verification and remain outside the web implementation.

### Reusable behavior and web boundaries

| Area | Reuse in Android | Web implementation detail |
| --- | --- | --- |
| Authentication | Use the supported native bearer login and refresh contracts. Keep tokens in encrypted, platform-backed storage and distinguish revoked credentials from a temporary outage. | The browser uses HttpOnly cookies, a server-side proxy and Web Locks. |
| Messaging | Use server cursor order, confirmation IDs and catch-up after realtime reconnect. Keep drafts and outbox entries account-scoped. Reuse a stable client message ID for the same logical retry. Preserve the viewport anchor when older messages prepend. | localStorage, DOM anchors and Web Locks implement those behaviors on the web. |
| Attachments and stories | Use platform media pickers. Preserve progress, cancellation, private access checks, story expiry and cleanup on navigation. Retry with the original file identity where possible. | Object URLs and HTML video elements are browser resource handles. Use native equivalents and avoid persistent caching of revoked media. |
| Voice and video | Carry over the [direct-call state diagram](PHASE6.md) and RC3 invitation semantics. Keep call-state updates scoped to call components and let the media engine own track frames. | Browser permission prompts, output sinks, WebRTC DOM presentation and cross-tab locking are platform-specific. |
| Loading and errors | Keep existing data visible during outages, announce meaningful changes and expose contextual retry actions. Use platform affordances for reduced motion, scaling, contrast and focus. | HTML dialogs, live regions, CSS breakpoints, forced-colors switching and backdrop-filter behavior are web-specific. |

Reference the shared `server/contracts/openapi.json` and `server/contracts/socketio.json` contracts for wire types and state transitions. Use the established icon semantics and Forest tokens above across app surfaces. Run TalkBack, device keyboard, rotation, actual safe-area and text-size checks on Android hardware before accepting the native layouts.
