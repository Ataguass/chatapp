# Architecture Decision Record — ChatApp v1.0 E2EE

- **Status:** Proposed — NOT APPROVED
- **Date:** 2026-12-26
- **Scope:** Messaging, groups, devices, storage, media, calls and recovery
- **Decision owner:** ChatApp product owner

## Context

ChatApp has a conventional web-first messaging backend with server-side message handling and private media storage. The product goal is a Telegram/WhatsApp-inspired experience with default end-to-end encryption. The current repository snapshot does not demonstrate a complete E2EE client or server ciphertext boundary. A full messaging refactor must not begin until this ADR is approved.

## Options considered

1. Keep server-readable messages and add transport encryption only — rejected for E2EE goal.
2. Build custom cryptographic protocol — rejected due to unacceptable security/maintenance risk.
3. Use Signal libsignal — technically relevant, but external use is explicitly unsupported upstream and AGPL-3.0 requires legal review.
4. Use MLS with OpenMLS — leading candidate; MIT, RFC 9420 implementation, Android/WASM targets built in CI but not all target-tested; audit findings and exact release need review.
5. Use MLS with mls-rs — comparator; Apache-2.0 OR MIT, WASM support and configurable storage; upstream states no full third-party security audit yet.

## Proposed direction (not approved)

- POC OpenMLS first; compare mls-rs with identical cross-platform scenarios.
- MLS for groups and evaluate a two-member MLS group for 1:1 to reduce protocol diversity.
- One cryptographic identity per device, explicitly approved by an existing trusted device or a separately approved recovery ceremony.
- Browser and Android clients own private keys and MLS state.
- Server handles authentication, device authorization metadata, KeyPackage directory, opaque ciphertext relay, ordering/idempotency, encrypted media objects and generic push.
- Client-side media encryption; per-object keys wrapped through authenticated E2EE context.
- Calls use separate media-frame E2EE/key management; do not assume MLS protects WebRTC frames.
- New E2EE conversations use a versioned mode; existing plaintext conversations remain clearly legacy until explicitly migrated/replaced.
- Backup is client-encrypted; password reset does not restore E2EE keys.

## Consequences

Positive: single standards-based group protocol candidate, server-blind content, cross-platform Rust core potential, additive migration path.

Costs/risks: native and WASM wrappers, durable state complexity, browser XSS exposure, device approval UX, key recovery trade-offs, MLS epoch coordination, media/call key distribution, no server-side plaintext search/moderation, license/version maintenance and independent audit cost.

## Evidence currently available

- Repository architecture audit: see CURRENT_ARCHITECTURE_AUDIT.md.
- OpenMLS, mls-rs and libsignal public documentation: see CRYPTO_LIBRARY_EVALUATION.md.
- Browser POC: not run.
- Android POC: not run.
- Cross-platform interoperability: not run.
- Production E2EE: not implemented/verified in audited main snapshot.

## Decisions requiring owner approval

1. Approve MLS as the POC direction (not yet production protocol selection).
2. Approve OpenMLS as primary POC candidate and mls-rs as comparator.
3. Approve two-member MLS evaluation for 1:1.
4. Choose device enrollment and identity verification UX.
5. Choose history transfer and backup/recovery model.
6. Choose retention/deletion defaults.
7. Define call E2EE scope and whether calls are excluded from first encrypted release until validated.
8. Choose migration behavior for existing conversations.
9. Approve budget, provider/region, reliability targets and supported platforms.
10. Approve whether v1.0 may ship in stages with legacy conversations clearly labeled.

## Gate

**No full messaging refactor, production cryptographic integration or destructive data migration is authorized by this proposed ADR.** Obtain explicit owner approval after reviewing the POC evidence, threat model, legal/license assessment and cost model.
