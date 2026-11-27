# Group calling architecture and client integration

The group-call module runs in the existing single API process. PostgreSQL owns call state, group membership, invitation eligibility and admission slots. LiveKit v1.13.11 carries the audio and video over WebRTC. Direct calls continue to use the existing peer-to-peer signaling and Coturn paths.

## Lifecycle

| Operation | Authoritative behavior |
| --- | --- |
| Start | A current group member provides a UUID and selects voice or video. The API atomically reserves the UUID, conversation and capacity. It provisions a private room, records the call as active and queues eligible invitations. Retrying the same creator, conversation and kind returns the original call. A conflicting reuse returns `409`. |
| Invite | Eligible members have a 45-second invitation. Accepting selects the account's first admitted device and session for this room. Declining dismisses the invitation for that account. A current member can still join an active call directly when eligible. |
| Join or rejoin | The API rechecks membership, the session, the installation, participant capacity and blocks before issuing a scoped grant. One account uses one device and session for the life of the room. An admitted slot counts toward capacity after leaving, so repeated joins stay bounded and cannot transfer the slot to another device. |
| Connect | LiveKit snapshots set the admitted slot's `reserved`, `connected`, `disconnected` or `left` state and the microphone, camera and screen-share flags. The client SDK supplies immediate media state and active speakers. The API's snapshots can lag the media connection. |
| Disconnect | A disconnected participant can use the SDK's reconnect path within the configured window. If it fails while the call is still active, fetch current state and request a fresh grant from the same selected installation and session. A client that leaves explicitly should disconnect locally before posting `leave`. |
| Cancel or end | The creator, owner or admin can end the call. Cancellation is for calls with zero admissions. A terminal call remains in history for eligible members. Compute duration from `startedAt` and `endedAt`. Deleted conversations cannot expose their call history. |
| Expire or recover | Idle, expired, lost and abandoned rooms become terminal. If LiveKit restarts and loses its in-memory room, the API reconciles the old call to `room_lost`. Create a new call with a new UUID to resume the conversation. |

The provider room name is randomly generated. Participant grants use a per-room opaque identity and permit joining the assigned room, subscribing and publishing the allowed sources. Voice allows microphone only. Video adds camera. An owner or admin can also publish a shared screen and its audio on video calls. Client-side code should use the SDK for track selection, quality and active speaker updates. [LiveKit grants reference](https://docs.livekit.io/frontends/reference/tokens-grants/)

Use `expiresAt` as the client deadline for obtaining a fresh grant. The pinned LiveKit verifier allows one minute of JWT clock tolerance, and live sessions can receive refreshed media tokens from the provider. Revocation depends on the room generation being retired and deleted. [Pinned LiveKit token verifier](https://github.com/livekit/protocol/blob/46332a036e25/auth/verifier.go)

### Revocation

Session and device revocation, membership removal, an affected block, group deletion, and a role downgrade that invalidates a screen-sharing grant retire the affected room. The database records retirement alongside the permission change. New Chatapp grants are denied immediately after commit. If a provider delete fails, it is retried. An existing media connection can remain live until LiveKit receives the deletion or the provider goes down. With `room.auto_create: false`, previously issued and provider-refreshed grants cannot recreate a deleted room. Remaining members can start a new room with a new identity. [LiveKit token lifecycle](https://docs.livekit.io/frontends/reference/tokens-grants/) · [Pinned LiveKit configuration](https://github.com/livekit/livekit/blob/v1.13.11/config-sample.yaml)

The private webhook rejects invalid signatures and uses the exact application body for verification. A bounded inbox deduplicates delivered event IDs for a day. Events schedule a provider snapshot instead of directly changing admission, terminal state or connected status. Delayed events can trigger an extra snapshot. The API reconciles on a timer if a webhook is missed. During provider unavailability, new room creation can return a retryable `503`, and an issued grant can fail to connect. Clients should recheck the call before retrying. [LiveKit webhook reference](https://docs.livekit.io/home/server/webhooks/)

## What a native client should do

1. Use the existing native bearer session and installation ID. Call `GET /v1/group-calls/capabilities` before showing group calling. Handle `503 group_calls_disabled` if availability changes. Connect the authenticated Socket.IO client using the existing session contract.
2. A caller sends `POST /v1/group-calls` with `{callId, conversationId, kind}`. Persist the chosen UUID across retries of the same action. Use a new UUID only for a new call. The caller also needs to post `join` to obtain media access.
3. For a recipient, treat a Socket.IO hint or data-only `{type: "group_call_incoming", callId}` as a reason to fetch `GET /v1/group-calls/{callId}/invitation`. Deduplicate by call ID. Subscribe using Socket.IO `conversation:join` for the indicated conversation and recheck the invite before ringing. Ring only while the invite is pending, its expiry is in the future and the call is active. Recheck while presenting the alert and clear it when accepted elsewhere, declined, canceled or expired. On reconnect and app launch, fetch `/v1/group-calls/invitations` to restore pending state. Mute and notification preferences control offline pushes. Foreground clients should honor their local mute and alert settings.
4. After the user accepts, use `POST .../accept` for a pending invitation or `POST .../join` for an eligible ongoing call. Request OS microphone, camera or screen-capture permissions when needed. The result contains `url`, `accessToken`, `expiresAt` and `call`. Pass the credentials directly to the LiveKit SDK and keep them out of logs, analytics, notification payloads and persistent storage. Handle `401` by refreshing the Chatapp session when permitted. Treat `404` as unavailable to the user. Respect `409` outcomes such as an existing selected device, a full room or a terminal call, and back off on `429` or retryable `503`.
5. Use the SDK's participant, track, speaker and reconnect callbacks for local presentation. Match a LiveKit participant identity to `mediaIdentity` in the authorized REST participant list to retrieve its Chatapp user ID. Invitations target eligible users. `group_call:updated` and `group_call:participants` target authorized sockets subscribed to the conversation room. Treat each hint as a reason to fetch current REST state. Disconnect on terminal state and stop capture when leaving.

The existing native session, direct-call signaling and messaging sync contracts remain available. Generated REST definitions are in [OpenAPI 3.1](../server/contracts/openapi.json), and realtime event shapes are in the [Socket.IO contract](../server/contracts/socketio.json).

## Application limits

| Setting | Default |
| --- | --- |
| `GROUP_CALLS_ENABLED` | `false` |
| `GROUP_CALL_MAX_ACTIVE` | 1, including rooms pending provider deletion |
| `GROUP_CALL_MAX_PARTICIPANTS` | 6 distinct accounts per room |
| `GROUP_CALL_LIFETIME_SECONDS` | 3600 |
| `GROUP_CALL_IDLE_SECONDS` | 60 |
| `GROUP_CALL_RECONNECT_SECONDS` | 25 |
| `GROUP_CALL_JOIN_TOKEN_SECONDS` | 45, capped by the access-session and room deadlines |
| `GROUP_CALL_STARTS_PER_MINUTE` | 2 per account |
| `GROUP_CALL_TOKEN_INTERVAL_SECONDS` | 2 between grants for the same room slot |

The webhook has a separate request budget and body size limit. The SFU has its own CPU, memory, media and transport limits in the [operations runbook](group-call-operations.md). The [release verification report](phase-5-verification.md) lists the measured capacity and pending release gates.
