# ChatApp v1.0 — Multi-Device Synchronization

## Goals

Allow a user to authorize multiple devices without sharing a server-readable master private key. Each device has its own cryptographic identity and MLS state. Device addition/removal must be visible and authenticated. Sync must tolerate offline devices without silently forking group state.

## Device model

- Account ID is an application identity, not an MLS credential.
- Each device has a unique device ID, key pair, credential binding, authorization state and protocol state.
- Public KeyPackages are published to the service; private keys remain on the originating device.
- Existing trusted device approves new device; account password alone does not silently authorize E2EE identity.
- Revocation updates account authorization and triggers authenticated MLS membership changes for every affected group.

## Device lifecycle

```mermaid
stateDiagram-v2
  [*] --> Pending
  Pending --> Approved: existing-device approval
  Pending --> Rejected: user rejects / timeout
  Approved --> Active: credential + group enrollment
  Active --> RevocationPending: user revokes
  RevocationPending --> Revoked: group removals committed
  Active --> Lost: device reported lost
  Lost --> RevocationPending
  Revoked --> [*]
  Rejected --> [*]
```

## Sync architecture

Server provides ordered opaque event/ciphertext cursors, deduplication IDs and bounded replay. Client stores per-group epoch and last processed event transactionally. MLS protocol messages are processed in protocol order; out-of-order application messages are buffered only within bounded policy. A stale device may need a fresh Welcome/re-add flow or explicit history transfer; do not invent a server-side secret recovery path.

## Device addition flow

```mermaid
sequenceDiagram
  participant N as New device
  participant S as ChatApp service
  participant O as Existing device
  N->>S: request enrollment + public device proposal
  S->>O: notify pending enrollment
  O->>O: show device identity/fingerprint and approve
  O->>S: signed approval bound to nonce and public key
  S-->>N: approval result
  N->>N: generate local secrets and MLS state
  N->>S: publish KeyPackages
  O->>S: publish required group protocol messages
  S-->>N: deliver Welcome / sync events
  N->>N: join groups and persist state
```

## History transfer choices (approval required)

1. **No history transfer:** simplest; new device receives future messages only.
2. **Existing-device encrypted transfer:** existing device encrypts a bounded history export to new device's authenticated public key.
3. **Encrypted backup restore:** device uses a user-held recovery secret to decrypt a backup.

Do not silently let the backend decrypt and re-encrypt history. Each option has UX, threat-model and recovery implications.

## Adversarial tests

Concurrent device approvals; revoked device reconnects; offline device returns after multiple epochs; lost device removal; duplicated/reordered sync events; server cursor rollback; stale KeyPackage; device clock skew; partial group enrollment; device transfer interruption; restore to older protocol state.
