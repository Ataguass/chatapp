# Chatapp v1.0.0-rc.1 release verification

See the [RC2 security and story-expiry review](rc2-security-review.md) for the follow-up candidate and current deployment gates.

Stage A is local release preparation. The approved application revision is `708ec5a49935d5b8b38728e4bf9a09cfb8710e05`. The Phase 5 verification revision is `39c0182268193bd00c452f3df6386550ca3af631`. The annotated local tag `v1.0.0-rc.1` points to the application revision. The branch is `codex/chatapp-phase-5`.

## History and merge plan

| Ref or checkpoint | Verified revision |
| --- | --- |
| GitHub `main` at the time of inspection | `d5b6399` |
| Phase 1 | `8168286` |
| Phase 2 | `58f6c5c` |
| Phase 3 | `c67765c` |
| Phase 4 | `ae9b954` |
| Phase 5 application | `708ec5a` |
| Phase 5 verification | `39c0182` |
| Separate Oracle milestone branch | `89b5ae5` |

Each phase is an ancestor of the candidate. The candidate is nine commits ahead of the verified `main` tip. Phase 5 verification adds one documentation commit. The original Oracle milestone branch diverges from the application line and keeps its own two commits. The local Git bundle records the complete history for the named project branches and release tag. The source archive is the tagged application tree.

After merge approval, refresh `origin/main`, verify it is still an ancestor of the selected reviewed branch tip, and confirm the candidate tag resolves to the exact application commit. Use a fast-forward if the approved workflow allows one. If branch protection requires a pull request, preserve all phase commits using a merge commit. If `main` diverges, review its new commits in an isolated integration branch, resolve conflicts there and rerun the backend and contract checks before opening the merge for approval. Keep the historical Oracle milestone branch as an independent reference. A merge approval does not authorize a release publication or server deployment.

## Automated checks

| Check | Result |
| --- | --- |
| Candidate regression | First run passed 133 of 134. The story expiry assertion at [backend.test.ts](../server/test/integration/backend.test.ts) expected `404` after backdating the story by one second and received `200`. A fresh rerun on the same verified amd64 image passed **55 core/HTTP and 79 integration tests**. The test and candidate were left unchanged. Keep expiry checks in the staging smoke and compare clocks if the failure recurs. |
| Database | Prisma validated, all 25 migrations applied to fresh disposable PostgreSQL, and schema drift was empty on both runs. |
| API contracts | OpenAPI 3.1 and Socket.IO regenerated identically. Each existing Phase 4 HTTP path, schema, and Socket.IO event and definition matched its counterpart. |
| Git credentials | Gitleaks v8.30.1, with redacted output and networking disabled during the scan, reported zero findings across 20 retained commits. The path review found two `.env.example` templates and no tracked live environment files, key or service-account files, or database backups. An additional content-header pass screened 468 Git blobs for database, encrypted archive, and private-key markers and returned zero matches. These are scanner results. |
| npm dependencies | The registry audit returned zero advisories for 320 production dependencies and 332 total dependencies. |

## Container security audit

Grype v0.121.3 scanned the four exported release images using advisory database schema v6.1.10, built 2026-11-27 at 06:22 UTC. Each row counts package-advisory matches. The same advisory can match several installed packages. Exploitability depends on the runtime path and configuration.

| Images | Matches per image | Critical | High | Matches with a listed fix |
| --- | ---: | ---: | ---: | ---: |
| ARM64 and amd64 API | 309 | 3 | 84 | 68 |
| ARM64 and amd64 web | 256 | 2 | 58 | 27 |
| PostgreSQL 16 Alpine, resolved ARM64 image | 40 | 0 | 25 | 23 |
| Redis 7.4 Alpine, resolved ARM64 image | 30 | 1 | 18 | 15 |
| LiveKit 1.13.11, pinned ARM64 image | 34 | 2 | 21 | 17 |

- The two Critical matches in both images are `libc6` and `libc-bin` at `2.36-9+deb12u14` for the same glibc advisory, CVE-2026-5450. Debian marks this Bookworm version vulnerable and records the issue as minor on Bookworm. Debian lists fixed Trixie versions. Chatapp reachability has not been verified. [Debian security tracker](https://security-tracker.debian.org/tracker/CVE-2026-5450)
- The third Critical match in the API image is `tar@7.5.11` in the bundled pnpm 10.32.1 toolchain. The identified advisory is GHSA-23hp-3jrh-7fpw, fixed in `tar@7.5.19` for that advisory. The scan found additional later `tar` fixes. The production npm lockfile audit does not cover the preinstalled tooling. [Upstream tar release](https://github.com/isaacs/node-tar/releases/tag/v7.5.19)
- High matches include the API's bundled pnpm and both images' bundled npm dependencies, plus Debian packages. Examples with a listed fix include the npm CLI's `undici` and the Bookworm PAM packages. Package path and fix evidence is in the JSON reports.
- The Redis and LiveKit scans matched CVE-2026-4738 against Alpine `zlib@1.3.2-r1`. The database lists `1.4-r0` as fixed. LiveKit also matched GO-2026-6612 against `golang.org/x/net@v0.59.0`, with `v0.60.0` listed as fixed. The sidecar reports pin the registry manifests checked on the workstation. Compare the current Oracle Caddy, Coturn, PostgreSQL and Redis versions before assessing any installed service. [Alpine security database](https://secdb.alpinelinux.org/v3.22/main.json) · [Go vulnerability database](https://pkg.go.dev/vuln/GO-2026-6612)

**Release gate.** Keep this candidate on local hold pending review of shipped runtime packages. A remediation candidate should isolate build and migration tooling from the API runtime, use an updated supported base, verify any retained exception, and repeat both architecture scans, Prisma/OpenSSL compatibility and regression checks. Preserve the existing tag as the evidence for this candidate.

## Local release artifacts

The four tagged Linux artifacts are `chatapp-api:v1.0.0-rc.1-arm64`, `chatapp-web:v1.0.0-rc.1-arm64`, and the equivalent `-amd64` API and web tags. Each image runs as the image's `node` user. The manifest records image IDs, platform, and archive names. The checksum file covers the local release artifacts. ARM64 API had an emulated runtime smoke in Phase 5. The ARM64 web image was built and inspected locally for Stage A. The history bundle includes all five phase branches and the tag, with Phase 5 verification as its branch tip.

## Known limits and outstanding gates

- The Phase 5 local synthetic workload found increased messaging tail latency with concurrent media. Oracle's sustainable CPU, bandwidth, PostgreSQL and Redis headroom still need measurement under normal n8n and Hermes traffic. [Phase 5 benchmarks](phase-5-verification.md#messaging-alongside-media)
- Exact network exposure, live Caddy routes, running revisions and backup freshness depend on the current Oracle snapshot. The earlier host inventory is historical. Review the new snapshot before proposing deployment. [Read-only Oracle inventory](oracle-release-inventory.md)
- The inventory passed a synthetic redaction test and ran in a read-only Linux container with networking disabled. Docker and Caddy fixture metadata included private values that were absent from the generated report. The command has not run on Oracle.
- Google and FCM need authorized staging credentials and physical Android verification. Real-device ICE, TURN, group-call media, timed expiry, network switching, background delivery, and recovery from an actual off-host backup remain release gates. Group calling and production FCM stay disabled by default. [Group calling operations and rollback](group-call-operations.md)
- The SFU closes an affected room when authorization is revoked. If provider deletion is temporarily unavailable, the application denies new grants and retries deletion. Existing provider connections can persist until deletion succeeds or the provider stops. [Call lifecycle and authorization](group-calling.md)

GitHub branch tips were queried read-only. Release packing, scans, and verification used the local workstation. The next input is the redacted Oracle inventory and OCI firewall and bandwidth summary. Staging changes require explicit approval.
