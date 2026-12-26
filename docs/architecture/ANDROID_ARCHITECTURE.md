# ChatApp v1.0 — Android Architecture

## Current state

The audited GitHub main branch contains `integration/android` as an integration/test harness. A separate development report describes a mock-only native Java UI under `mobile/android` with Chats and Conversation screens and a successfully built debug APK, but no emulator installation/launch was performed in that report. That prototype is not evidence of production E2EE or backend integration. Keep test harness and production app separate.

## Recommendation

Preserve the mock prototype and evolve it incrementally. Evaluate Kotlin for the production application layer; Java/Kotlin interoperate, so no immediate rewrite is required. Keep the cryptographic core behind a narrow native adapter (JNI/UniFFI/C ABI) with versioned, typed APIs. Do not put cryptographic state logic in Activities or UI ViewModels.

## Layered architecture

```mermaid
flowchart TB
  UI[Compose or existing Views: screens/navigation] --> VM[ViewModels / UI state]
  VM --> UC[Use cases]
  UC --> REPO[Repository interfaces]
  REPO --> API[HTTP / WebSocket transport]
  REPO --> CRYPTO[Crypto facade]
  CRYPTO --> MLS[Native Rust MLS adapter]
  CRYPTO --> MEDIA[Media AEAD adapter]
  REPO --> LOCAL[Transactional local store]
  LOCAL --> KEY[Android Keystore-wrapped key]
```

## Responsibilities

- **UI:** rendering, accessibility, navigation and user intent only.
- **ViewModels/use cases:** application state and orchestration; no raw key handling.
- **Repositories:** switchable mock/real data sources; enforce explicit conversation security mode.
- **Transport:** authenticated HTTPS/WSS, opaque ciphertext, retry/idempotency and sync cursors.
- **Crypto facade:** typed encrypt/decrypt, process protocol messages, serialize/restore state, device enrollment and media-key wrapping.
- **Native MLS adapter:** maintained Rust library; no custom protocol; strict error mapping and memory hygiene.
- **Local store:** transactional messages/outbox/protocol state; encrypt sensitive state and exclude secrets from Android Auto Backup.
- **Keystore:** protect wrapping keys and device-local secrets where supported; do not assume hardware-backed availability on every device.

## Device security

Use Android Keystore for non-exportable wrapping keys where supported. Encrypt local DB/protocol state with an application key wrapped by Keystore. Define biometric/device-credential policy and recovery behavior. Avoid secrets in logs, analytics, clipboard, intents, crash reports and screenshots. Handle process death, app upgrades, key invalidation, device lock, backup/restore and low storage.

## Build and release

Separate application ID, signing keys and build variants for mock, internal E2EE test and release. Never ship test identities or debug keys. Add reproducible Gradle builds, dependency verification, SBOM, static analysis, unit/instrumentation tests and physical-device matrix. The existing integration harness remains a separate test target.

## POC gates

Android ABI builds for chosen Rust library; JNI/UniFFI boundary fuzzing; state persistence across process death; Keystore invalidation; API 26+ compatibility; large media; accessibility; offline and low-storage behavior; cross-platform MLS interop.
