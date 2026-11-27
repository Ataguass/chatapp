import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { AccessToken, TokenVerifier } from "livekit-server-sdk";
import { createLiveKitProvider } from "../../src/modules/group-calls/provider.ts";

const apiKey = "fixture-group-call-key";
const apiSecret = "fixture-secret-that-is-never-returned-by-the-adapter";
const room = "gc_fixture-room";
const identity = "fixture-participant";
const unavailable = { status: 503, code: "group_call_provider_unavailable", message: "group_call_provider_unavailable" };
const invalidWebhook = { status: 401, code: "invalid_livekit_webhook", message: "invalid_livekit_webhook" };

test("LiveKit tokens bind the participant and room without management or data permissions", async () => {
  const provider = createLiveKitProvider({ internalUrl: "http://127.0.0.1:1", apiKey, apiSecret });
  const verifier = new TokenVerifier(apiKey, apiSecret);

  for (const [kind, screenShare, expectedSources] of [
    ["voice", false, ["microphone"]],
    ["voice", true, ["microphone"]],
    ["video", false, ["microphone", "camera"]],
    ["video", true, ["microphone", "camera", "screen_share", "screen_share_audio"]],
  ] as const) {
    const before = Math.floor(Date.now() / 1_000);
    const jwt = await provider.token(room, identity, kind, screenShare, 30);
    const claims = await verifier.verify(jwt, 0);
    const after = Math.floor(Date.now() / 1_000);
    assert.equal(claims.sub, identity);
    assert.equal(claims.iss, apiKey);
    assert.ok(Number(claims.exp) >= before + 30 && Number(claims.exp) <= after + 30);
    assert.deepEqual(claims.video, {
      room, roomJoin: true, canSubscribe: true, canPublish: true,
      canPublishData: false, canUpdateOwnMetadata: false, canPublishSources: expectedSources,
    });
    assert.equal(claims.roomConfig, undefined);
  }

  await assert.rejects(provider.token(room, identity, "voice", false, 0), unavailable);
  await assert.rejects(provider.token(room, identity, "video", true, 3_600), unavailable);
});

test("LiveKit signed webhooks verify the exact request body and reject invalid tokens", async () => {
  const provider = createLiveKitProvider({ internalUrl: "http://127.0.0.1:1", apiKey, apiSecret });
  const raw = `\n{ "event": "participant_joined", "room": { "name": "${room}" }, "id": "EV_fixture" }\n`;
  const signer = new AccessToken(apiKey, apiSecret, { ttl: 30 });
  signer.sha256 = createHash("sha256").update(raw).digest("base64");
  const signature = await signer.toJwt();
  const event = { id: "EV_fixture", room, kind: "participant_joined" };

  assert.deepEqual(await provider.webhook(raw, signature), event);
  assert.deepEqual(await provider.webhook(raw, `Bearer ${signature}`), event);
  await assert.rejects(provider.webhook(raw.trim(), signature), invalidWebhook);
  await assert.rejects(provider.webhook(raw, ""), invalidWebhook);
  await assert.rejects(provider.webhook(raw, `${signature}x`), invalidWebhook);

  const expired = new AccessToken(apiKey, apiSecret, { ttl: -60 });
  expired.sha256 = signer.sha256;
  await assert.rejects(provider.webhook(raw, await expired.toJwt()), invalidWebhook);
});

type TwirpRequest = { method: string; body: Record<string, unknown>; authorization?: string };

async function withRoomService(t: TestContext, respond: (request: TwirpRequest, response: ServerResponse) => void) {
  const requests: TwirpRequest[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const parsed = {
      method: request.url?.split("/").at(-1) ?? "",
      body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      authorization: request.headers.authorization,
    };
    requests.push(parsed);
    respond(parsed, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  const internalUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { provider: createLiveKitProvider({ internalUrl, apiKey, apiSecret }), requests };
}

function reply(response: ServerResponse, status: number, body: object) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

test("LiveKit room API applies participant and timeout limits and derives unmuted media presence", async t => {
  const { provider, requests } = await withRoomService(t, (request, response) => {
    if (request.method === "ListParticipants") {
      reply(response, 200, { participants: [
        { identity, state: "ACTIVE", tracks: [
          { source: "MICROPHONE", muted: false },
          { source: "CAMERA", muted: true },
          { source: "SCREEN_SHARE", muted: false },
        ] },
        { identity: "screen-audio-only", state: "ACTIVE", tracks: [{ source: "SCREEN_SHARE_AUDIO" }] },
        { identity: "disconnected", state: "DISCONNECTED", tracks: [{ source: "CAMERA" }] },
      ] });
    } else {
      reply(response, 200, {});
    }
  });

  await provider.createRoom(room, 6, 25, 15);
  assert.deepEqual(await provider.participants(room), [
    { identity, microphone: true, camera: false, screenShare: true },
    { identity: "screen-audio-only", microphone: false, camera: false, screenShare: false },
  ]);
  await provider.removeParticipant(room, identity);
  await provider.deleteRoom(room);
  assert.deepEqual(requests.map(({ method, body }) => [method, body]), [
    ["CreateRoom", { name: room, emptyTimeout: 25, departureTimeout: 15, maxParticipants: 6 }],
    ["ListParticipants", { room }],
    ["RemoveParticipant", { room, identity }],
    ["DeleteRoom", { room }],
  ]);
  const verifier = new TokenVerifier(apiKey, apiSecret);
  const roomAdmin = await verifier.verify(requests[1].authorization?.replace(/^Bearer /i, "") ?? "", 0);
  assert.deepEqual(roomAdmin.video, { roomAdmin: true, room });
});

test("LiveKit distinguishes an empty room, missing state and provider failure", async t => {
  let existing = true;
  let unavailableResponse = false;
  const { provider } = await withRoomService(t, (request, response) => {
    if (unavailableResponse) {
      reply(response, 404, { code: "bad_route", msg: apiSecret });
    } else if (request.method === "ListParticipants") {
      reply(response, 200, {});
    } else if (request.method === "ListRooms") {
      reply(response, 200, { rooms: existing ? [{ name: room }] : [] });
    } else {
      reply(response, 404, { code: "not_found", msg: "fixture LiveKit state already absent" });
    }
  });
  assert.deepEqual(await provider.participants(room), []);
  existing = false;
  assert.equal(await provider.participants(room), null);
  await provider.removeParticipant(room, identity);
  await provider.deleteRoom(room);
  unavailableResponse = true;
  await assert.rejects(provider.participants(room), unavailable);
  await assert.rejects(provider.deleteRoom(room), unavailable);
});

test("LiveKit room API bounds stalled requests", { timeout: 6_000 }, async t => {
  const { provider, requests } = await withRoomService(t, () => {});
  await assert.rejects(provider.deleteRoom(room), unavailable);
  assert.equal(requests.length, 1);
});
