# ChatApp v1.0 — Current Architecture Audit

**Audit snapshot:** public repository `main`, commit `7bcd2be5706c1e19a7d5ddaa518314c9cb17acbb`. This is a source/configuration inspection, not a complete line-by-line audit, penetration test, runtime validation or production-data review.

## Executive summary

ChatApp is a web-first messaging product foundation. The inspected repository includes a Next.js 16 / React 19 web client, an Express 5 TypeScript API, PostgreSQL/Prisma persistence, Redis, Socket.IO, Firebase authentication/push integration, private server-side media, browser WebRTC direct calls and LiveKit group calls.

**E2EE status:** the inspected codebase does not contain a complete client-side E2EE implementation, MLS state machine, OpenMLS dependency, Rust workspace, WASM crypto package or Android JNI crypto binding. The message service handles ordinary message content on the server. The attachment pipeline stores server-side media and metadata. Therefore the current product must not be described as end-to-end encrypted. HTTPS/TLS and private media storage protect other boundaries but do not stop the application server from reading plaintext submitted to it.

## Runtime architecture

```mermaid
flowchart TB
  WEB[Next.js 16 / React 19 browser] -->|same-origin API/BFF| API[Express 5 / TypeScript API]
  WEB <-->|Socket.IO| API
  AND[Android integration harness] -->|HTTPS / session| API
  API --> PG[(PostgreSQL 16 / Prisma 6)]
  API --> REDIS[(Redis 7)]
  API --> MEDIA[(Private media volume)]
  API --> FCM[Firebase Auth / FCM]
  WEB <-->|WebRTC direct media| PEER[Remote browser]
  API -->|room creation / grants| SFU[LiveKit SFU]
  WEB <-->|WebRTC group media| SFU
```

## Components observed

- **Web:** Next.js App Router, React, same-origin API routes, HTTP-only access/refresh cookies; short-lived realtime token held in memory.
- **Backend:** Express 5, TypeScript and Socket.IO; modules cover auth, users/devices, conversations, messages, stories, notifications, direct calls, group calls and administration.
- **Persistence:** PostgreSQL with Prisma schema/migrations. Entities include users, devices, sessions, conversations, memberships, messages, attachments, stories, call history and notification jobs.
- **Cache/coordination:** Redis for rate limits and operational coordination.
- **Media:** private directory/Compose volume; upload validation includes type/size/signature checks and SHA-256 metadata; authorized download is server-mediated. SHA-256 is not encryption.
- **Calls:** direct browser calls use API signaling and ICE configuration; group calls use LiveKit room/grant orchestration. Inspected provider code does not demonstrate a configured client E2EE key provider.
- **Android:** the repository's `integration/android` is an integration/test harness, not proof of a complete production Android client or native MLS implementation. A separate mock UI prototype described in project notes is not part of this main-branch audit.

## Existing functionality to retain

Registration/login, password and Google auth flows, token rotation/revocation, profiles, blocking, device/session listing and revocation, direct and group conversations, invitations, durable message identifiers and ordering, pagination/sync, receipts, replies, reactions, edits/deletes, attachments, stories/privacy/expiry, push queueing, call history, direct/group call orchestration, health/operations, deployment scripts, backup/restore, contracts and existing tests.

## Important E2EE gaps

1. Message plaintext is handled by server-side message logic.
2. Existing attachment metadata and media flow do not prove client-side encryption.
3. Device/session records are not equivalent to cryptographic device identities or MLS credentials.
4. Push payload minimization and server log redaction need an explicit E2EE contract.
5. Group membership needs cryptographically authenticated MLS proposals/commits and epoch ordering.
6. Multi-device history and recovery need explicit key ownership and authorization design.
7. LiveKit room grants/signaling are not themselves proof of media E2EE.

## Unknowns and limits

No production telemetry, actual VPS sizing, cloud invoices, Android runtime results, browser crypto POC, threat-model signoff or independent security report was available in this repository snapshot. These are open evidence items, not assumed failures.

## Audit conclusion

Retain the conventional product infrastructure where useful. Add E2EE as a client-owned cryptographic boundary and opaque transport/storage capability. Do not convert existing plaintext rows in place. Existing conversations should be explicitly classified as legacy/non-E2EE until users migrate or create new encrypted conversations under a separately approved migration plan.
