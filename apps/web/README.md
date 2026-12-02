# Chatapp web setup and release verification

The web app uses the Next.js App Router and same-origin route handlers. Session cookies stay HttpOnly. The browser uses a short-lived access token in memory for Socket.IO. Web Locks serialize explicit session operations across tabs in browsers that support them. The web server coalesces overlapping refreshes for the same token within its process. Run the web BFF as a single process unless a future design adds shared rotation coordination.

## Local setup

Use the Node version in the repository's `.node-version`, the pnpm version in the root package manifest, and an available RC3 API fixture. From the repository root, install with `pnpm install --frozen-lockfile`. Set `MESSAGING_API_URL` and `NEXT_PUBLIC_SOCKET_URL` to your disposable loopback API for development. Start the renderer with `pnpm --filter @messaging/web dev` and use its reported localhost URL. Add the exact web origin to the fixture's Socket.IO allowlist. Do not use a production database, production media bucket or production provider secrets for verification.

## Source layout

The `app` tree contains the workspace, feature components, theme layers and server-only route handlers under `app/api`. The `lib` tree contains session and realtime lifecycle, submission/storage, message history, media and call state. `test/unit` exercises pure behavior, `test/integration` exercises the web gateway against RC3, `test/browser` exercises product journeys and `test/performance` contains synthetic and real-media benchmarks. See [Forest design](DESIGN.md), [release verification](PHASE8.md) and [Android handoff](ANDROID-HANDOFF.md).

REST reads and writes travel through the same-origin gate. Upstream socket credentials are handed to Socket.IO for its authenticated connection. After reconnect the workspace reapplies subscriptions and requests missed changes. New messages reconcile by server ID, ordering position and the original client send ID. The timeline keeps full keyed rows in stable rendering groups, with anchor restoration for older pages.

Use the existing disposable RC3 Compose procedure in the repository deployment runbook. Bind the API to loopback and allow the exact web test origin `http://127.0.0.1:14302` in `SOCKET_ALLOWED_ORIGINS`. Use dedicated volumes and credentials with Google, FCM and group calling disabled. The test suite registers synthetic users and writes messages to the supplied API. Point it at a disposable fixture.

```powershell
$env:RC3_API_URL = 'http://127.0.0.1:14480'
pnpm --filter @messaging/web typecheck
pnpm --filter @messaging/web build
pnpm --filter @messaging/web test
```

`test:unit` needs no backend. `test:integration` and `test:browser` start a loopback Next development server and a small HTTP relay for bounded fault injection. The integration suite verifies real RC3 sign-in, session rotation and revocation, and a message response dropped after a committed write. The browser suite uses real RC3 accounts, REST and Socket.IO. It injects a first token failure, temporary HTTP outages and a browser connection event. Set `WEB_TEST_BROWSER` if Edge, Chrome or Chromium lives outside the runner's default paths. Set `WEB_TEST_PORT` and update the API origin allowlist together if the default is in use.

Drafts and queued sends use account-scoped localStorage with Web Locks. Drafts last seven days and queued records last 24 hours. Sign-out clears the current account's drafts and queue. Browsers without usable storage or locks keep them in the current tab. File bytes and socket credentials stay in memory. Retries reuse the original client message ID. Temporary outgoing failures use bounded retries, with manual recovery when automatic attempts end.

## Production-mode tests and CI

Run the pinned fixture helper on an isolated Ubuntu runner with Docker Compose, OpenSSL and ACL tooling. It archives `40e65b4`, starts only the dedicated `chatapp-web-ci` project and records no provider secrets. The workflow installs the lockfile as written, checks TypeScript, runs the unit, HTTP, browser, history, media, direct-call, accessibility and compatibility suites, and builds Next.js. This repository currently defines no web lint script.

The local cross-browser harness resolves Playwright and axe-core from a separate test-tools directory. `test:release` includes registration, profile, password management, device revocation, recovery codes and story removal. The supported local test matrix includes Edge, Chromium, Firefox and the Playwright WebKit engine. See the release report for provider, device and Safari limitations.

```bash
npm install --prefix "$WEB_TEST_TOOL_DIR" --no-audit --no-fund --save-exact playwright@1.57.0 axe-core@4.11.1
node "$WEB_TEST_TOOL_DIR/node_modules/playwright/cli.js" install chromium firefox webkit
pnpm --filter @messaging/web build
WEB_TEST_NEXT_MODE=start WEB_COMPAT_ENGINES=chromium,firefox,webkit pnpm --filter @messaging/web test:compat
```

Set `PLAYWRIGHT_BROWSERS_PATH` to the chosen browser installation directory before installing and running. Production-mode tests need an ephemeral certificate and key covering IPv4 loopback. Supply their file paths as `WEB_LOOPBACK_CERT_FILE` and `WEB_LOOPBACK_KEY_FILE`. Include the exact HTTPS test origin in the fixture's `SOCKET_ALLOWED_ORIGINS`. Build without `NEXT_PUBLIC_SOCKET_URL` for the same-origin socket topology. The runner places a temporary HTTPS gateway in front of Next and RC3. Test browser certificate handling is limited to that loopback context.

## Production deployment requirements

Terminate HTTPS at a trusted reverse proxy, forward normal web requests to Next and preserve the Socket.IO HTTP and upgrade path to RC3. Keep Next and the upstream API on private listeners. Set the exact HTTPS public origin in `CHAT_WEB_ORIGIN` and RC3's socket allowlist. Supply `MESSAGING_API_URL` at server runtime, and keep it and provider credentials out of public build variables. Serve the Next static and public assets alongside the standalone output. Check secure HttpOnly cookies, reconnect, origin rejection, attachments with byte ranges and the media-device secure context after changing the proxy. Keep private attachment and story responses out of intermediary caches. Secure browser media access and live TURN deployments require separate environment and hardware checks.

For release packaging, preserve the lockfile, Node/pnpm versions and the frontend commit. Build with `pnpm --filter @messaging/web build`. Record `apps/web/.next/BUILD_ID`, package the traced standalone tree and place `apps/web/.next/static` and `apps/web/public` under the emitted app directory. In this workspace the Next build emits `.next/standalone/apps/web/server.js`. For isolated QA the current runner uses the optimized Next build behind the loopback HTTPS gateway. The reverse proxy and standalone deployment layout still require environment-specific verification before external release.
