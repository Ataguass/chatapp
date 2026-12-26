# ChatApp v1.0 — Migration Plan

## Principle

Do not reinterpret existing plaintext records as ciphertext, overwrite old message bodies with opaque bytes, or force an irreversible migration before E2EE architecture approval. Use an additive, versioned rollout with explicit conversation security mode.

## Proposed conversation modes

- `legacy_plaintext`: existing server-readable conversation; clearly labeled as not E2EE.
- `e2ee_mls_v1`: new conversation/group using the approved MLS protocol/version and cipher suite.
- `migration_pending`: user-visible transition request; no ambiguous mixed-mode message behavior.

## Rollout stages

1. **Inventory:** enumerate message, attachment, story, call, notification and search dependencies on plaintext.
2. **Schema additive changes:** add protocol version, encryption mode, group ID, epoch, ciphertext bytes, sender device ref, idempotency ID and encrypted attachment object fields. Preserve existing columns.
3. **Server opaque transport:** add new endpoints/events that validate envelope shape/size and authorization without decrypting.
4. **Client POC:** release internal builds only; feature flag disabled for users.
5. **New E2EE conversations:** allow opt-in/internal accounts first; verify cross-platform interoperability.
6. **Group/device lifecycle:** add/remove devices, commit ordering and recovery.
7. **Media and calls:** separate acceptance gates.
8. **User rollout:** staged cohorts, monitoring for transport failures and safe rollback.
9. **Legacy policy:** retain legacy conversations as legacy or offer a clearly explained new encrypted conversation. Do not silently claim old history became E2EE.
10. **Deprecation:** remove plaintext paths only after product, data and legal review.

## Data flow migration

```mermaid
flowchart TD
  OLD[Existing plaintext conversation] --> LABEL[Mark legacy_plaintext]
  LABEL --> KEEP[Continue supported legacy behavior]
  LABEL --> NEW[User chooses new E2EE conversation]
  NEW --> ENROLL[Authorize device identities]
  ENROLL --> MLS[Create MLS group and verify members]
  MLS --> CIPHER[Ciphertext-only messaging]
  CIPHER --> ACCEPT[Acceptance evidence + staged rollout]
```

## Compatibility and rollback

Version every client envelope and protocol state. Server must reject unknown versions safely. A rollback may disable new E2EE enrollment but must not convert ciphertext to plaintext or downgrade an encrypted conversation silently. Clients should pin protocol mode and warn on unexpected downgrade. Maintain migration scripts with expand/contract phases, backups and tested rollback.

## Data migration risks

Existing server-side search, previews, notification text, moderation, attachment previews and reply rendering may depend on plaintext. Inventory and replace each dependency before E2EE rollout. Existing plaintext data remains plaintext unless clients explicitly re-encrypt it; server-side conversion would violate the trust boundary.

## Exit criteria

All affected API contracts, event payloads, database constraints, migrations, clients and operational dashboards understand both modes; no silent fallback; rollback rehearsal passes; architecture and privacy wording approved.
