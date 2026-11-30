# Chatapp web verification

The web app uses the Next.js App Router and same-origin route handlers. Session cookies stay HttpOnly. The browser uses a short-lived access token in memory for Socket.IO. Web Locks serialize explicit session operations across tabs in browsers that support them. The web server coalesces overlapping refreshes for the same token within its process. Run the web BFF as a single process unless a future design adds shared rotation coordination.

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

The local cross-browser harness resolves Playwright and axe-core from a separate test-tools directory.

```bash
npm install --prefix "$WEB_TEST_TOOL_DIR" --no-audit --no-fund --save-exact playwright@1.57.0 axe-core@4.11.1
node "$WEB_TEST_TOOL_DIR/node_modules/playwright/cli.js" install chromium firefox webkit
pnpm --filter @messaging/web build
WEB_TEST_NEXT_MODE=start WEB_COMPAT_ENGINES=chromium,firefox,webkit pnpm --filter @messaging/web test:compat
```

Set `PLAYWRIGHT_BROWSERS_PATH` to the chosen browser installation directory before installing and running. Production-mode tests need an ephemeral certificate and key covering IPv4 loopback. Supply their file paths as `WEB_LOOPBACK_CERT_FILE` and `WEB_LOOPBACK_KEY_FILE`. Include the exact HTTPS test origin in the fixture's `SOCKET_ALLOWED_ORIGINS`. Build without `NEXT_PUBLIC_SOCKET_URL` for the same-origin socket topology. The runner places a temporary HTTPS gateway in front of Next and RC3. Test browser certificate handling is limited to that loopback context.

## Production deployment requirements

Terminate HTTPS at a trusted reverse proxy, forward normal web requests to Next and preserve the Socket.IO HTTP and upgrade path to RC3. Keep Next and the upstream API on private listeners. Set the exact HTTPS public origin in `CHAT_WEB_ORIGIN` and RC3's socket allowlist. Supply `MESSAGING_API_URL` at server runtime, and keep it and provider credentials out of public build variables. Serve the Next static and public assets alongside the standalone output. Check secure HttpOnly cookies, reconnect, origin rejection, attachments with byte ranges and the media-device secure context after changing the proxy. Keep private attachment and story responses out of intermediary caches. Secure browser media access and live TURN deployments require separate environment and hardware checks.
