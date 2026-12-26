# ChatApp v1.0 — Release Criteria

## Purpose

Define evidence required before a public v1.0 release. Passing automated tests does not prove the absence of vulnerabilities. No release criterion is satisfied by a mock-only test when real platform behavior is required.

## Release principles

- Default E2EE for the conversation types advertised as encrypted.
- No silent downgrade or plaintext fallback.
- Server stores/relays opaque message and media ciphertext.
- Device identity and authorization are understandable and auditable.
- Failure and recovery behavior is explicit.
- Security claims match independently reviewed evidence.
- Privacy, retention and recovery promises match implementation.

## Mandatory gates

| Gate | Required evidence | Release blocker if absent |
|---|---|---|
| Architecture | Approved ADR, threat model, protocol/version and data-flow diagrams | Yes |
| Crypto library | Pinned version, license review, advisory review, upstream audit/finding review | Yes |
| Browser POC | Browser crypto build and interoperability test report | Yes |
| Android POC | Real Android native build, install, launch and state-persistence report | Yes |
| Cross-platform | Android↔browser send/receive, group commit and device removal | Yes |
| Server opacity | Canary scan proves no plaintext in DB, Redis, logs, traces, push, media and backups | Yes |
| Device authorization | Existing-device approval, key-change warning, revocation tests | Yes |
| Group security | Add/remove, stale epoch, concurrent commit and replay tests | Yes |
| Media | Client-side encryption, authenticated chunks, encrypted thumbnails and lifecycle tests | Yes |
| Calls | Media E2EE evidence against SFU/TURN threat model; or calls excluded from E2EE claim | Yes for any advertised E2EE calls |
| Backup/recovery | Wrong-key, corruption, rollback, lost-device and recovery UX tests | Yes for advertised backup |
| Migration | Additive migration, legacy labeling, rollback rehearsal, no silent downgrade | Yes |
| Android quality | Physical-device tests, supported API matrix, accessibility, crash and lifecycle tests | Yes |
| Web quality | Supported browser matrix, CSP/XSS controls, storage and recovery tests | Yes |
| Reliability | Load, soak, retry, offline, process-death, DB restore and object restore tests | Yes |
| Operations | Monitoring, incident response, backup drills, RPO/RTO, rate limits | Yes |
| Privacy/legal | Retention policy, privacy notice, license and jurisdiction review | Yes |
| Independent review | External cryptographic/security review and remediation disposition | Yes |

## Adversarial acceptance suite

Must include malformed protocol messages, duplicate/reordered ciphertext, stale epochs, concurrent commits, device revocation while offline, malicious KeyPackages, server rollback, partial database transactions, browser crash during send, Android process death, key invalidation, corrupted backup, media substitution, SFU compromise assumptions, push leakage and log/trace canaries.

## Product acceptance

- No misleading encryption badge on legacy/plaintext conversations.
- Users can inspect authorized devices and identity changes.
- Users understand backup/recovery limits.
- Notifications do not reveal plaintext by default.
- Account password reset does not silently reset E2EE identity.
- Deletion and disappearing-message wording reflects recipient copies and backup limits.
- Accessibility and localization are tested.

## Evidence and sign-off

Every criterion must link to a commit, reproducible test command, report, artifact or reviewer sign-off. Record owner, date, environment, result and residual risk. A test pass is not proof of no vulnerabilities; release requires a documented security review and accepted residual risks.

## Release decision

The release owner must explicitly approve: protocol and library, cipher suite, device trust model, backup/recovery, retention, call encryption scope, legacy migration, infrastructure budget, supported platforms and remaining risks. Any unresolved Critical/High security finding blocks release unless the independent reviewer and product owner document an explicit, defensible exception.
