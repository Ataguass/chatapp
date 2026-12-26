# Encryption Proof-of-Concept Report

## Status: NOT RUN

This document is a POC plan and evidence register, not a claim of successful encryption integration. As of this architecture snapshot, no browser or Android POC result has been supplied or independently observed in the ChatApp repository. The repository does not contain the required production OpenMLS bindings.

## Objective

Determine whether one maintained MLS implementation can provide interoperable E2EE across ChatApp browser and Android clients with durable client-owned state, recoverable operations and acceptable performance.

## Candidate implementations

- Primary: OpenMLS Rust core, compiled for Android and WebAssembly with thin, audited platform adapters.
- Comparator: mls-rs Rust core, using only a provider marked stable by upstream for the selected target.
- Do not implement custom protocol cryptography.

## POC topology

```mermaid
sequenceDiagram
  participant A as Android test client
  participant S as ChatApp opaque relay/API
  participant W as Browser test client
  A->>A: Generate device credential + KeyPackage
  A->>S: Publish authenticated public KeyPackage
  W->>S: Fetch KeyPackage
  W->>W: Create MLS group / Welcome
  W->>S: Upload Welcome + Commit ciphertext
  S-->>A: Deliver opaque Welcome
  A->>A: Join group and persist MLS state
  W->>S: Send MLS Application ciphertext
  S-->>A: Deliver ciphertext
  A->>A: Authenticate/decrypt locally
  A-->>W: Send reply ciphertext
```

## Required experiments

1. Android and browser key generation, credential binding and KeyPackage publication.
2. Cross-platform group creation and Welcome processing.
3. Bidirectional Application messages and authenticated sender identity.
4. Commit ordering, epoch persistence and concurrent commit conflict.
5. Restart, app process death, browser reload and low-storage recovery.
6. Device addition, approval, revocation and group removal.
7. Malformed object, replay, duplicate, reorder and stale epoch handling.
8. Backend plaintext canary scan across database, Redis, logs, traces, push and media.
9. Performance at 2/10/50/100 members.
10. Build reproducibility, binary size, WASM startup and Android native ABI coverage.

## Evidence table

| Platform/test | Result | Evidence |
|---|---|---|
| Browser crypto POC | Not run | No POC artifact/report in audited repository |
| Android crypto POC | Not run | No production JNI/UniFFI binding in audited repository |
| Browser ↔ Android interoperability | Not run | No cross-platform test output |
| Device removal / future secrecy test | Not run | No test output |
| Server plaintext canary scan | Not run | No test output |
| Performance benchmark | Not run | No benchmark output |

## Pass criteria

All experiments above must have reproducible test commands, pinned dependency versions, build artifacts, logs with secrets redacted, expected/actual results and independent review of protocol-state persistence. Any unexplained decryption failure, state fork, plaintext leak or silent identity reset is a POC failure.

## Decision

No library or protocol is approved for production on the basis of this report. Proceed only with an isolated POC branch/workspace. The final selection is deferred to the ADR after results and legal review.
