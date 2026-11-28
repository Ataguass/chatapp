# Chatapp RC2 security and story-expiry review

`v1.0.0-rc.1` remains at `708ec5a49935d5b8b38728e4bf9a09cfb8710e05`. Its image archives and original scan reports remain separate from this review. This work changes the story expiry clock and image packaging. It adds no database migration and no REST or Socket.IO contract change.

## RC1 critical-rated findings

The table covers every distinct advisory represented by a Critical match in the RC1 reports. Multiple packages or architectures can contribute several matches for one advisory. Reachability classifications apply to Chatapp's checked-in configuration and the inspected image contents.

| Identifier and score | Affected RC1 images and installed version | Exposure and prerequisites | Remediation, residual risk and decision |
| --- | --- | --- | --- |
| CVE-2026-5450. Grype Critical, CVSS 3.1 9.8 | API and web, Linux ARM64 and amd64. Debian `libc6` and `libc-bin` `2.36-9+deb12u14`. | Confirmed vendor-affected packages. glibc is part of the running environment. The affected formatted-input operation requires a caller using the vulnerable allocation mode with a large explicit field width. Reachability from Chatapp requests was unconfirmed. Debian labels the Bookworm issue minor and has no Bookworm fix listed. | Use a digest-pinned Trixie Node 24.22.3 base. Debian lists Trixie `2.41-12+deb13u4` as fixed. RC1 remains held. Review remaining Trixie advisories after rebuild. |
| CVE-2026-59873, GHSA-23hp-3jrh-7fpw. GitHub Critical, CVSS 4.0 9.2 and CVSS 3.1 7.5 | API, Linux ARM64 and amd64. `tar@7.5.11` under Corepack's installed pnpm 10.32.1. | Confirmed vulnerable package. The condition is unpacking an untrusted archive via that library. The API starts Node directly and its private upload flow stores validated files. The pnpm package extraction code is not part of normal Chatapp HTTP handling. Building or using package-management tooling still exposes its own trust boundary. | Strip npm, pnpm and Corepack from the deployed API and web filesystem. Update CI and maintenance pnpm within major 10 to 10.34.9. The fix listed for this advisory is `tar@7.5.19`. RC1 remains held. Use the separate maintenance image only for trusted, one-shot operations. |
| CVE-2026-4738. Grype Critical, CVSS 4.0 9.4 | Redis 7.4 and LiveKit 1.13.11 RC1 ARM64 images. Alpine `zlib@1.3.2-r1`. | Disputed package applicability. The upstream CVE describes processing through the GDAL copy of a contributing zlib decoder. Alpine assigns the match to its `zlib` package. Redis command traffic and LiveKit media do not use GDAL in this configuration. The affected GDAL decoding path was not established in either image. | Upgrade Alpine zlib to at least `1.4-r0` in both images. Keep Redis private and keep group calling off pending approval. Do not treat the scanner mapping alone as a confirmed remotely reachable Redis or LiveKit vulnerability. |
| CVE-2026-78663, GO-2026-6612. Grype Critical, CVSS 3.1 9.1 | LiveKit 1.13.11 RC1 ARM64. Compiled `golang.org/x/net@v0.59.0` in `/livekit-server`. | Confirmed affected binary dependency. The advisory requires an HTTP/2 peer to reach an affected server path. Chatapp group calls are off by default. In the opt-in profile, RoomService is private and Caddy is intended to proxy signaling via HTTP/1.1. No current Oracle configuration was verified, so HTTP/2 reachability in staging remains unconfirmed. | Rebuild the same verified LiveKit release source with `x/net@v0.60.0` and Go 1.26.11. This covers the x/net fix and the Go standard-library fix introduced in 1.26.9. Keep the opt-in profile gated on media and network verification. |

Non-root execution and dropped capabilities are retained as defense in depth. The review uses the installed versions and code paths to assess exposure. [Debian glibc advisory](https://security-tracker.debian.org/tracker/CVE-2026-5450) · [Upstream tar fix](https://github.com/isaacs/node-tar/releases/tag/v7.5.19) · [Debian GDAL advisory](https://security-tracker.debian.org/tracker/CVE-2026-4738) · [Alpine security database](https://secdb.alpinelinux.org/v3.22/main.json) · [Go vulnerability report](https://pkg.go.dev/vuln/GO-2026-6612) · [Go patch history](https://go.dev/doc/devel/release)

## Story expiry

RC1 set and checked story expiry with the Node wall clock. The storage worker already selected expired rows with a PostgreSQL timestamp. The original test backdated a row by one second using Node's clock, then expected an immediate `404`. The exact cause of the original transient clock reading was unobserved. An explicit backward application-clock fixture deterministically returned the expired story from RC1's feed while PostgreSQL considered it expired. The cleanup worker was idle. That reproduced a visibility defect independently of scheduling and established the one-second assertion as timing-sensitive.

The fix uses PostgreSQL `clock_timestamp()` for publication and expiry decisions. A process-wide high-water mark within the story service prevents an older PostgreSQL clock sample from reopening a story after expiry. Reads check the clock after the authorized row query. The feed filters stale rows again after retrieval while keeping the cursor on the last scanned row. View creation rechecks after a possibly blocking write and rolls back if the deadline has passed. The stored expiry instant, audience rules and existing HTTP responses are preserved. Background cleanup continues to remove rows and files asynchronously. An in-flight response authorized before expiry can finish. Across API restarts the service uses the current database clock. Host time synchronization remains important.

The HTTP regression tests the feed, story metadata, GET, HEAD and range downloads, view writes, viewer listing and idempotent publish retry with a backward Node clock. It verifies the database row and private file still exist, so access denial is independent of cleanup. A second regression feeds the story service a PostgreSQL timestamp at the exact expiry boundary followed by a backward sample and requires both reads to return `404`.

## Rebuild and scan comparison

Grype v0.121.3 used the same 2026-11-27 advisory snapshot as RC1. Counts are package-advisory matches per image. Redis and LiveKit RC1 reference counts are from ARM64. The RC2 columns are identical on ARM64 and amd64.

| Image | RC1 total / critical / high | RC2 total / critical / high |
| --- | ---: | ---: |
| API | 309 / 3 / 84 | 211 / 0 / 81 |
| Web | 256 / 2 / 58 | 197 / 0 / 72 |
| Redis | 30 / 1 / 18 | 29 / 0 / 18 |
| LiveKit | 34 / 2 / 21 | 28 / 0 / 18 |
| Maintenance | Shared the API image | 232 / 0 / 87 |

The runtime uses digest-pinned Node 24.22.3 on Debian Trixie. The API final stage contains the built application, production modules, generated Prisma client and migration ledger metadata. A separate non-root maintenance image contains the Prisma CLI and build dependencies. Compose pins PostgreSQL 16 by digest and runs Redis 7.4.12 as UID/GID 1000 with no added capabilities. The rebuilt LiveKit keeps v1.13.11 source and the existing restricted UID, ports, room settings and resource limits. Each rebuilt image has an immutable local ID in the release manifest. The registry base tags are backed by pinned digests. No advisories were excluded from the image reports.

Residual High matches include Debian and Alpine system packages and tooling present in the maintenance image. In the selected advisory snapshot, Grype listed High fixes for Alpine OpenSSL packages in Redis and LiveKit and npm CLI transitive packages in maintenance. Grype listed no High fixes for the slim API and web images in that snapshot. Treat these as outstanding triage. Keep maintenance restricted to one-shot operations and keep Redis and LiveKit control ports on private networks.

The inspected amd64 API image contains `libc6` and `libc-bin` `2.41-12+deb13u5`. The final ARM64 Redis and LiveKit images contain `zlib@1.4-r0`. Neither image's package inventory contains GDAL. The LiveKit build recorded `x/net` moving from `v0.59.0` to `v0.60.0`, and the final binary reports LiveKit `1.13.11`.

## Verification and deployment status

| Check | Observed result |
| --- | --- |
| Backend suite | 136 passed on amd64, consisting of 55 core and HTTP tests and 81 integration tests. Prisma validation, all 25 fresh migrations, and zero drift passed. OpenAPI and Socket.IO matched the candidate contracts. |
| Story repetitions | The original timing assertion was reproduced on RC1 with the backward Node clock fixture. A first database-clock-only repetition failed during expiry. After the high-water guard, one run passed 47 complete cycles before an active story view unexpectedly returned `500` at cycle 48. The two expiry regressions passed in that cycle. An isolated rerun with error-code logging then passed all 50 cycles and 150 test executions. It logged no internal errors. The earlier active-view error remains unexplained. |
| Local media and runtime | The rebuilt LiveKit and slim API passed room creation, two real Chromium connections with synthetic media, 12 signed webhook events, fresh rejoin and stale-room rejection after member removal. The disposable setup used restricted PostgreSQL roles and patched Redis. |
| Architecture and flags | API, web, maintenance, Redis and LiveKit images were built and scanned for both architectures. Compose validation confirmed the maintenance build target, restricted service users, and disabled group call and FCM flags. The ARM64 API, web and migration smoke passed with amd64 PostgreSQL and Redis fixtures, including fresh migration, drift, readiness, bearer, story and direct-call checks. ARM64 Redis exited on its kernel copy-on-write safety check under Docker Desktop emulation. The deployment configuration retains the Redis check. |

**Recommendation: keep deployment on hold.** The critical image matches were cleared in this advisory snapshot. Review the remaining High matches and the intermittent active-view error before opening ingress. Assess the redacted Oracle inventory, verify Redis startup on a native approved ARM64 staging host, and keep provider and media verification gated. This work used disposable local infrastructure.
