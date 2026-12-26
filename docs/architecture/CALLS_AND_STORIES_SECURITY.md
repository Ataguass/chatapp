# ChatApp v1.0 — Calls and Stories Security

## Calls

The existing architecture has browser WebRTC direct calling and LiveKit group-call orchestration. Signaling encryption/TLS and authenticated room grants do not by themselves prove media is end-to-end encrypted. A media SFU can ordinarily forward encrypted transport packets but must not hold the application media decryption key if the product claims E2EE.

### Proposed call model

- Keep API signaling for call setup, presence and ICE/TURN negotiation.
- Keep LiveKit as a candidate SFU only after validating its client E2EE support and exact SDK/platform capabilities.
- Generate a call-specific media key on authorized endpoints.
- Distribute/rotate that key through authenticated E2EE context (for example, an MLS application message), not through server-readable room metadata.
- Ensure key changes on participant join/leave and device revocation.
- Treat TURN relay and SFU as untrusted for media plaintext.
- Document that metadata (participants, timing, IP/relay and room duration) may remain visible.

### Call key flow

```mermaid
sequenceDiagram
  participant A as Caller client
  participant E as E2EE group context
  participant S as ChatApp signaling
  participant F as LiveKit SFU
  participant B as Recipient client
  A->>E: create call media key
  A->>E: distribute authenticated key material
  A->>S: request call / room
  S-->>A: room credentials (no media key)
  A->>F: encrypted media frames
  F-->>B: forward encrypted frames
  B->>E: obtain authorized media key
  B->>B: decrypt media locally
```

Do not assume MLS automatically encrypts WebRTC media. Validate SFrame/media frame encryption, key provider APIs, key rotation, simulcast, recording, SFU compatibility and Android/browser parity.

## Stories

Stories are encrypted media objects with a recipient policy. Encrypt image/video/audio and thumbnails on the client. Deliver per-recipient or group-wrapped content keys using an authenticated E2EE context. Server may store expiry, opaque audience references and ciphertext size, but not plaintext story media or preview. Audience changes and deletion semantics must be explicit; already authorized recipients may have retained copies.

## Recording and abuse reports

Call recording, server-side transcription, AI summaries and content moderation conflict with strict E2EE unless performed endpoint-side or through an explicitly disclosed opt-in recipient. Default server recording is prohibited under the proposed E2EE model. Abuse reporting requires user-selected content submission with clear disclosure.

## Acceptance tests

SFU cannot decrypt media; wrong key fails; participant removal rotates/invalidates future call key; reconnect handles key epoch; stories and thumbnails are ciphertext at rest; audience change blocks future access; expiry purges server object; no push preview contains plaintext.
