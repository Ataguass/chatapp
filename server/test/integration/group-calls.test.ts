import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { PrismaClient } from "@prisma/client";
import { readConnection } from "../../src/config/settings.ts";
import { createAuthService, HttpError } from "../../src/modules/auth/service.ts";
import { createConversationService } from "../../src/modules/conversations/service.ts";
import { createDeviceService } from "../../src/modules/users/devices.ts";
import { createGroupCallService } from "../../src/modules/group-calls/service.ts";
import { groupCallDefaults } from "../../src/modules/group-calls/settings.ts";
import { createGroupCallPushWorker, enqueueGroupCallPush } from "../../src/modules/group-calls/push.ts";
import type { GroupCallProvider, ProviderParticipant } from "../../src/modules/group-calls/provider.ts";
import { createNotificationService } from "../../src/modules/notifications/service.ts";
import { createMessageService } from "../../src/modules/messages/service.ts";
import { createUserService } from "../../src/modules/users/service.ts";

async function fixture(t: TestContext) {
  const db = new PrismaClient({ datasourceUrl: readConnection(process.env, "DATABASE_URL") });
  const auth = createAuthService(db), conversations = createConversationService(db);
  const users: string[] = [], groups: string[] = [], calls: string[] = [];
  t.after(async () => {
    await db.groupCall.deleteMany({ where: { id: { in: calls } } });
    await db.message.deleteMany({ where: { conversationId: { in: groups } } });
    await db.conversation.deleteMany({ where: { id: { in: groups } } });
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.groupCallWebhook.deleteMany({ where: { id: { startsWith: `fixture_${calls[0]}` } } });
    await db.$disconnect();
  });
  async function account() {
    const info = { username: "gc_" + randomUUID().replaceAll("-", "").slice(0, 16), password: "group call synthetic password",
      installationId: randomUUID(), platform: "android" as const, deviceName: "Test device" };
    const session = await auth.register({ ...info, displayName: "Test account" });
    const context = await auth.authenticate(session.accessToken);
    users.push(context.user.id);
    return { info, session, context };
  }
  const rooms = new Map<string, ProviderParticipant[]>();
  const deleted: string[] = [], hints: string[] = [];
  const fail = { create: false, remove: false, snapshot: false };
  let creations = 0;
  const unavailable = () => new HttpError(503, "group_call_provider_unavailable");
  const provider: GroupCallProvider = {
    async createRoom(name) { creations++; if (fail.create) throw unavailable(); rooms.set(name, []); },
    async deleteRoom(name) { if (fail.remove) throw unavailable(); rooms.delete(name); deleted.push(name); },
    async removeParticipant(name, identity) { rooms.set(name, rooms.get(name)?.filter(peer => peer.identity !== identity) ?? []); },
    async participants(name) { if (fail.snapshot) throw unavailable(); return rooms.get(name) ?? null; },
    async token(room, identity) { return `${room}:${identity}`; },
    async webhook(raw, signature) {
      if (signature !== "synthetic") throw new HttpError(401, "invalid_livekit_webhook");
      return JSON.parse(raw);
    },
  };
  const service = createGroupCallService(db, provider, { ...groupCallDefaults, participants: 2 }, "wss://media.example.test",
    event => hints.push(event.kind), () => {}, enqueueGroupCallPush);
  async function group(owner: string, members: string[]) {
    const value = await conversations.createGroup(owner, "Group call fixture", members);
    groups.push(value.id);
    return value.id;
  }
  function callId() { const id = randomUUID(); calls.push(id); return id; }
  return { db, auth, account, group, callId, conversations, rooms, deleted, hints, fail, service, provider, creations: () => creations };
}

test("group call creation and admission are atomic and private, including one device per account", async t => {
  const f = await fixture(t);
  const owner = await f.account(), one = await f.account(), two = await f.account(), outsider = await f.account();
  const conversationId = await f.group(owner.context.user.id, [one.context.user.id, two.context.user.id]);
  const callId = f.callId();
  const results = await Promise.all([0, 1].map(() => f.service.start(owner.context, { callId, conversationId, kind: "video" })));
  assert.deepEqual(results.map(result => result.created).sort(), [false, true]);
  assert.equal(f.creations(), 1);
  assert.deepEqual(f.hints, ["invitation"]);
  await assert.rejects(f.service.get(outsider.context, callId), { status: 404 });
  assert.equal((await f.service.incoming(one.context))[0].state, "pending");
  assert.equal((await f.service.decline(two.context, callId)).state, "declined");
  await assert.rejects(f.service.accept(two.context, callId), { code: "group_call_invitation_unavailable" });
  const extra = await f.auth.login({ ...one.info, installationId: randomUUID() });
  const extraContext = await f.auth.authenticate(extra.accessToken);
  const acceptance = await Promise.allSettled([f.service.accept(one.context, callId), f.service.accept(extraContext, callId)]);
  assert.equal(acceptance.filter(result => result.status === "fulfilled").length, 1);
  assert.equal((await f.service.invitation(one.context, callId)).state, "accepted");
  await f.service.join(owner.context, callId);
  await assert.rejects(f.service.join(two.context, callId), { code: "group_call_full" });
  await assert.rejects(f.service.end(one.context, callId, false), { code: "group_call_role_denied" });
  assert.equal((await f.service.history(owner.context, conversationId, undefined)).calls.length, 1);
  assert.equal((await f.service.end(owner.context, callId, false)).endReason, "ended");
  assert.equal((await f.service.end(owner.context, callId, false)).endReason, "ended");
  await f.service.cleanupNow();
  assert.equal(f.rooms.size, 0);
});

test("session and membership revocation retire an entire provider room with durable cleanup retry", async t => {
  const f = await fixture(t);
  const owner = await f.account(), one = await f.account(), two = await f.account();
  const conversationId = await f.group(owner.context.user.id, [one.context.user.id, two.context.user.id]);
  const callId = f.callId();
  await f.service.start(owner.context, { callId, conversationId, kind: "voice" });
  const first = await f.service.join(one.context, callId);
  const [room, identity] = first.accessToken.split(":");
  f.rooms.set(room, [{ identity, microphone: true, camera: false, screenShare: false }]);
  const webhook = JSON.stringify({ id: `fixture_${callId}`, kind: "track_published", room });
  await assert.rejects(f.service.webhook(webhook, "invalid"), { status: 401 });
  await f.service.webhook(webhook, "synthetic");
  await f.service.webhook(webhook, "synthetic");
  assert.equal(await f.db.groupCallWebhook.count({ where: { id: `fixture_${callId}` } }), 1);
  await f.service.sweep();
  const connected = (await f.service.participants(two.context, callId))[0];
  assert.equal(connected.microphone, true);
  assert.equal(connected.mediaIdentity, identity);
  assert.equal(connected.userId, one.context.user.id);
  f.rooms.set(room, []);
  const wake = (eventId: string) => f.service.webhook(JSON.stringify({ id: `fixture_${callId}_${eventId}`, kind: "participant_joined", room }), "synthetic");
  await wake("disconnect");
  await f.service.sweep();
  assert.equal((await f.service.participants(two.context, callId))[0].connection, "disconnected");
  await f.db.groupCallParticipant.update({ where: { id: identity }, data: { reconnectUntil: new Date(0), lastTokenAt: new Date(0) } });
  assert.equal((await f.service.join(one.context, callId)).accessToken, first.accessToken);
  assert.equal((await f.service.participants(two.context, callId))[0].connection, "reserved");
  f.rooms.set(room, [{ identity, microphone: true, camera: false, screenShare: false }]);
  await wake("rejoin");
  await f.service.sweep();
  assert.equal((await f.service.participants(two.context, callId))[0].connection, "connected");
  f.fail.remove = true;
  await f.conversations.removeMember(conversationId, owner.context.user.id, one.context.user.id, owner.context);
  await assert.rejects(f.service.join(one.context, callId), { status: 404 });
  await f.service.cleanupNow();
  assert.equal((await f.service.get(two.context, callId)).endReason, "revoked");
  assert.equal((await f.db.groupCall.findUniqueOrThrow({ where: { id: callId } })).providerDeletedAt, null);
  f.fail.remove = false;
  await f.service.sweep();
  assert.deepEqual(f.deleted, [room]);
  assert.ok(!f.rooms.has(room));
  // Out-of-order webhook events cannot recreate a deleted provider room.
  await f.service.webhook(JSON.stringify({ id: `fixture_${callId}_late`, kind: "room_started", room }), "synthetic");
  await f.service.sweep();
  assert.deepEqual(f.deleted, [room]);
  const next = f.callId();
  await f.service.start(owner.context, { callId: next, conversationId, kind: "voice" });
  const second = await f.service.join(two.context, next);
  assert.notEqual(second.accessToken.split(":")[0], room);
  await createDeviceService(f.db).revoke(two.context, two.context.deviceId);
  await f.service.cleanupNow();
  assert.equal(f.rooms.size, 0);
  assert.equal((await f.service.get(owner.context, next)).endReason, "revoked");
});

test("group call dispatch honors mute, acceptance and expiry, and a failed SFU leaves messaging available", async t => {
  const f = await fixture(t);
  const owner = await f.account(), one = await f.account(), two = await f.account();
  const conversationId = await f.group(owner.context.user.id, [one.context.user.id, two.context.user.id]);
  const notification = createNotificationService(f.db, {}, () => {});
  const recipientToken = randomUUID();
  await notification.register(one.context, recipientToken);
  await notification.register(two.context, randomUUID());
  await f.db.conversationMember.update({ where: { conversationId_userId: { conversationId, userId: two.context.user.id } }, data: { pushMuted: true } });
  const callId = f.callId();
  await f.service.start(owner.context, { callId, conversationId, kind: "voice" });
  const sent: unknown[] = [];
  const worker = createGroupCallPushWorker(f.db, async (token, data) => { sent.push({ token, data }); return { status: "sent" }; }, () => false, () => {});
  t.after(worker.close);
  await worker.sweep();
  await worker.sweep();
  assert.deepEqual(sent, [{ token: recipientToken, data: { type: "group_call_incoming", callId } }]);
  await f.service.end(owner.context, callId, true);
  await f.service.cleanupNow();
  assert.equal((await f.service.invitation(one.context, callId)).state, "canceled");
  const failed = f.callId();
  f.fail.create = true;
  await assert.rejects(f.service.start(owner.context, { callId: failed, conversationId, kind: "voice" }), { status: 503 });
  const messages = createMessageService(f.db);
  assert.equal((await messages.send(conversationId, owner.context.user.id, { content: "Still works", clientMessageId: randomUUID() },
    undefined, owner.context)).message.content, "Still works");
  await f.service.cleanupNow();
  assert.equal((await f.service.get(owner.context, failed)).endReason, "provisioning_failed");
});

test("blocking and conversation deletion retire provider state without exposing historical calls", async t => {
  const f = await fixture(t);
  const owner = await f.account(), one = await f.account(), two = await f.account();
  const conversationId = await f.group(owner.context.user.id, [one.context.user.id, two.context.user.id]);
  const callId = f.callId();
  await f.service.start(owner.context, { callId, conversationId, kind: "voice" });
  await f.service.join(one.context, callId);
  await createUserService(f.db).block(one.context.user.id, owner.context.user.id, one.context);
  await f.service.cleanupNow();
  assert.equal((await f.service.get(two.context, callId)).endReason, "revoked");
  assert.equal((await f.service.history(one.context, conversationId, undefined)).calls.length, 0);
  const second = f.callId();
  await f.service.start(owner.context, { callId: second, conversationId, kind: "voice" });
  await assert.rejects(f.service.join(one.context, second), { status: 404 });
  await f.db.conversation.delete({ where: { id: conversationId } });
  await f.service.cleanupNow();
  assert.equal(f.rooms.size, 0);
  assert.equal((await f.db.groupCall.findUniqueOrThrow({ where: { id: second } })).endReason, "conversation_deleted");
  await assert.rejects(f.service.get(two.context, second), { status: 404 });
});
