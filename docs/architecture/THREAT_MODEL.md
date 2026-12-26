# ChatApp v1.0 Threat Model

## Security objective

Protect message and attachment content so the ChatApp API, database, Redis, media volume, push provider and SFU cannot decrypt private conversations. Protect group state against unauthorized membership changes. Provide forward secrecy and post-compromise security where supported by the selected protocol. Minimize metadata and document what remains visible.

E2EE does not protect a compromised endpoint while plaintext/keys are in use, prevent recipients from copying content, guarantee delivery, hide all traffic metadata or eliminate denial of service.

## Assets

- Account credentials, recovery secrets and authentication sessions.
- Per-device identity/signing keys and credential-to-account bindings.
- MLS KeyPackages, group state, epoch secrets, proposals, commits and transcript state.
- Plaintext in endpoint memory, local database, clipboard, notifications and backups.
- Message ciphertext, encrypted attachments, thumbnails and story media.
- Device authorization/revocation state and identity verification records.
- Backup encryption keys and recovery packages.
- Call media keys, signaling metadata, room grants and TURN credentials.

## Adversaries and trust boundaries

1. **Backend/database operator or compromise:** can inspect server rows, logs, queues and stored files; must not recover conversation plaintext or group secrets.
2. **Malicious group member:** may submit malformed protocol objects, replay, race commits, add a rogue device or retain content received while authorized.
3. **Network attacker:** can observe, block, delay, replay or reorder packets. TLS protects transport; application cryptography authenticates ciphertext and protocol state.
4. **Compromised endpoint/browser extension:** can read plaintext and keys while the endpoint is active. Browser XSS is a critical endpoint compromise.
5. **Account takeover:** attacker may register a device, replace identity keys, abuse password reset or recovery. Device addition must require existing-device approval or a separately approved high-friction recovery flow with identity-change warnings.
6. **Malicious/buggy storage or sync:** can drop, duplicate, reorder or roll back ciphertext and MLS state. Clients must detect stale/forked state and fail closed.
7. **Push/SFU/media infrastructure:** receives opaque hints/ciphertext only, never content keys.

## Threat-to-control matrix

| Threat | Required control and adversarial evidence |
|---|---|
| Server reads message body | Encrypt before API submission; plant plaintext canaries and search DB, Redis, logs, traces, queues and backups. |
| Unauthorized device joins | Authenticated device credential, approved KeyPackage, explicit existing-device approval, device list and identity-change warning. |
| Removed group member reads future content | MLS Remove + Commit; verify removed device cannot decrypt later epoch messages. It may retain past plaintext. |
| Replay/duplicate/stale epoch | MLS processing, idempotent delivery and durable epoch/commit ordering; fuzz duplicate/reordered deliveries. |
| Server rollback/fork | Persist epoch and protocol state atomically; reject stale state; explicit conflict recovery. |
| Backup compromise | Client-side encrypted archive; recovery key separate from server; wrong-password/corruption/rollback tests. |
| Attachment substitution | AEAD authenticated encryption; bind conversation, message, file ID, size and media type as associated data; verify tag before rendering. |
| Push leakage | Generic push payload; client fetches ciphertext after auth; inspect FCM payloads and provider logs. |
| SFU decrypts call media | Use supported client E2EE/SFrame mechanism; distribute media key through authenticated E2EE context, not SFU grants. |
| XSS steals browser keys | Strict CSP, minimize third-party scripts, Trusted Types where feasible, dependency controls, short key lifetime and reviewed browser storage design. |
| Native memory/log leakage | No secret logging, minimize plaintext lifetime, Keystore-wrapped local root key, crash-report redaction and backup policy. |
| Metadata correlation | Document visible sender/recipient/device IDs, membership, timing, sizes, IPs and call metadata; minimize collection and retention. |

## Adversarial and failure test catalogue

- Two devices concurrently process different commits for one epoch.
- Stale device sends old-epoch application message after removal.
- Malformed Welcome, KeyPackage, Proposal and Commit objects.
- Client crashes after ciphertext upload but before protocol-state commit.
- Client persists protocol state but message upload fails.
- Database restore replays older ciphertext or group epoch.
- Member leaves while offline and reconnects with stale state.
- New device approval races old-device revocation.
- Membership changes during large attachment transfer.
- FCM delivers notification after logout/revocation.
- Browser tab crashes between encryption, send and local transaction commit.
- SFU restart or call-key rotation fails mid-call.
- Storage returns truncated, swapped or corrupted chunks.
- Device clock skew, low disk, process death, app upgrade and partial database migration.

## Residual risks and claims policy

E2EE cannot prevent recipients copying content, protect a compromised endpoint, conceal all metadata or guarantee recovery without a recoverable secret. A password reset must not silently recreate lost E2EE identity keys. A passing test suite is evidence only for the tested cases; it is not proof that vulnerabilities are absent. Security claims require explicit scope, independent review and documented residual risks.
