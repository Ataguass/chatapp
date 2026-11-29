# Chatapp Forest design system

Web Phase 3 starts from web commit 882a772 and uses the frozen v1.0.0-rc.3 backend at 40e65b4. Authentication, the inbox, messaging, group management, stories, calls and account settings share the same green visual language.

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
| Glass | rgb(243 251 243 / .88) | rgb(11 43 38 / .89) |
| Primary and secondary text | Deep Forest and #365B4D | Mint White and #AACBB1 |
| Action and action text | Pine Green and Mint White | Sage Green and Deep Forest |
| Selection and hover | #D4EBD8 | #1C493D |
| Divider and control outline | #AFCCBA and #648D78 | #315C4D and #65947B |
| Focus ring | Pine Green | #B4DDBC |
| Incoming bubble | #F5FCF4 | Forest Green |
| Outgoing bubble | Pine Green with Mint White | Pine Green with Mint White |
| Positive, warning and error text | #285843, #77531F, #852D2B | #A6D6AF, #F0C68D, #FFB9B0 |

The web values live in `app/styles/tokens.css`. The theme picker uses System, Light and Dark. Explicit selection persists under `chatapp.theme` and applies in the document head before the body paints. In System, CSS follows the OS on supported browsers. Compact message preferences keep their original storage key. Appearance storage contains display preferences.

Glass uses an 18 px blur on navigation, the inbox, conversation header, composer, authentication card, dialogs and call panel. Inputs and message surfaces are tonal and opaque. Reduced-transparency preferences and browsers without backdrop-filter support use a solid surface. Prioritize label contrast and boundary visibility against the surface behind glass.

## Typography and spacing

| Role | Size | Weight and treatment |
| --- | --- | --- |
| Authentication display | 42–86 px | 750, tight tracking, 1.02 line height |
| Workspace title | 30–42 px | Bold, tight tracking |
| Conversation title | 14–18 px | 700+, single line where space is limited |
| Message | 15 px | Regular, 1.47 line height, wrap unbroken text |
| Form field | 15–16 px | Regular, 16 px at phone widths |
| Supporting text | 12–15 px | Muted foreground |
| Time and keyboard hint | 11–12 px | Tabular figures for time |
| Controls | 13–15 px | 650–700, accessible names on icon-only buttons |

Use the platform system sans stack. Keep 4, 8, 12, 16, 24 and 32 px spacing increments and 10 px control, 15 px bubble, 16 px card and 22 px panel radii. Avatars use 31, 42 and 46 px circular bounds. Button icons are generally 18–21 px inside a 44 px control. Use 140 ms interactions and 180 ms single-entry transitions. Respect reduced motion and keep surfaces static while scrolling.

Use a 3 px visible focus ring. Distinguish failed, pending, selected and offline states with labels or control semantics. Retain loaded data during failures and put recovery actions beside the relevant status.

## Component inventory

| Pattern | Implementation |
| --- | --- |
| Buttons, fields and tabs | Shared CSS for primary, quiet, destructive, icon and text buttons. Native labeled inputs, checkboxes, selects and pressed-state tabs. |
| Menus and confirmation | Message action dialog, contextual dialog actions, inline confirmations and native selects. Icon controls expose names and pointer hints. |
| Dialog | ChatDialog uses the browser’s modal focus scope, Escape and trigger restoration. Conversation details use the side drawer or a full-height phone sheet. |
| Avatars and icons | Avatar supports optional images and initials fallback. Icon supplies stroke icons. |
| Status and feedback | Connection status, unread badges, history retry, field errors, empty states and the dismissible toast communicate text and color. |
| Loading and progress | SkeletonList provides announced, static placeholders. Actions retain pending labels. The story viewer shows remaining lifetime. |
| Timeline | MessageRow renders groups, timestamps, replies, edits, deletion, attachments, reaction summaries and send acknowledgement. The outbox owns pending and failed attempts. |
| Composer | Text, reply and attachment previews share a keyboard-accessible layout. A staged attachment can be removed or sent. Sending it preserves the text draft. |
| Appearance | ThemePicker serves authentication, the desktop rail and Settings. |

Widths above 1050 px use a 78 px rail and a 280–335 px inbox. At 761–1050 px both narrow. At 760 px and below the inbox and transcript are separate views, with bottom navigation outside open chats. The composer stays within the chat viewport and includes safe-area spacing. The mobile details sheet maintains the same focus behavior as the desktop drawer. The viewport opts into content resizing for virtual keyboards where supported.

## Frontend architecture

- `app/layout.tsx` owns the head bootstrap and viewport. `app/globals.css` defines shared controls and layout. `app/styles` holds the palette and Forest treatments.
- `app/page.tsx` owns workspace orchestration, conversation selection, drafts, data and feature entry points. `app/message-row.tsx` renders a stored message. `app/appearance.tsx`, `app/ui.tsx` and `app/chat-dialog.tsx` provide shared presentation.
- `app/auth-screen.tsx`, `app/chat-settings.tsx`, `app/account-security.tsx`, `app/conversation-details.tsx`, `app/stories.tsx`, `app/direct-call.tsx` and `app/call-history.tsx` own their feature interfaces.
- `lib/use-session.ts`, `lib/browser-session.ts`, `lib/realtime-connection.ts`, `lib/timeline-sync.ts`, `lib/message-history.ts` and `lib/message-outbox.ts` retain their Phase 2 responsibilities. The browser uses the same-origin API layer and authenticated Socket.IO connection.
- `test/unit`, `test/integration` and `test/browser` hold logic, RC3 gateway and installed Chromium verification.

## Android and iOS handoff

Translate the semantic roles and states into shared React Native theme data. Start from the OS appearance preference. Reuse the spacing grid and system fonts with Dynamic Type or font scaling. Use navigation stacks for inbox → conversation → details, plus top-level tabs for Chats, Calls and Settings. Provide at least 44 pt iOS and 48 dp Android targets, platform-accessible dialogs and visible hardware keyboard focus.

Start from an opaque Midnight Green or light elevated surface. Evaluate OS-native material or blur on a few surfaces after measuring on hardware. Keep bubbles opaque. Map errors, notifications, offline status and actions to platform announcements. Test screen-reader traversal, large text, safe areas, keyboard resize and reduced motion on each platform.

## Later phases

Web Phase 4 can cover durable drafts and failed sends, group parity, shared media and files, and prioritized search, presence, typing, read/delivery or reaction integration. Web Phase 5 covers story parity. Web Phase 6 covers durable call invitation discovery, call recovery and provider-backed calling. Each integration needs its own contract and verification work.
