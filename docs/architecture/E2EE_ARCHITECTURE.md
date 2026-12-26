# ChatApp v1.0 — Proposed E2EE Architecture

## Status

Proposed architecture for review. No production E2EE implementation is approved or present in the audited main-branch snapshot. The ADR must remain Proposed until browser and Android POCs pass and the owner approves.

## Goals

- Default E2EE for new private conversations and groups.
- Server transports and stores opaque ciphertext.
- Device identity and membership changes are cryptographically authenticated.
- Forward secrecy and post-compromise security from a correctly implemented MLS library.
- Cross-platform browser and Android interoperability.
- Encrypted media, stories and backups use explicit content-key envelopes.
- No server-side plaintext search, moderation scanning or content recovery promises.

## Proposed cryptographic model

Use MLS (RFC 9420) as the leading candidate for group key establishment and authenticated group application messages. Evaluate OpenMLS first and mls-rs as a comparator. A 1:1 conversation may be represented as a two-member MLS group for a single protocol/state model, subject to POC usability and product semantics. Do not assume that this is automatically equivalent to Signal's per-device Double Ratchet UX; validate asynchronous delivery, device fan-out and recovery.

Use one MLS client identity per device. An account can own multiple devices, but the account identifier itself is not the cryptographic identity. Device addition requires explicit authorization and a visible identity change event.

## Logical architecture

```mermaid
flowchart TB
  subgraph Clients
    A[Android app + native MLS adapter]
    W[Browser app + WASM MLS adapter]
    A --> LA[Local encrypted state store]
    W --> LW[Browser state adapter]
  end
  subgraph Server
    API[Auth / device authorization]
    K[KeyPackage directory]
    R[Opaque message relay + sync]
    G[Group metadata / ordering]
    M[Ciphertext media object store]
    P[Generic push notifications]
  end
  A <-->|HTTPS / WSS ciphertext| API
  W <-->|HTTPS / WSS ciphertext| API
  API --> K
  API --> R
  API --> G
  API --> M
  API --> P
```

## Send/receive sequence

```mermaid
sequenceDiagram
  participant C as Sender client
  participant API as ChatApp API
  participant DB as Ciphertext store
  participant D as Recipient device
  C->>C: MLS encrypt + persist outbound protocol state transactionally
  C->>API: ciphertext, group ID, epoch, opaque routing metadata
  API->>DB: store ciphertext/idempotency record
  API-->>C: durable accepted receipt
  API-->>D: notify / sync available
  D->>API: fetch ciphertext after authorization
  API-->>D: ciphertext
  D->>D: verify MLS state, authenticate and decrypt locally
  D->>D: persist inbound state and deduplication atomically
```

## Server responsibilities

Authenticate accounts and device sessions; authorize device enrollment; publish/fetch public KeyPackages; relay ciphertext and MLS public protocol messages; enforce message size/rate limits; provide durable ordering/idempotency and sync cursors; store encrypted media; issue generic push; maintain non-secret routing metadata; and provide abuse controls that do not require reading message bodies.

The server must not generate or escrow group epoch secrets, decrypt message bodies, accept plaintext fallback silently, or treat a successful login as proof that a device's E2EE identity is trusted.

## Device authorization flow

```mermaid
sequenceDiagram
  participant N as New device
  participant S as ChatApp service
  participant E as Existing trusted device
  N->>S: authenticated account session + public device proposal
  S->>E: generic "new device request" notification
  E->>E: show device details + identity verification
  E->>S: signed approval bound to request nonce and device key
  S-->>N: approved status / authorization token
  N->>N: create or join MLS groups via authenticated protocol flow
  S->>E: audit event; existing devices process membership changes
```

Recovery is a separate flow, not an invisible password reset. If no trusted device or recovery secret exists, the product must clearly explain that encrypted history may be unrecoverable.

## Application-layer message envelope

Define a versioned, bounded envelope containing opaque conversation/group identifier, protocol version, epoch, sender device reference, message ID/idempotency key, ciphertext bytes, server receipt timestamp and optional routing hints. Do not put plaintext preview, contact names, file names or secret material in the envelope. All security-relevant fields must be cryptographically bound by the protocol or authenticated associated data; server-controlled routing fields must not be trusted as cryptographic identity.

## Search, moderation and notifications

Search is client-side over locally decrypted content. Server search can cover public profile data and non-sensitive metadata only. Push contains generic "new message" hints, not content or attachment previews. Abuse reports require explicit user action to submit selected plaintext/context; make this disclosure visible. Do not promise server-side content moderation over E2EE content.

## Open decisions

MLS library/version/provider, credential format, identity transparency or key-change verification, 1:1 group model, multi-device fan-out semantics, attachment chunking, browser key storage, recovery, call media E2EE and migration behavior. All require POC and ADR approval.
