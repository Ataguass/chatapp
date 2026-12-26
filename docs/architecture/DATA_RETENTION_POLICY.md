# ChatApp v1.0 — Data Retention Policy Proposal

**Status:** Proposed; legal, operational and product approval required. This is not legal advice and is not a statement of current production retention.

## Principles

Collect the minimum metadata needed to deliver, secure and operate the service. Do not retain plaintext because the server should not receive it. Define retention by data class, purpose, owner and deletion path. Distinguish deletion from cryptographic erasure and from removal of copies already downloaded by recipients.

## Proposed schedule

| Data class | Proposed retention | Notes |
|---|---|---|
| Account profile | While account active; deletion workflow thereafter | Legal/accounting exceptions require review |
| Auth sessions / refresh tokens | Until expiry/revocation; security audit metadata separately bounded | Store token hashes, not bearer secrets |
| Device directory / public KeyPackages | Active device lifecycle; consumed KeyPackages removed atomically | Never retain private keys |
| Message ciphertext | Until user/group retention policy or deletion action; default policy to be chosen | Server cannot infer plaintext semantics |
| Delivery/read receipts | Short operational window; proposed 90 days | Product decision; avoid indefinite behavioral history |
| Encrypted media | Same lifecycle as parent message plus bounded orphan cleanup | Backups/replicas have separate purge schedule |
| Stories | Expire at configured product lifetime; purge after bounded grace period | Recipients may retain copies |
| Push tokens | Until invalidated/logout; remove provider-invalid tokens | No content in payload |
| Security/audit events | Proposed 180 days, minimize IP/device detail | Validate legal and abuse needs |
| Operational logs | Proposed 30 days hot, aggregate metrics longer | Redact identifiers and all secrets |
| Backups | Proposed 30-day rolling window | Ciphertext remains ciphertext; deletion propagation documented |
| Abuse reports | Case-specific retention with access controls | User explicitly submits content/context |

These durations are starting proposals, not approved defaults. Jurisdiction-specific obligations, abuse response needs, cost and user expectations must be reviewed before release.

## Deletion flow

```mermaid
flowchart TD
  R[User deletion request] --> A[Authenticate and confirm scope]
  A --> S[Mark object/account pending deletion]
  S --> P[Purge primary rows and object blobs]
  P --> C[Invalidate caches, search indexes and queues]
  C --> B[Expire from backups under documented schedule]
  B --> E[Record minimal deletion receipt]
  E --> D[Explain recipient/device copies may remain]
```

## Required product wording

- "Delete for me" removes the local copy and server copies within the stated policy; it cannot remove recipient exports.
- "Delete for everyone" is best-effort within a defined time window and cannot guarantee removal from offline devices, screenshots or backups already restored.
- Expiring stories/messages cannot guarantee recipients did not capture content.
- Account deletion does not magically revoke plaintext already decrypted on another device.

## Approval required

Choose default message retention, receipt retention, story expiry, deletion windows, backup expiry, legal hold rules and abuse-report retention. Publish a privacy notice consistent with actual system behavior.
