# Chatapp Web Phase 9 implementation plan

The baseline is the inbox-order fix `f997b5b4942c2b0bc4cf0a651d579e02036a4c52`. Local QA uses frozen RC3 `40e65b4c55489d949258477073ba775fef4c26d3`. Full-viewport neutral surfaces, compact rows, small emerald action accents and plain transcripts give Chatapp a distinct identity. The WhatsApp reference informs density and navigation hierarchy. Its proprietary wallpaper, brand, and exact component arrangement are excluded from the design.

## Audit

- Shared color tokens and late refinement rules tint the navigation, sidebar, header, transcript and composer. Reuse semantic tokens, replace gradients and blur, and keep text and interactive contrast measurable.
- The framed shell reduces viewport space. Reuse the three established work regions and mobile route behavior. Keep list and transcript scrolling independent.
- The timeline already uses stable chunks and a measured scroll anchor. Change row presentation and affordances inside those components. Keep keys, socket handling, message merge and draft persistence on their existing paths.
- Delivery and read projections already distinguish direct and group state. Use their values for visible icons and accessible labels. Carry forward existing failed and pending retry behavior.
- Existing auth, calls, stories, settings, group and media components provide the working interaction models. Restyle them through shared tokens and focused changes.

## Gates

| Step | Scope | Verification before the next step |
| --- | --- | --- |
| 9A | Archive clean-baseline evidence and simplify theme tokens, light/dark/system initialization and surface hierarchy. | Fresh baseline benchmark, baseline real RC3 screenshots and regressions, contrast and production switch check. |
| 9B | Resizable full-screen desktop shell, adaptive rail and mobile layout, unread filter, creation menu and accessible profile entry. | Layout and keyboard checks at desktop, tablet and mobile sizes, account and group smoke. |
| 9C | Compact bubbles, sender groups, receipt icons, contextual actions and compact growing composer. | Live message and delivery tests, existing mixed-height anchor test, history, ownership and keyboard paths. |
| 9D | Apply the shared styles to login, calls, stories, settings, profiles, groups and media. | Actual screenshots and corresponding real RC3 suites. |
| 9E | Address clipping, space pressure, focus, contrast, reduced motion and device reflow. | Populated Light/Dark screenshots and axe scans, seven requested widths plus existing narrow and landscape cases. |
| 9F | Run final release regression, same workload on matched builds, capture evidence and review backend diff. | Build and typecheck, measured results and documented production/device limits. |

The local commits follow the subphase order. The preexisting manual-test Docker stack runs separately from the disposable QA stack. The QA configuration disables FCM and LiveKit. Actual Safari, physical devices, assistive technology, and external TURN require separate verification.

## Implementation map

| Area | Files | Change |
| --- | --- | --- |
| Theme foundation | `app/styles/tokens.css`, `app/styles/forest.css`, `app/styles/refinement.css`, `app/layout.tsx` | Neutral opaque surfaces, emerald actions, semantic light/dark values, prepaint theme initialization retained. |
| Workspace and navigation | `app/page.tsx`, `app/styles/shell.css`, `app/inbox-resize.tsx`, `app/inbox-rows.tsx` | Full viewport, independently scrolling panes, keyboard and pointer resizing, compact creation menu, unread filter, profile entry and live status. |
| Conversation | `app/message-row.tsx`, `app/styles/conversation.css`, `app/ui.tsx` | Smaller bubbles, shorter same-author gaps, unchanged timeline chunks, restrained receipt marks, contextual actions, compact composer. |
| Other screens | `app/auth-screen.tsx`, `app/conversation-details.tsx`, `app/styles/screens.css`, `app/styles/calling.css`, `app/styles/media-stories.css` | Shared presentation for account, details, calls, stories and attachments. |
| Verification | `test/browser/`, `test/performance/workspace.mjs` | New shell coverage, strengthened message and responsive coverage, preserved application assertions, corrected benchmark condition for the preexisting inbox activity sort. |
| QA isolation | `test/support/chromium.mjs`, `test/support/run-local.mjs`, `test/support/upstream.mjs` | Close the headless browser over DevTools before removing its temporary profile and reset injected upstream faults between suites. |

## Scope and limitations

- The neutral palette and simplified sign-in intentionally replace the original Forest presentation. Existing names, readability, theme persistence, and message routes continue to follow the web application's established behavior.
- The compact controls reuse the project icon components and installed font stack. The tablet rail adapts in width and stays visible until the single-panel breakpoint. The desktop resize setting is browser-local.
- RC3 does not expose pinned conversations, search inside a conversation, or peer last-seen data to these web workflows. The inbox uses known activity and unread state. It shows a mute indicator after the associated conversation preference has been loaded or changed. Typing indicators follow the current subscribed conversation. Previous-message jump highlighting and a complete historical unread divider were not added.
- Inbox order follows RC3 message timestamps. In one production-mode release test, the API delivered a new direct message and the unread count updated. PostgreSQL recorded the new message at `09:25:36.588Z` and the previous group message at `09:25:37.306Z`. The reversed timestamps caused the existing sort to leave the group first. Transcript order within each conversation uses its message positions. The release test reports the two timestamps on failure. A monotonic ordering source shared across conversations would require a separate backend decision.
- The benchmark keeps all 5,000 messages mounted and uses local RC3-shaped synthetic data for repeatable stress. The real RC3 history test independently verifies the viewport anchor, attachment layout, message order and focus during prepend.
- Browser automation uses synthetic call tracks. Actual Safari, physical device behavior, cross-network TURN, manual screen readers, hosted CI and production operations require their own verification.

## Performance evidence

Four earlier runs per build used headless Edge 158 on Windows with the 50-row pages and fixed synthetic inbox. System load changed between batches, so the final decision used alternating baseline and candidate runs with identical inbox sizes and devices. The existing live sort invalidated a benchmark assertion that required a newly added conversation to appear first. The comparison instead waits until it appears anywhere in the inbox, while the actual ordering remains covered by a separate real RC3 browser test.

The intermediate message-body reuse comparison below contains three pairs. Units are milliseconds except JavaScript transfer. With three pairs the p95 is the largest observation for each build.

| Measurement | Baseline median / p95 | Phase 9 median / p95 |
| --- | ---: | ---: |
| 5,000-message last prepend | 1002.2 / 1031.1 | 976.6 / 987.5 |
| 5,000-message read receipt | 437.3 / 466.0 | 800.7 / 881.2 |
| 5,000-message reaction change | 285.0 / 304.8 | 250.2 / 346.5 |
| Return to a loaded conversation | 1999.2 / 2103.9 | 1570.5 / 1611.2 |
| Initial history DOM | 532.0 / 593.5 | 548.2 / 691.0 |
| Initial inbox DOM | 448.6 / 593.5 | 548.1 / 621.6 |
| 5,000-message frame p95 | 33.4 / 33.4 | 50.0 / 50.0 |
| JavaScript transfer (bytes) | 190830.0 / 190830.0 | 192288.0 / 192288.0 |

The Phase 8 historical 318.9 ms p95 came from a faster measurement window. Both builds were slower in the final mixed-order laptop run. In this intermediate version, the 5,000-message prepend p95 was 4.2% lower than the paired baseline. A receipt update across the same loaded history remained about 83% slower at the median. The 5,000-message scroll frame p95 rose from 33.4 to 50.0 ms in the three final pairs. Earlier four pairs with the first fixed-size glyph build had equal 50.0 ms frame p95, and an even larger receipt-update tail. These small samples identify a performance issue worth tracking and do not provide hardware-wide estimates.

The receipt iterations kept visible single and double marks and a separate read cue. The SVG-child approach was followed by CSS masks, then fixed-size glyphs. The final build also reuses unchanged message content during receipt updates. These experiments recovered the paired prepend result and did not consistently restore receipt or frame timing. The high-coverage receipt event updates thousands of mounted row states. In a separate DevTools sample, layout rose from 273 to 620 ms, style recalculation from 8 to 177 ms and script time from 116 to 160 ms. These overlapping deltas bracket the receipt update and indicate extra browser layout and style work within that sample. They do not identify a single responsible selector or quantify GPU paint work.

The fixed-slot follow-up reserves the same space for sent, delivered and read marks, placing the indicator outside the timestamp’s layout flow. The first two controlled runs recorded receipt updates at 230 and 419 ms, versus 710 ms in the immediately preceding diagnostic run. DevTools layout time fell from 620 ms to 57 and 98 ms. The release browser test also checks that the visible mark stays beside the timestamp and inside the bubble.

Three final matched pairs used 25, 150 and 500 inbox rows, respectively. Each run measured 100-, 500-, 1,000- and 5,000-message transcripts. The pair order alternated on one Windows host. The final p95 is the largest of three documented samples, and scrolling p95 summarizes frame intervals from each run.

| Measurement | Baseline median / p95 | Phase 9 median / p95 |
| --- | ---: | ---: |
| 5,000-message last prepend | 928.9 / 1199.9 | 710.8 / 1043.8 |
| 5,000-message read receipt | 488.0 / 541.1 | 381.7 / 458.9 |
| 5,000-message reaction change | 314.6 / 346.8 | 238.9 / 289.8 |
| Return to a loaded conversation | 1405.1 / 1468.8 | 1384.5 / 1536.4 |
| Initial history DOM | 492.6 / 687.0 | 532.9 / 705.6 |
| Initial inbox DOM | 420.5 / 633.7 | 465.6 / 705.5 |
| 5,000-message frame p95 | 33.4 / 50.0 | 33.4 / 49.9 |
| JavaScript transfer (bytes) | 190830.0 / 190830.0 | 192288.0 / 192288.0 |

The candidate reduced the 5,000-message prepend median by 23.5% and p95 by 13.0%. Receipt and reaction latency also fell. Scroll frame timing was essentially level. The initial inbox DOM median rose by 45 ms and the initial history DOM median by 40 ms in this small stress sample. The two starting views varied widely between individual runs. Treat those observations as local cold-start costs to monitor.

Interleaved navigation runs on the intermediate receipt build used 20 warmup-excluded pairs. Initial history paint was 221.6/250.7 ms before and 200.8/248.0 ms after, median/p95. Sign-in first contentful paint was 124/156 ms before and 114/152 ms after. The final candidate's encoded JavaScript transfer in the workspace fixture increased by 1,458 bytes, approximately 0.8%.

## Verification and acceptance

The phase ran against separate local RC3 PostgreSQL, Redis and API services. Next.js production compilation and TypeScript passed. The web package has no lint script.

| Final verification area | Runner result |
| --- | --- |
| Unit and HTTP integration | 28 unit and five HTTP checks passed. |
| Workspace and groups | 19 results passed, including browser restart, offline outbox, draft isolation, deduplication and group authorization. |
| Design and media | Seven design and seven media/story results passed, including attachment cancellation and retry, private media and story expiry. |
| History pagination | Verified correct order for 105 messages, a stable mixed-height anchor and preserved keyboard focus in the HTTP loopback rerun. The first diagnostic incorrectly used the HTTPS fixture with the raw Edge harness and timed out before sign-in. |
| Release journeys | Five passed on the production-mode HTTPS rerun, including realtime inbox movement and selection preservation. The earlier run exposed the reversed RC3 timestamps documented above. |
| Cross-browser | 25 results passed on production-mode HTTPS across Edge, Chromium, Firefox and Playwright WebKit, including suite wrappers. Edge, Chromium and Firefox exchanged local synthetic media. WebKit exercised the unavailable-device fallback. |
| Accessibility | Six runner results passed across 16 scans and 24 layout cases. |
| Direct calls | Ten results passed in the local rerun, including two-peer RTP, permitted devices, missed and canceled invitations, reconnect and resume, API restart, interruption history and session revocation. |

Browser result counts include nested suite wrappers where Node reports them. During the preceding run, a timed-out suite leaked its injected write outage into the design suite, causing attachment 503s. The runner now clears injected faults between suites. The Chromium helper closes Edge through DevTools before disposing of its temporary profile, addressing the observed orphan processes and Windows profile-lock failures. The final workspace, group and design runs passed with these fixes.

Edge scans found zero automated WCAG findings across 16 populated states. The 24 layout cases cover 320, 360, 390, 430, 768, 1024, 1280, 1440 and 1920 CSS px in both themes, plus landscape, reduced keyboard height and a zoom-equivalent viewport. Browser tests exercise keyboard resizing and reload persistence, creation-menu focus restoration, right-click message actions, accessible receipt marks, group mute, reduced motion, and the realtime update that moves a chat up the inbox without changing selection.

Earlier runs encountered an intermittent Edge video decode timeout and RC3's three-second per-socket call cooldown. The final compatibility suite uses opposite initiating peers for voice and video. The direct-call rerun lets the other peer initiate the independent restart scenario after the missed-invitation case. The restart test still requires active audio, interruption recorded in history, and media cleanup in both browser sessions. One final sample of 60 desktop frames with 15 messages recorded 16.8 ms frame p95 at idle, 16.7 ms in voice and 33.4 ms in video. These local tests use generated media tracks and genuine WebRTC. They do not measure hardware video performance or qualify cross-network TURN.

The before-and-after gallery contains 31 pairs spanning both themes, desktop, tablet and mobile. It includes matched live desktop and mobile messages, editing, reply, empty and loading captures, plus account, calls, group details, settings, stories and media. The comparison includes 16 final-build pairs and supplementary screens from the Phase 9 verification runs.

Recommend reviewing the local candidate for acceptance within the verified browser scope. Track the measured initial-render costs and the existing RC3 clock-dependent inbox order. An Android handoff can use the visual gallery and existing technical documentation after Phase 9 approval. Oracle staging remains on hold.
