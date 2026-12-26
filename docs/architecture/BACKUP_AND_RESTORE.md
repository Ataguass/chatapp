# ChatApp v1.0 — Backup and Restore

## Security objective

A server backup must not make the server capable of decrypting E2EE history. Backup encryption keys are derived/managed on the client and are not recoverable by a password-reset endpoint. Users must understand that losing all authorized devices and recovery material may mean permanent loss of encrypted history.

## Proposed model

- Client serializes only the explicitly selected history/state.
- Encrypt archive locally with a reviewed password-based KDF and AEAD format, versioned and parameter-bounded.
- Recovery secret is high entropy, user-held or generated with a clear offline recovery kit; do not store plaintext recovery secret on server.
- Server stores opaque encrypted archive and minimal metadata/size/timestamps.
- Bind archive manifest, format version, account/device scope and ciphertext hash as authenticated data.
- MLS state restore must detect rollback and reconcile with current group epochs; restoring an old state must not silently permit stale commits.

## Flow

```mermaid
sequenceDiagram
  participant D as Authorized device
  participant K as Local key/recovery UX
  participant S as ChatApp backup service
  D->>D: serialize selected state/history
  D->>K: obtain/derive recovery key locally
  K-->>D: key material
  D->>D: encrypt archive + authenticate manifest
  D->>S: upload ciphertext archive
  S-->>D: opaque backup receipt
  Note over S: Server never receives recovery key
  S-->>D: later download ciphertext
  D->>K: user supplies recovery material
  K-->>D: key material
  D->>D: authenticate/decrypt and validate rollback
```

## Failure cases

Wrong password, low-entropy password, corrupted archive, truncated upload, interrupted restore, malicious archive size/parameters, rollback, missing group epoch, revoked device, compromised recovery phrase, account password reset without E2EE recovery material.

## Decisions required

- Is backup optional or default?
- Recovery phrase vs passphrase vs existing-device transfer?
- Does backup include message history, attachments, MLS state, or only a subset?
- Backup frequency and retention.
- Recovery UX and loss warnings.
- Whether a recovery key can authorize new devices (recommend separate purpose-specific keys).
- How to detect and handle stale group state after restore.

## Release gate

No backup feature is accepted until wrong-key/corruption/rollback tests pass, secret handling is independently reviewed, and the product clearly explains unrecoverable-loss scenarios.
