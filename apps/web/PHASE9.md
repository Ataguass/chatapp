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
| 9B | Resizeable full-screen desktop shell, adaptive rail and mobile layout, unread filter, creation menu and accessible profile entry. | Layout and keyboard checks at desktop, tablet and mobile sizes, account and group smoke. |
| 9C | Compact bubbles, sender groups, receipt icons, contextual actions and compact growing composer. | Live message and delivery tests, existing mixed-height anchor test, history, ownership and keyboard paths. |
| 9D | Apply the shared styles to login, calls, stories, settings, profiles, groups and media. | Actual screenshots and corresponding real RC3 suites. |
| 9E | Address clipping, space pressure, focus, contrast, reduced motion and device reflow. | Populated Light/Dark screenshots and axe scans, seven requested widths plus existing narrow and landscape cases. |
| 9F | Run final release regression, unchanged benchmark on matched builds, capture evidence and review backend diff. | Build and typecheck, measured results and documented production/device limits. |

Local commits mark passing gates. Core behavior from earlier phases and the manual app's Docker stack stay frozen during the redesign. Provider integrations remain disabled. Host release limitations include real Safari, assistive technology, physical devices, and external TURN.
