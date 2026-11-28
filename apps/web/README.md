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

Drafts and failed message attempts live in memory for the signed-in browser tab. Switching conversations preserves them. Refresh or sign-out ends that in-memory workspace. Explicit send retries reuse the attempt's original client message ID. Automatic replays apply to authenticated reads. The browser requires an explicit action to retry a failed write.
