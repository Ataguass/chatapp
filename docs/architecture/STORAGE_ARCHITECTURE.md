# ChatApp v1.0 — Storage Architecture

## Principles

Store content as ciphertext at the server boundary. Keep MLS secrets and plaintext exclusively on authorized clients. Treat metadata as sensitive even when it is not encrypted. Separate account/session data from cryptographic identity and group state. Persist client protocol state atomically with the messages/commits that advance it.

## Server storage domains

| Domain | Server may store | Server must not store |
|---|---|---|
| Account/auth | account profile, password hash, sessions, device status | E2EE private keys or plaintext recovery secrets |
| Device directory | public device key/credential, signed KeyPackages, capability/version, authorization status | device private identity key |
| Message relay | opaque ciphertext, group ID, epoch/routing fields, message ID, delivery state | plaintext body, decrypted attachment preview |
| Group coordination | opaque group ID, public membership/routing state, protocol public messages | epoch secrets or decrypted group state |
| Media | ciphertext blobs, opaque object IDs, ciphertext size/hash | plaintext media, unencrypted thumbnails |
| Push | generic notification token and opaque event reference | message text, filenames, media previews |
| Operations | redacted metrics, latency, status/error codes | keys, plaintext payloads, auth tokens |

## Storage flow

```mermaid
flowchart LR
  P[Plaintext on sender device] --> ENC[MLS / media AEAD encryption]
  ENC --> C[Ciphertext envelope]
  C --> API[ChatApp API]
  API --> DB[(PostgreSQL metadata + ciphertext)]
  API --> OBJ[(Private object store ciphertext)]
  DB --> SYNC[Recipient sync]
  OBJ --> SYNC
  SYNC --> DEC[Recipient-side authentication/decryption]
  DEC --> P2[Plaintext only on recipient device]
```

## Client state

Android: use a transactional local database for message cache and MLS serialized state, with sensitive root/wrapping keys protected by Android Keystore. Do not assume Keystore can store arbitrary MLS state; wrap application keys and encrypt the database/state as required. Define backup exclusions and process-death semantics.

Browser: browser storage is exposed to same-origin script execution. Evaluate IndexedDB with application-level key wrapping and strict CSP; document that XSS or malicious extensions can compromise active keys. Do not store raw exportable long-term secrets in localStorage.

## Media object model

Generate a random per-object content key on the sender device. Encrypt file content using a reviewed AEAD construction with unique nonces; for large files use an authenticated chunked format with per-chunk nonce derivation and authenticated index/total-size metadata. Wrap the content key for intended recipients using the conversation's authenticated E2EE context. Bind object ID, conversation ID, media type and size as associated data. Server receives ciphertext only. Thumbnail and preview are independently encrypted; no server-generated plaintext thumbnails.

## Lifecycle

```mermaid
stateDiagram-v2
  [*] --> LocalPlaintext
  LocalPlaintext --> EncryptedBeforeUpload
  EncryptedBeforeUpload --> CiphertextAtServer
  CiphertextAtServer --> AuthorizedClientDownload
  AuthorizedClientDownload --> LocalAuthenticatedDecrypt
  LocalAuthenticatedDecrypt --> LocalCache
  LocalCache --> ExpiredOrDeleted
  CiphertextAtServer --> RetentionExpiry
  RetentionExpiry --> Purged
  ExpiredOrDeleted --> [*]
  Purged --> [*]
```

## Transaction and integrity rules

- Client commits protocol state and outbox record in one local transaction before reporting a send as durable.
- Server idempotency key prevents duplicate transport records; it does not replace MLS replay/state checks.
- Group commit and epoch metadata updates require durable ordering and conflict detection.
- On restore, clients must detect stale/forked state; never silently roll back cryptographic epochs.
- Ciphertext hash supports corruption detection, not authenticity by itself; protocol/AEAD authentication is mandatory.
- Backups, replicas, logs and analytics must preserve ciphertext-only boundaries.

## Retention

Apply the separate DATA_RETENTION_POLICY. Deleting a server ciphertext row does not delete recipient copies, exports or backups already held by clients. UI wording must not promise global deletion beyond the actual protocol and device capabilities.
