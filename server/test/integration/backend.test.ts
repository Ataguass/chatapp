import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { Prisma, PrismaClient } from "@prisma/client";
import { createApp } from "../../src/app.ts";
import { settings } from "../../src/config/settings.ts";
import { createMediaCleanup } from "../../src/infrastructure/media-cleanup.ts";
import { createPrivateMedia } from "../../src/infrastructure/private-upload.ts";
import { createAdminService } from "../../src/modules/admin/service.ts";
import { createAccountLifecycle } from "../../src/modules/auth/account-lifecycle.ts";
import { createAuthService } from "../../src/modules/auth/service.ts";
import { createCallHistory } from "../../src/modules/calls/history.ts";
import { createCallLifecycle } from "../../src/modules/calls/lifecycle.ts";
import { createCallPushWorker, enqueueCallPush } from "../../src/modules/calls/push.ts";
import { createConversationService } from "../../src/modules/conversations/service.ts";
import { createAttachmentService } from "../../src/modules/messages/attachments.ts";
import { createMessageService } from "../../src/modules/messages/service.ts";
import { createNotificationService } from "../../src/modules/notifications/service.ts";
import { createPushWorker, enqueueMessagePush } from "../../src/modules/notifications/worker.ts";
import { createStoryService } from "../../src/modules/stories/service.ts";
import { createDeviceService } from "../../src/modules/users/devices.ts";
import { createPresenceService } from "../../src/modules/users/presence.ts";
import { createUserService } from "../../src/modules/users/service.ts";
import { createRealtimeGateway } from "../../src/realtime/gateway.ts";

const config = settings(process.env);
const db = new PrismaClient({ datasourceUrl: config.databaseUrl });
const storage = await mkdtemp(join(tmpdir(), "chatapp-backend-"));
const limits = { image: 1024, video: 1024, audio: 1024, document: 1024 };
const media = createPrivateMedia(storage, limits, () => db.mediaPolicy.findMany());
const auth = createAuthService(db);
const messages = createMessageService(db, enqueueMessagePush);
const conversations = createConversationService(db);
const callHistory = createCallHistory(db);
const callLifecycle = createCallLifecycle(db, messages, (call, previous) => realtime.publishCall(call, previous), enqueueCallPush, callHistory.recover);
const iceSecret = "a-disposable-test-turn-credential-secret";
const presence = createPresenceService(db, userId => realtime.sockets.adapter.rooms.has(`user:${userId}`));
const adminIds = new Set<string>();
const app = createApp(async () => true, () => {}, {
  auth, conversations, messages, media, attachments: createAttachmentService(db, messages, media),
  users: createUserService(db), devices: createDeviceService(db), stories: createStoryService(db, media),
  notifications: createNotificationService(db, {}, () => {}),
  calls: { history: callHistory, lifecycle: callLifecycle,
    ice: { stunUrls: ["stun:example.test"], turnUrls: ["turn:example.test"], secret: iceSecret } },
  admin: { ids: adminIds, service: createAdminService(db, messages, limits) },
  authControls: {
    account: createAccountLifecycle(db), throttle: async () => 0,
    revokeUserSessions: userId => { realtime.in(`user:${userId}`).disconnectSockets(true); },
    revokeSession: sessionId => { realtime.in(`session:${sessionId}`).disconnectSockets(true); }, accountRemoved: () => {},
  },
  presence,
  publishMessageCreated: (id, message) => realtime.publishConversation(id, "message:new", message),
  publishBlock: (one, two, conversationId) => {
    realtime.endCallsBetween(one, two);
    realtime.evictConversation(conversationId);
  },
  publishGroupMemberRemoved: event => {
    realtime.evictConversation(event.conversationId, event.userId);
    realtime.emitUsers([event.userId], "group:member_removed", event);
  },
});
const server = createServer(app);
const realtime = createRealtimeGateway(server, { auth, messages, callLifecycle, presence }, [], () => {});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address !== "string");
const http = `http://127.0.0.1:${address.port}/v1`;
const actors: string[] = [];
const password = "unique integration passphrase";

after(async () => {
  await new Promise<void>(resolve => { void realtime.close(() => resolve()); });
  const chats = await db.conversation.findMany({ where: { members: { some: { userId: { in: actors } } } }, select: { id: true } });
  const ids = chats.map(chat => chat.id);
  await db.message.deleteMany({ where: { conversationId: { in: ids } } });
  await db.conversation.deleteMany({ where: { id: { in: ids } } });
  await db.user.deleteMany({ where: { id: { in: actors } } });
  await db.$disconnect();
  await rm(storage, { recursive: true, force: true });
});

async function actor() {
  const username = "it_" + randomUUID().replaceAll("-", "").slice(0, 20);
  const session = await auth.register({ username, password, displayName: username, platform: "web", deviceName: "Integration" });
  actors.push(session.user.id);
  return { id: session.user.id, username, token: session.accessToken, refreshToken: session.refreshToken };
}

function request(path: string, token: string, init: RequestInit = {}) {
  return fetch(http + path, { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } });
}

function json(method: string, value: unknown): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) };
}

async function payload(response: Response, status: number) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

test("device revocation invalidates the target session, refresh token and push registration", async () => {
  const owner = await actor();
  const outsider = await actor();
  const other = await auth.login({ username: owner.username, password, deviceName: "Other phone", platform: "android" });
  const rotated = await auth.refresh(other.refreshToken);
  const device = await auth.authenticate(rotated.accessToken);
  const devices = await payload(await request("/users/me/devices", owner.token), 200);
  assert.equal(devices.length, 2);
  assert.ok(devices.some((entry: { id: string; current: boolean }) => entry.id === device.deviceId && !entry.current));
  assert.equal((await request("/push/tokens/current", rotated.accessToken, json("PUT", { token: randomUUID() }))).status, 204);
  assert.equal((await request(`/users/me/devices/${device.deviceId}`, outsider.token, { method: "DELETE" })).status, 204);
  assert.equal((await request("/auth/me", rotated.accessToken)).status, 200);
  assert.equal((await request(`/users/me/devices/${device.deviceId}`, owner.token, { method: "DELETE" })).status, 204);
  assert.equal((await request("/auth/me", rotated.accessToken)).status, 401);
  await assert.rejects(auth.refresh(rotated.refreshToken), { code: "invalid_refresh_token" });
  assert.equal(await db.pushToken.count({ where: { deviceId: device.deviceId } }), 0);
  assert.equal((await payload(await request("/users/me/devices", owner.token), 200)).length, 1);
});

test("password change requires current credentials and revokes prior sessions and recovery codes", async () => {
  const account = await actor();
  const another = await auth.login({ username: account.username, deviceName: "Another device", platform: "web", password });
  const nextPassword = "another unique integration passphrase";
  const change = (currentPassword: string) => request("/auth/password", account.token,
    json("POST", { currentPassword, newPassword: nextPassword }));
  const recover = await payload(await request("/auth/recovery-codes", account.token, json("POST", { password })), 200);
  assert.ok(recover.codes.length);
  assert.equal((await change("incorrect integration password")).status, 401);
  assert.equal((await change(password)).status, 204);
  assert.equal((await request("/auth/me", account.token)).status, 401);
  await assert.rejects(auth.refresh(another.refreshToken), { code: "invalid_refresh_token" });
  assert.equal(await db.accountRecoveryCode.count({ where: { userId: account.id } }), 0);
  const login = { username: account.username, platform: "web" as const, deviceName: "New sign in" };
  await assert.rejects(auth.login({ ...login, password }), { code: "invalid_credentials" });
  const fresh = await auth.login({ ...login, password: nextPassword });
  assert.equal((await request("/auth/me", fresh.accessToken)).status, 200);
});

test("sync paginates committed messages and returns later edits, reactions and hard deletion tombstones", async () => {
  const owner = await actor(), member = await actor(), outsider = await actor();
  const { id } = await conversations.createGroup(owner.id, "Sync fixture", [member.id]);
  await conversations.openDirect(owner.id, { userId: outsider.id });
  const firstPage = await payload(await request("/conversations/page?limit=1", owner.token), 200);
  const secondPage = await payload(await request(`/conversations/page?limit=1&cursor=${firstPage.nextCursor}`, owner.token), 200);
  assert.equal(new Set([...firstPage.conversations, ...secondPage.conversations].map(item => item.id)).size, 2);
  const path = `/conversations/${id}`;
  const start = await payload(await request(`${path}/sync`, member.token), 200);
  const first = (await messages.send(id, owner.id, { content: "First", clientMessageId: randomUUID() })).message;
  const last = (await messages.send(id, owner.id, { content: "Second", clientMessageId: randomUUID() })).message;
  const one = await payload(await request(`${path}/sync?after=${start.cursor}&limit=1`, member.token), 200);
  assert.deepEqual(one.messages.map(item => item.id), [first.id]);
  assert.equal(one.hasMore, true);
  const two = await payload(await request(`${path}/sync?after=${one.cursor}&limit=1`, member.token), 200);
  assert.deepEqual(two.messages.map(item => item.id), [last.id]);
  assert.equal(two.hasMore, false);
  await messages.edit(id, owner.id, first.id, "Edited while offline");
  await messages.setReaction(id, member.id, first.id, "👍", true);
  await db.message.delete({ where: { id: last.id } });
  const changes = await payload(await request(`${path}/sync?after=${two.cursor}`, member.token), 200);
  assert.equal(changes.messages[0].content, "Edited while offline");
  assert.deepEqual(changes.messages[0].reactions, [{ emoji: "👍", count: 1, reactedByMe: true }]);
  assert.deepEqual(changes.removedMessageIds, [last.id]);
  assert.equal((await request(`${path}/sync?after=0`, outsider.token)).status, 403);
  await conversations.removeMember(id, owner.id, member.id);
  assert.equal((await request(`${path}/sync?after=0`, member.token)).status, 403);
});

test("private invite preview and redemption enforce use limits, roles and membership revocation", async () => {
  const owner = await actor(), member = await actor(), invited = await actor(), outsider = await actor();
  const { id } = await conversations.createGroup(owner.id, "Private group", [member.id]);
  const path = `/conversations/${id}`;
  assert.equal((await request(`${path}/invites`, member.token, json("POST", { maxUses: 1 }))).status, 403);
  const invite = await payload(await request(`${path}/invites`, owner.token, json("POST", { maxUses: 1 })), 201);
  const body = json("POST", { token: invite.token });
  const preview = await payload(await request("/conversations/invites/preview", invited.token, body), 200);
  assert.equal(preview.title, "Private group");
  assert.equal(preview.canJoin, true);
  assert.equal((await payload(await request("/conversations/invites/redeem", invited.token, body), 200)).joined, true);
  assert.equal((await payload(await request("/conversations/invites/redeem", invited.token, body), 200)).joined, false);
  assert.equal((await request("/conversations/invites/redeem", outsider.token, body)).status, 410);
  assert.equal((await request(`${path}/messages`, invited.token)).status, 200);
  assert.equal((await payload(await request(`${path}/members/${invited.id}`, owner.token, { method: "DELETE" }), 200)).removed, true);
  assert.equal((await request(`${path}/messages`, invited.token)).status, 403);
});

test("delivery and read positions stay monotonic across devices", async () => {
  const alice = await actor(), bob = await actor();
  const { conversation: { id } } = await conversations.openDirect(alice.id, { userId: bob.id });
  const older = (await messages.send(id, alice.id, { content: "One", clientMessageId: randomUUID() })).message;
  const newest = (await messages.send(id, alice.id, { content: "Two", clientMessageId: randomUUID() })).message;
  const mark = (messageId: string) => request(`/conversations/${id}/delivered`, bob.token, json("POST", { messageId }));
  assert.equal((await payload(await mark(newest.id), 200)).advanced, true);
  const late = await payload(await mark(older.id), 200);
  assert.equal(late.advanced, false);
  assert.equal(late.lastDeliveredMessageId, newest.id);
  const newer = (await messages.send(id, alice.id, { content: "Three", clientMessageId: randomUUID() })).message;
  await messages.markRead(id, bob.id, newer.id);
  assert.equal((await messages.deliveryCursors(id, alice.id)).find(row => row.userId === bob.id)?.lastDeliveredMessageId, newer.id);
});

test("personal deletion syncs across devices and keeps the other member's history", async () => {
  const first = await actor(), second = await actor();
  const { conversation: { id } } = await conversations.openDirect(first.id, { userId: second.id });
  const base = `/conversations/${id}`;
  const original = (await messages.send(id, first.id, { content: "Original", clientMessageId: randomUUID() })).message;
  const reply = (await messages.send(id, second.id, {
    content: "Reply", clientMessageId: randomUUID(), replyToMessageId: original.id,
  })).message;
  const start = await payload(await request(`${base}/sync`, second.token), 200);
  const hide = json("POST", { messageIds: [original.id, original.id] });
  assert.deepEqual((await payload(await request(`${base}/messages/hide`, second.token, hide), 200)).messageIds, [original.id]);
  await payload(await request(`${base}/messages/hide`, second.token, hide), 200);
  const page = await payload(await request(`${base}/messages`, second.token), 200);
  assert.deepEqual(page.messages.map(item => item.id), [reply.id]);
  assert.equal(page.messages[0].replyTo, null);
  assert.equal((await payload(await request(`${base}/messages`, first.token), 200)).messages.length, 2);
  assert.deepEqual((await payload(await request(`${base}/sync?after=${start.cursor}`, second.token), 200)).removedMessageIds, [original.id]);
  assert.deepEqual((await payload(await request(`${base}/sync?after=${start.cursor}`, first.token), 200)).removedMessageIds, []);
});

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=", "base64");
function upload(id: string, bytes = png): RequestInit {
  return { method: "POST", headers: { "Content-Type": "image/png", "X-File-Name": "caf%C3%A9.png",
    "X-Client-Message-Id": id }, body: new Uint8Array(bytes) };
}

test("private media enforces membership, signatures, ranges, and cleans up after forwarding or redaction", async () => {
  const alice = await actor(), bob = await actor(), third = await actor();
  const source = (await conversations.openDirect(alice.id, { userId: bob.id })).conversation.id;
  const destination = (await conversations.openDirect(bob.id, { userId: third.id })).conversation.id;
  const uploadPath = `/conversations/${source}/attachments`;
  assert.equal((await request(uploadPath, alice.token, upload(randomUUID(), Buffer.alloc(1500)))).status, 413);
  assert.equal((await request(uploadPath, alice.token, upload(randomUUID(), Buffer.from("broken")))).status, 415);
  const idempotency = randomUUID();
  const original = await payload(await request(uploadPath, alice.token, upload(idempotency)), 201);
  assert.equal((await payload(await request(uploadPath, alice.token, upload(idempotency)), 200)).id, original.id);
  const privatePath = original.attachment.downloadPath.slice(3);
  assert.equal((await request(privatePath, third.token)).status, 403);
  const part = await request(privatePath, bob.token, { headers: { Range: "bytes=1-8" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), `bytes 1-8/${png.length}`);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), png.subarray(1, 9));
  assert.equal((await request(privatePath, bob.token, { headers: { Range: "bytes=9999-" } })).status, 416);
  const forwardPath = `/conversations/${source}/messages/${original.id}/forward`;
  const forwardBody = json("POST", { conversationId: destination, clientMessageId: randomUUID() });
  assert.equal((await request(forwardPath, third.token, forwardBody)).status, 403);
  const copy = await payload(await request(forwardPath, bob.token, forwardBody), 201);
  assert.equal(copy.forwarded, true);
  assert.notEqual(copy.attachment.id, original.attachment.id);
  assert.equal((await payload(await request(forwardPath, bob.token, forwardBody), 200)).id, copy.id);
  await messages.remove(source, alice.id, original.id);
  assert.equal((await request(privatePath, bob.token)).status, 404);
  const response = await request(copy.attachment.downloadPath.slice(3), third.token);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  const cleanup = createMediaCleanup(db, storage, () => {});
  try { await cleanup.sweep(); }
  finally { await cleanup.close(); }
  assert.equal((await readdir(storage)).length, 1);
});

test("story audience changes, blocks and server-side expiry also govern downloads and views", async () => {
  const author = await actor(), viewer = await actor(), outsider = await actor();
  const inviteOnly = await payload(await request("/stories/media", author.token, upload(randomUUID())), 201);
  assert.equal((await request(`/stories/${inviteOnly.id}`, viewer.token)).status, 404);
  const direct = (await conversations.openDirect(author.id, { userId: viewer.id })).conversation;
  await messages.send(direct.id, author.id, { content: "Hello", clientMessageId: randomUUID() });
  assert.equal((await request(`/stories/${inviteOnly.id}`, viewer.token)).status, 404);
  await messages.send(direct.id, viewer.id, { content: "Hello back", clientMessageId: randomUUID() });
  assert.equal((await request(`/stories/${inviteOnly.id}`, viewer.token)).status, 200);
  await payload(await request("/stories/privacy", author.token, json("PATCH", { visibility: "selected", userIds: [outsider.id] })), 200);
  const download = inviteOnly.media.downloadPath.slice(3);
  assert.equal((await request(download, viewer.token)).status, 404);
  assert.equal((await request(download, outsider.token, { method: "HEAD" })).status, 200);
  const mark = `/stories/${inviteOnly.id}/views`;
  assert.equal((await request(mark, viewer.token, { method: "POST" })).status, 404);
  assert.equal((await request(mark, outsider.token, { method: "POST" })).status, 204);
  assert.equal((await request(mark, outsider.token, { method: "POST" })).status, 204);
  const { viewers } = await payload(await request(`/stories/${inviteOnly.id}/viewers`, author.token), 200);
  assert.deepEqual(viewers.map(entry => entry.user.id), [outsider.id]);
  await request(`/users/${outsider.id}/block`, author.token, { method: "POST" });
  assert.equal((await request(download, outsider.token)).status, 404);
  await db.$executeRaw`UPDATE stories SET expires_at = clock_timestamp() - interval '10 minutes' WHERE id = ${inviteOnly.id}::uuid`;
  assert.equal((await request(download, author.token)).status, 404);
  const cleanup = createMediaCleanup(db, storage, () => {});
  try { await cleanup.sweep(); }
  finally { await cleanup.close(); }
  assert.equal(await db.story.count({ where: { id: inviteOnly.id } }), 0);
  assert.equal(await db.storyView.count({ where: { storyId: inviteOnly.id } }), 0);
});

test("story expiry follows PostgreSQL despite a backward application clock and pending cleanup", async t => {
  const author = await actor(), viewer = await actor();
  await payload(await request("/stories/privacy", author.token, json("PATCH", { visibility: "everyone", userIds: [] })), 200);
  const clientId = randomUUID();
  const story = await payload(await request("/stories/media", author.token, upload(clientId)), 201);
  const download = story.media.downloadPath.slice(3);
  assert.equal((await request(download, viewer.token, { headers: { Range: "bytes=0-1" } })).status, 206);
  const { storageKey } = await db.story.findUniqueOrThrow({ where: { id: story.id }, select: { storageKey: true } });
  const [{ cutoff }] = await db.$queryRaw<{ cutoff: Date }[]>`
    UPDATE stories SET expires_at = clock_timestamp() - interval '10 minutes'
    WHERE id = ${story.id}::uuid RETURNING expires_at AS cutoff`;
  t.mock.timers.enable({ apis: ["Date"], now: cutoff.getTime() - 60_000 });
  try {
    for (const token of [author.token, viewer.token]) {
      const feed = await payload(await request("/stories/feed", token), 200);
      assert.ok(!feed.stories.some((entry: { id: string }) => entry.id === story.id));
      assert.equal((await request(`/stories/${story.id}`, token)).status, 404);
      assert.equal((await request(download, token)).status, 404);
      assert.equal((await request(download, token, { method: "HEAD" })).status, 404);
      assert.equal((await request(download, token, { headers: { Range: "bytes=0-1" } })).status, 404);
      assert.equal((await request(`/stories/${story.id}/views`, token, { method: "POST" })).status, 404);
    }
    assert.equal((await request(`/stories/${story.id}/viewers`, author.token)).status, 404);
    const retry = await payload(await request("/stories/media", author.token, upload(clientId)), 409);
    assert.equal(retry.error, "story_expired");
    assert.equal(await db.story.count({ where: { id: story.id } }), 1);
    assert.equal(await db.storyView.count({ where: { storyId: story.id } }), 0);
    assert.ok(storageKey && (await readdir(storage)).includes(storageKey));
  } finally {
    t.mock.timers.reset();
  }
});

test("an expired story stays expired when a later PostgreSQL clock sample moves backward", async () => {
  const { author, story, expiresAt } = await storyAtExpiryBoundary();
  let sample = new Date(expiresAt.getTime() - 1);
  const service = createStoryService(withStoryClock(() => sample), media);
  assert.equal((await service.get(story.id, author.id)).id, story.id);
  assert.equal((await service.open(story.id, author.id)).contentType, "image/png");
  sample = expiresAt;
  await assert.rejects(service.get(story.id, author.id), { status: 404, code: "story_not_found" });
  sample = new Date(expiresAt.getTime() - 60_000);
  await assert.rejects(service.get(story.id, author.id), { status: 404, code: "story_not_found" });
});

async function storyAtExpiryBoundary() {
  const author = await actor();
  const story = await payload(await request("/stories/media", author.token, upload(randomUUID())), 201);
  const [{ expiresAt, storageKey }] = await db.$queryRaw<{ expiresAt: Date; storageKey: string }[]>`
    UPDATE stories
    SET expires_at = (SELECT GREATEST(clock_timestamp(), expired_through) FROM story_expiry_floor WHERE singleton)
      + interval '1 second'
    WHERE id = ${story.id}::uuid RETURNING expires_at AS "expiresAt", storage_key AS "storageKey"`;
  return { author, story, expiresAt, storageKey };
}

function withStoryClock(sample: () => Date) {
  const withClock = (client: Prisma.TransactionClient) => new Proxy(client, {
    get(target, key, receiver) {
      if (key !== "$queryRaw") return Reflect.get(target, key, receiver);
      return (parts: TemplateStringsArray, ...values: unknown[]) => {
        const query = Prisma.sql(parts, ...values);
        const fragments = [...query.strings];
        const index = fragments.findIndex(part => part.includes("clock_timestamp()"));
        if (index === -1) return target.$queryRaw(query);
        fragments.splice(index, 1, ...fragments[index].split("clock_timestamp()"));
        return target.$queryRaw(Prisma.sql(fragments, ...values.slice(0, index), sample(), ...values.slice(index)));
      };
    },
  });
  return new Proxy(db, {
    get(target, key, receiver) {
      if (key === "$transaction") return (run: (client: Prisma.TransactionClient) => Promise<unknown>) =>
        target.$transaction(tx => run(withClock(tx)));
      return Reflect.get(withClock(target), key, receiver);
    },
  });
}

test("a recorded story expiry keeps metadata and private media closed after a service restart and a backward database clock sample", async () => {
  const { author, story, expiresAt, storageKey } = await storyAtExpiryBoundary();
  const service = createStoryService(withStoryClock(() => expiresAt), media);
  await assert.rejects(service.open(story.id, author.id), { status: 404, code: "story_media_not_found" });
  assert.equal((await db.storyExpiryFloor.findUniqueOrThrow({ where: { singleton: true } })).expiredThrough.getTime(), expiresAt.getTime());

  const restarted = createStoryService(withStoryClock(() => new Date(expiresAt.getTime() - 60_000)), media);
  await assert.rejects(restarted.get(story.id, author.id), { status: 404, code: "story_not_found" });
  await assert.rejects(restarted.open(story.id, author.id), { status: 404, code: "story_media_not_found" });
  assert.ok(!(await restarted.feed(author.id)).stories.some(entry => entry.id === story.id));
  assert.ok((await readdir(storage)).includes(storageKey));
});

test("a view that crosses the exact expiry boundary rolls back its insert and persists the deadline", async () => {
  const { author, story, expiresAt } = await storyAtExpiryBoundary();
  const viewer = await actor();
  await payload(await request("/stories/privacy", author.token, json("PATCH", { visibility: "everyone", userIds: [] })), 200);
  const before = new Date(expiresAt.getTime() - 1);
  const samples = [before, expiresAt];
  const service = createStoryService(withStoryClock(() => {
    const time = samples.shift();
    assert.ok(time);
    return time;
  }), media);
  await assert.rejects(service.markViewed(story.id, viewer.id), { status: 404, code: "story_not_found" });
  assert.equal(samples.length, 0);
  assert.equal(await db.storyView.count({ where: { storyId: story.id } }), 0);
  assert.equal((await db.storyExpiryFloor.findUniqueOrThrow({ where: { singleton: true } })).expiredThrough.getTime(), expiresAt.getTime());
  const restarted = createStoryService(withStoryClock(() => before), media);
  await assert.rejects(restarted.open(story.id, viewer.id), { status: 404, code: "story_media_not_found" });
});

test("story views classify Prisma transaction expiry and preserve unexpected failures", async () => {
  const error = new Prisma.PrismaClientKnownRequestError("fixture", { code: "P2028", clientVersion: Prisma.prismaVersion.client });
  const unexpected = new Error("unexpected fixture");
  let failure: Error = error;
  const events: unknown[] = [];
  const service = createStoryService({
    $transaction: async () => { throw failure; },
  } as unknown as PrismaClient, media, (event, fields) => events.push({ event, ...fields }));
  await assert.rejects(service.markViewed(randomUUID(), randomUUID()), { status: 503, code: "temporarily_unavailable" });
  failure = unexpected;
  await assert.rejects(service.markViewed(randomUUID(), randomUUID()), thrown => thrown === unexpected);
  assert.deepEqual(events, [{ event: "story.view_retryable", reason: "prisma_transaction_timeout", prismaCode: "P2028" }]);
});

test("story view contention returns a retryable response and concurrent retries record only one view", { timeout: 20_000 }, async () => {
  const author = await actor(), viewer = await actor();
  await payload(await request("/stories/privacy", author.token, json("PATCH", { visibility: "everyone", userIds: [] })), 200);
  const story = await payload(await request("/stories/media", author.token, upload(randomUUID())), 201);
  const path = `/stories/${story.id}/views`;
  const locked = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  const holder = db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${viewer.id}::uuid FOR UPDATE`;
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    locked.resolve(pid);
    await release.promise;
  }, { timeout: 15_000 });
  try {
    const pid = await locked.promise;
    const pending = request(path, viewer.token, { method: "POST" });
    await waitForLockHeldBy(pid);
    const response = await pending;
    assert.equal(response.status, 503, await response.text());
    assert.equal(response.headers.get("retry-after"), "3");
    assert.equal(await db.storyView.count({ where: { storyId: story.id } }), 0);
  } finally {
    release.resolve();
    await holder;
  }
  const retries = await Promise.all(Array.from({ length: 6 }, () => request(path, viewer.token, { method: "POST" })));
  assert.deepEqual(retries.map(response => response.status), [204, 204, 204, 204, 204, 204]);
  assert.equal(await db.storyView.count({ where: { storyId: story.id } }), 1);
});

test("story view insert contention returns a retryable response and rolls the write back", { timeout: 20_000 }, async () => {
  const author = await actor(), viewer = await actor();
  await payload(await request("/stories/privacy", author.token, json("PATCH", { visibility: "everyone", userIds: [] })), 200);
  const story = await payload(await request("/stories/media", author.token, upload(randomUUID())), 201);
  const locked = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
  const holder = db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM stories WHERE id = ${story.id}::uuid FOR UPDATE`;
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    locked.resolve(pid);
    await release.promise;
  }, { timeout: 8_000 });
  const path = `/stories/${story.id}/views`;
  try {
    const pid = await locked.promise;
    const pending = request(path, viewer.token, { method: "POST" });
    await waitForLockHeldBy(pid);
    const response = await pending;
    assert.equal(response.status, 503, await response.text());
    assert.equal(response.headers.get("retry-after"), "3");
    assert.equal(await db.storyView.count({ where: { storyId: story.id } }), 0);
  } finally {
    release.resolve();
    await holder;
  }
  assert.equal((await request(path, viewer.token, { method: "POST" })).status, 204);
  assert.equal(await db.storyView.count({ where: { storyId: story.id } }), 1);
});

test("a view waiting on an account lock does not record a story that expires while waiting", async () => {
  const author = await actor(), viewer = await actor();
  await payload(await request("/stories/privacy", author.token, json("PATCH", { visibility: "everyone", userIds: [] })), 200);
  const story = await payload(await request("/stories/media", author.token, upload(randomUUID())), 201);
  const locked = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
  const holder = db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${viewer.id}::uuid FOR UPDATE`;
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    locked.resolve(pid);
    await release.promise;
  }, { timeout: 8_000 });
  const pid = await locked.promise;
  const response = request(`/stories/${story.id}/views`, viewer.token, { method: "POST" });
  try {
    await waitForLockHeldBy(pid);
    await db.$executeRaw`UPDATE stories SET expires_at = clock_timestamp() - interval '10 minutes' WHERE id = ${story.id}::uuid`;
  } finally {
    release.resolve();
    await holder;
  }
  assert.equal((await response).status, 404);
  assert.equal(await db.storyView.count({ where: { storyId: story.id } }), 0);
  assert.equal((await request(story.media.downloadPath.slice(3), viewer.token)).status, 404);
});

test("account deletion removes personal records and preserves the other member's messages", async () => {
  const owner = await actor(), peer = await actor();
  const id = (await conversations.openDirect(owner.id, { userId: peer.id })).conversation.id;
  const chat = `/conversations/${id}`;
  const attachment = await payload(await request(`${chat}/attachments`, owner.token, upload(randomUUID())), 201);
  const kept = (await messages.send(id, peer.id, { content: "Peer keeps this", clientMessageId: randomUUID() })).message;
  const story = await payload(await request("/stories/media", owner.token, upload(randomUUID())), 201);
  const callId = randomUUID();
  await db.directCall.create({ data: { id: callId, conversationId: id, callerId: owner.id, recipientId: peer.id,
    kind: "voice", state: "missed", endReason: "offline", endedAt: new Date() } });
  const start = await payload(await request(`${chat}/sync`, peer.token), 200);
  assert.equal((await request("/auth/account", owner.token, json("DELETE", { username: owner.username, password }))).status, 204);
  assert.equal((await request("/auth/me", owner.token)).status, 401);
  assert.equal(await db.story.count({ where: { id: story.id } }), 0);
  assert.equal((await request(`/calls/${callId}`, peer.token)).status, 404);
  assert.deepEqual((await payload(await request(`${chat}/messages`, peer.token), 200)).messages.map(item => item.id), [kept.id]);
  assert.deepEqual((await payload(await request(`${chat}/sync?after=${start.cursor}`, peer.token), 200)).removedMessageIds,
    [attachment.id]);
  const cleanup = createMediaCleanup(db, storage, () => {});
  try { await cleanup.sweep(); }
  finally { await cleanup.close(); }
});

test("the push worker persists retry state and skips delivery after a block", async () => {
  const sender = await actor(), receiver = await actor();
  await payload(await request("/media/policies", receiver.token), 200);
  assert.equal((await request("/push/tokens/current", receiver.token, json("PUT", { token: randomUUID() }))).status, 204);
  const { conversation: { id } } = await conversations.openDirect(sender.id, { userId: receiver.id });
  const input = { content: "private body", clientMessageId: randomUUID() };
  const message = (await messages.send(id, sender.id, input)).message;
  assert.equal((await messages.send(id, sender.id, input)).created, false);
  assert.equal(await db.messagePushJob.count({ where: { messageId: message.id } }), 1);
  let calls = 0;
  const worker = createPushWorker(db, async (_token, data) => {
    calls++;
    assert.deepEqual(data, { type: "message", conversationId: id, messageId: message.id });
    return { status: "retry", delayMs: 120_000 };
  }, () => {});
  try {
    await worker.sweep();
    const job = await db.messagePushJob.findFirstOrThrow({ where: { messageId: message.id } });
    assert.ok(job.availableAt.getTime() > Date.now() + 100_000);
    assert.equal(job.attempts, 1);
    await request(`/users/${sender.id}/block`, receiver.token, { method: "POST" });
    await db.messagePushJob.updateMany({ where: { messageId: message.id }, data: { availableAt: new Date(0) } });
    await worker.sweep();
    assert.equal(calls, 1);
    assert.equal(await db.messagePushJob.count({ where: { messageId: message.id } }), 0);
  } finally { await worker.close(); }
});

test("account notification preferences and conversation mute are applied to durable push", async () => {
  const sender = await actor(), receiver = await actor();
  assert.equal((await request("/push/tokens/current", receiver.token, json("PUT", { token: randomUUID() }))).status, 204);
  const { conversation: { id } } = await conversations.openDirect(sender.id, { userId: receiver.id });
  await payload(await request("/push/preferences", receiver.token, json("PATCH", { pushEnabled: false })), 200);
  const first = (await messages.send(id, sender.id, { content: "Global mute", clientMessageId: randomUUID() })).message;
  assert.equal(await db.messagePushJob.count({ where: { messageId: first.id } }), 0);
  await payload(await request("/push/preferences", receiver.token, json("PATCH", { pushEnabled: true })), 200);
  const chatSettings = `/conversations/${id}/settings`;
  await payload(await request(chatSettings, receiver.token, json("PATCH", { pushMuted: true })), 200);
  const second = (await messages.send(id, sender.id, { content: "Chat mute", clientMessageId: randomUUID() })).message;
  assert.equal(await db.messagePushJob.count({ where: { messageId: second.id } }), 0);
  await payload(await request(chatSettings, receiver.token, json("PATCH", { pushMuted: false })), 200);
  const third = (await messages.send(id, sender.id, { content: "Push enabled", clientMessageId: randomUUID() })).message;
  assert.equal(await db.messagePushJob.count({ where: { messageId: third.id } }), 1);
  await messages.markRead(id, receiver.id, third.id);
  let dispatched = 0;
  const worker = createPushWorker(db, async () => { dispatched++; return { status: "sent" }; }, () => {});
  try { await worker.sweep(); }
  finally { await worker.close(); }
  assert.equal(dispatched, 0);
  assert.equal(await db.messagePushJob.count({ where: { messageId: third.id } }), 0);
});

test("report access and upload policy edits require the right authorization", async t => {
  const sender = await actor(), member = await actor(), admin = await actor();
  const { id } = await conversations.createGroup(sender.id, "Report fixture", [member.id]);
  const item = (await messages.send(id, sender.id, { content: "Reported item", clientMessageId: randomUUID() })).message;
  const report = json("POST", { conversationId: id, messageId: item.id, category: "spam" });
  assert.equal((await request("/reports", sender.token, report)).status, 400);
  assert.equal((await request("/reports", admin.token, report)).status, 403);
  const submitted = await payload(await request("/reports", member.token, report), 202);
  assert.equal((await payload(await request("/reports", member.token, report), 202)).id, submitted.id);
  assert.equal((await request("/admin/reports", sender.token)).status, 403);
  adminIds.add(admin.id);
  t.after(async () => {
    adminIds.delete(admin.id);
    await db.mediaPolicy.deleteMany({ where: { updatedById: admin.id } });
  });
  const queue = await payload(await request("/admin/reports", admin.token), 200);
  assert.equal(queue.reports.find(item => item.id === submitted.id).status, "pending");
  const resolved = await payload(await request(`/admin/reports/${submitted.id}`, admin.token, json("PATCH", { status: "resolved" })), 200);
  assert.equal(resolved.reviewedById, admin.id);
  const policy = "/admin/media-policies/image";
  const disable = json("PATCH", { enabled: false, maxBytes: 1024, contentTypes: ["image/png"] });
  assert.equal((await request(policy, sender.token, disable)).status, 403);
  await payload(await request(policy, admin.token, disable), 200);
  assert.equal((await request(`/conversations/${id}/attachments`, sender.token, upload(randomUUID()))).status, 415);
  const published = await payload(await request("/media/policies", member.token), 200);
  assert.equal(published.find(item => item.category === "image").enabled, false);
  const larger = json("PATCH", { enabled: true, maxBytes: 1025, contentTypes: ["image/png"] });
  assert.equal((await request(policy, admin.token, larger)).status, 400);
});

async function connect(token: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/socket.io/?EIO=4&transport=websocket`);
  const inbox: string[] = [];
  const updates = new EventTarget();
  ws.addEventListener("message", event => {
    const frame = String(event.data);
    if (frame.startsWith("0")) ws.send("40" + JSON.stringify({ token }));
    else if (frame === "2") ws.send("3");
    else {
      inbox.push(frame);
      updates.dispatchEvent(new Event("packet"));
    }
  });
  function take(match: (packet: string) => boolean): Promise<string> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        updates.removeEventListener("packet", check);
        reject(new Error("Timed out waiting for a Socket.IO frame"));
      }, 2000);
      function check() {
        const index = inbox.findIndex(match);
        if (index < 0) return;
        clearTimeout(timeout);
        updates.removeEventListener("packet", check);
        resolve(inbox.splice(index, 1)[0]);
      }
      updates.addEventListener("packet", check);
      check();
    });
  }
  const connected = await take(frame => frame.startsWith("40") || frame.startsWith("44"));
  assert.ok(connected.startsWith("40"));
  let sequence = 0;
  return {
    close: () => ws.close(),
    closed: () => ws.readyState === WebSocket.CLOSED ? Promise.resolve() : new Promise<void>(resolve => {
      ws.addEventListener("close", () => resolve(), { once: true });
    }),
    emit: (event: string, body: unknown) => ws.send("42" + JSON.stringify([event, body])),
    async ack(event: string, body: unknown) {
      const id = String(++sequence);
      ws.send("42" + id + JSON.stringify([event, body]));
      const prefix = "43" + id + "[";
      const frame = await take(packet => packet.startsWith(prefix));
      return JSON.parse(frame.slice(2 + id.length))[0];
    },
    async event(name: string) {
      const prefix = "42[" + JSON.stringify(name) + ",";
      return JSON.parse((await take(frame => frame.startsWith(prefix))).slice(2))[1];
    },
  };
}

async function waitForLockHeldBy(pid: number) {
  const deadline = Date.now() + 3_000;
  do {
    const [row] = await db.$queryRaw<{ waiting: boolean }[]>`SELECT EXISTS (
      SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND ${pid} = ANY(pg_blocking_pids(pid))
    ) AS waiting`;
    if (row.waiting) return;
    await pause(10);
  } while (Date.now() < deadline);
  assert.fail("Expected an operation to wait on the held database lock");
}

test("group removal waits for a current writer, then evicts the socket and denies further mutations", async t => {
  const owner = await actor(), member = await actor();
  const group = await conversations.createGroup(owner.id, "Removal ordering", [member.id]);
  const socket = await connect(member.token);
  t.after(socket.close);
  assert.equal((await socket.ack("conversation:join", { conversationId: group.id })).ok, true);
  const writerEntered = Promise.withResolvers<number>();
  const letWriterCommit = Promise.withResolvers<void>();
  const writer = createMessageService(db, async tx => {
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    writerEntered.resolve(pid);
    await letWriterCommit.promise;
  });
  const context = await auth.authenticate(member.token);
  const send = writer.send(group.id, member.id, { content: "Before removal", clientMessageId: randomUUID() }, undefined, context);
  const pid = await writerEntered.promise;
  const removal = request(`/conversations/${group.id}/members/${member.id}`, owner.token, { method: "DELETE" });
  try { await waitForLockHeldBy(pid); } finally { letWriterCommit.resolve(); }
  const { message } = await send;
  assert.equal((await removal).status, 200);
  assert.equal((await socket.event("group:member_removed")).userId, member.id);
  assert.equal(realtime.sockets.adapter.rooms.has(`conversation:${group.id}`), false);
  assert.equal((await socket.ack("conversation:join", { conversationId: group.id })).error, "conversation_access_denied");
  await assert.rejects(messages.edit(group.id, member.id, message.id, "After removal", context), { code: "conversation_access_denied" });
});

test("a socket join waiting behind membership removal cannot replenish the revoked room", { timeout: 10_000 }, async t => {
  const owner = await actor(), member = await actor();
  const group = await conversations.createGroup(owner.id, "Admission ordering", [member.id]);
  const socket = await connect(member.token);
  t.after(socket.close);
  const locked = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  const revoke = db.$transaction(async tx => {
    await tx.conversationMember.update({ where: { conversationId_userId: { conversationId: group.id, userId: member.id } },
      data: { leftAt: new Date() } });
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    locked.resolve(pid);
    await release.promise;
  });
  const context = await auth.authenticate(member.token);
  const pid = await locked.promise;
  const join = socket.ack("conversation:join", { conversationId: group.id });
  const send = assert.rejects(messages.send(group.id, member.id,
    { content: "After pending removal", clientMessageId: randomUUID() }, undefined, context), { code: "conversation_access_denied" });
  try { await waitForLockHeldBy(pid); } finally { release.resolve(); }
  await revoke;
  await send;
  assert.equal((await join).error, "conversation_access_denied");
  assert.equal(realtime.sockets.adapter.rooms.has(`conversation:${group.id}`), false);
});

test("queued broadcasts skip a removed member and deliver both messages in order to an active member", { timeout: 10_000 }, async t => {
  const owner = await actor(), removed = await actor(), active = await actor();
  const group = await conversations.createGroup(owner.id, "Broadcast ordering", [removed.id, active.id]);
  const removedSocket = await connect(removed.token), activeSocket = await connect(active.token);
  t.after(removedSocket.close);
  t.after(activeSocket.close);
  for (const socket of [removedSocket, activeSocket]) {
    assert.equal((await socket.ack("conversation:join", { conversationId: group.id })).ok, true);
  }
  const locked = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
  const removal = db.$transaction(async tx => {
    await tx.conversationMember.update({
      where: { conversationId_userId: { conversationId: group.id, userId: removed.id } },
      data: { leftAt: new Date() },
    });
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    locked.resolve(pid);
    await release.promise;
  });
  const pid = await locked.promise;
  try {
    for (const content of ["Queued first", "Queued second"]) {
      const response = await request(`/conversations/${group.id}/messages`, owner.token,
        json("POST", { content, clientMessageId: randomUUID() }));
      await payload(response, 201);
    }
    await waitForLockHeldBy(pid);
  } finally { release.resolve(); }
  await removal;
  const first = await activeSocket.event("message:new");
  const second = await activeSocket.event("message:new");
  assert.deepEqual([first.content, second.content], ["Queued first", "Queued second"]);
  await assert.rejects(removedSocket.event("message:new"), /Timed out waiting/);
});

test("leaving a room cancels an in-flight join and allows a later explicit join", { timeout: 10_000 }, async t => {
  const owner = await actor(), member = await actor();
  const group = await conversations.createGroup(owner.id, "Join ordering", [member.id]);
  const socket = await connect(member.token);
  t.after(socket.close);
  const locked = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
  const hold = db.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid FROM conversation_members
      WHERE conversation_id = ${group.id}::uuid AND user_id = ${member.id}::uuid FOR NO KEY UPDATE`;
    locked.resolve(pid);
    await release.promise;
  });
  const pid = await locked.promise;
  const join = socket.ack("conversation:join", { conversationId: group.id });
  try {
    await waitForLockHeldBy(pid);
    assert.equal((await socket.ack("conversation:leave", { conversationId: group.id })).ok, true);
  } finally { release.resolve(); }
  await hold;
  assert.equal((await join).error, "conversation_access_denied");
  assert.equal(realtime.sockets.adapter.rooms.has(`conversation:${group.id}`), false);
  assert.equal((await socket.ack("conversation:join", { conversationId: group.id })).ok, true);
});

test("blocking orders against direct writes and clears room access for both users", { timeout: 10_000 }, async t => {
  const sender = await actor(), peer = await actor();
  const { conversation: { id } } = await conversations.openDirect(sender.id, { userId: peer.id });
  const socket = await connect(sender.token);
  t.after(socket.close);
  assert.equal((await socket.ack("conversation:join", { conversationId: id })).ok, true);
  const entered = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
  const writer = createMessageService(db, async tx => {
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    entered.resolve(pid);
    await release.promise;
  });
  const context = await auth.authenticate(sender.token);
  const input = { content: "Before block", clientMessageId: randomUUID() };
  const send = writer.send(id, sender.id, input, undefined, context);
  const pid = await entered.promise;
  const block = request(`/users/${sender.id}/block`, peer.token, { method: "POST" });
  try { await waitForLockHeldBy(pid); } finally { release.resolve(); }
  assert.equal((await send).created, true);
  assert.equal((await block).status, 204);
  assert.equal(realtime.sockets.adapter.rooms.has(`conversation:${id}`), false);
  assert.equal((await socket.ack("conversation:join", { conversationId: id })).error, "messaging_blocked");
  await assert.rejects(messages.send(id, sender.id, input, undefined, context), { code: "messaging_blocked" });
});

test("a write waiting on session revocation is denied and the revoked socket disconnects", { timeout: 10_000 }, async t => {
  const owner = await actor(), member = await actor();
  const group = await conversations.createGroup(owner.id, "Session ordering", [member.id]);
  const socket = await connect(member.token);
  t.after(socket.close);
  assert.equal((await socket.ack("conversation:join", { conversationId: group.id })).ok, true);
  const context = await auth.authenticate(member.token);
  const entered = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
  const revoke = db.$transaction(async tx => {
    await tx.userSession.update({ where: { id: context.sessionId }, data: { revokedAt: new Date() } });
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    entered.resolve(pid);
    await release.promise;
  });
  const input = { clientMessageId: randomUUID(), content: "Stale session" };
  const pid = await entered.promise;
  const send = assert.rejects(messages.send(group.id, member.id, input, undefined, context), { code: "unauthorized" });
  try { await waitForLockHeldBy(pid); } finally { release.resolve(); }
  await revoke;
  await send;
  assert.equal(await db.message.count({ where: { conversationId: group.id } }), 0);
  const other = await auth.login({ username: member.username, password, platform: "web", deviceName: "Recovery" });
  const closed = socket.closed();
  assert.equal((await request("/auth/logout-all", other.accessToken, { method: "POST" })).status, 204);
  await closed;
});

test("socket expiry disconnects at the access deadline and an expired snapshot cannot write", { timeout: 10_000 }, async t => {
  const owner = await actor(), member = await actor();
  const group = await conversations.createGroup(owner.id, "Expiry ordering", [member.id]);
  const context = await auth.authenticate(member.token);
  await db.userSession.update({ where: { id: context.sessionId }, data: { accessExpiresAt: new Date(Date.now() + 1_000) } });
  const socket = await connect(member.token);
  t.after(socket.close);
  assert.equal((await socket.ack("conversation:join", { conversationId: group.id })).ok, true);
  const locked = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
  const hold = db.$transaction(async tx => {
    await tx.$queryRaw`SELECT user_id FROM conversation_members WHERE conversation_id = ${group.id}::uuid
      AND user_id = ${member.id}::uuid FOR NO KEY UPDATE`;
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    locked.resolve(pid);
    await release.promise;
  });
  const deadlineContext = await auth.authenticate(member.token);
  const pid = await locked.promise;
  const during = assert.rejects(messages.send(group.id, member.id,
    { clientMessageId: randomUUID(), content: "Expires waiting for access" }, undefined, deadlineContext), { code: "unauthorized" });
  try {
    await waitForLockHeldBy(pid);
    await socket.closed();
    // A socket timer can fire before the database clock reaches the same deadline in Docker Desktop.
    const waitUntil = performance.now() + 3_000;
    const expires = new Date(deadlineContext.accessExpiresAt);
    for (;;) {
      const [{ expired }] = await db.$queryRaw<{ expired: boolean }[]>`SELECT clock_timestamp() >= ${expires} AS expired`;
      if (expired) break;
      assert.ok(performance.now() < waitUntil, "PostgreSQL did not observe the access deadline while the writer was blocked");
      await pause(20);
    }
  } finally { release.resolve(); }
  await hold;
  await during;
  await assert.rejects(messages.send(group.id, member.id,
    { clientMessageId: randomUUID(), content: "Expired session" }, undefined, context), { code: "unauthorized" });
  assert.equal(realtime.sockets.adapter.rooms.has(`conversation:${group.id}`), false);
});

test("a previously authenticated snapshot cannot outlive a shorter stored session deadline", async t => {
  const owner = await actor(), member = await actor();
  const group = await conversations.createGroup(owner.id, "Current expiry", [member.id]);
  const snapshot = await auth.authenticate(member.token);
  const expiresAt = new Date(Date.now() + 30_000);
  await db.userSession.update({ where: { id: snapshot.sessionId }, data: { accessExpiresAt: expiresAt } });
  t.mock.timers.enable({ apis: ["Date"], now: expiresAt.getTime() + 1 });
  await assert.rejects(auth.checkSession(snapshot), { code: "unauthorized" });
  await assert.rejects(messages.send(group.id, member.id, { clientMessageId: randomUUID(), content: "Synthetic stale write" },
    undefined, snapshot), { code: "unauthorized" });
});

test("committed REST messages still reach authorized Socket.IO recipients", async t => {
  const sender = await actor(), peer = await actor();
  const { conversation: { id } } = await conversations.openDirect(sender.id, { userId: peer.id });
  const socket = await connect(peer.token);
  t.after(socket.close);
  assert.equal((await socket.ack("conversation:join", { conversationId: id })).ok, true);
  const sent = await payload(await request(`/conversations/${id}/messages`, sender.token,
    json("POST", { clientMessageId: randomUUID(), content: "Live delivery" })), 201);
  assert.equal((await socket.event("message:new")).id, sent.id);
});

test("room fanout serves the new bearer and excludes a socket with the rotated bearer", { timeout: 10_000 }, async t => {
  const sender = await actor(), peer = await actor();
  const { conversation: { id } } = await conversations.openDirect(sender.id, { userId: peer.id });
  const oldSocket = await connect(peer.token);
  t.after(oldSocket.close);
  assert.equal((await oldSocket.ack("conversation:join", { conversationId: id })).ok, true);

  const rotated = await auth.refresh(peer.refreshToken);
  const currentSocket = await connect(rotated.accessToken);
  t.after(currentSocket.close);
  assert.equal((await currentSocket.ack("conversation:join", { conversationId: id })).ok, true);
  const sent = await payload(await request(`/conversations/${id}/messages`, sender.token,
    json("POST", { clientMessageId: randomUUID(), content: "Current bearer only" })), 201);
  assert.equal((await currentSocket.event("message:new")).id, sent.id);
  await assert.rejects(oldSocket.event("message:new"), /Timed out waiting/);
});

test("group call capability is disabled by default without affecting the direct call API", async () => {
  const user = await actor();
  const response = await payload(await request("/group-calls/capabilities", user.token), 200);
  assert.equal(response.enabled, false);
  assert.equal((await request("/group-calls", user.token, json("POST", {
    callId: randomUUID(), conversationId: randomUUID(), kind: "voice",
  }))).status, 503);
  assert.equal((await request("/calls/history", user.token)).status, 200);
});

test("offline invitations are durable and concurrent acceptance selects exactly one device", async () => {
  const caller = await actor(), recipient = await actor(), outsider = await actor();
  const { conversation: { id } } = await conversations.openDirect(caller.id, { userId: recipient.id });
  const otherDevice = await auth.login({ username: recipient.username, password, platform: "android", deviceName: "Other call device" });
  const callId = randomUUID();
  const command = { callId, conversationId: id, kind: "voice" };
  const attempts = await Promise.all([0, 1].map(() => request("/calls", caller.token, json("POST", command))));
  assert.deepEqual(attempts.map(response => response.status).sort(), [200, 201]);
  const first = await payload(await request(`/calls/${callId}/invitation`, recipient.token), 200);
  assert.equal(first.state, "ringing");
  assert.equal((await request(`/calls/${callId}/invitation`, outsider.token)).status, 404);
  assert.equal((await request(`/calls/${callId}/accept`, caller.token, { method: "POST" })).status, 403);
  const results = await Promise.all([recipient.token, otherDevice.accessToken].map(token =>
    request(`/calls/${callId}/accept`, token, { method: "POST" })));
  assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
  const winner = results[0].ok ? recipient.token : otherDevice.accessToken;
  assert.equal((await payload(await request(`/calls/${callId}/accept`, winner, { method: "POST" }), 200)).state, "accepted");
  await payload(await request(`/calls/${callId}/end`, winner, { method: "POST" }), 200);
  assert.equal((await payload(await request(`/calls/${callId}/end`, winner, { method: "POST" }), 200)).state, "ended");
});

test("opposite call starts reserve both participants and cancellation races against acceptance", async () => {
  const caller = await actor(), recipient = await actor();
  const { conversation: { id } } = await conversations.openDirect(caller.id, { userId: recipient.id });
  const starts = await Promise.all([caller, recipient].map(async participant => payload(await request("/calls", participant.token,
    json("POST", { callId: randomUUID(), conversationId: id, kind: "voice" })), 201)));
  assert.deepEqual(starts.map(call => call.state).sort(), ["busy", "ringing"]);
  const winner = starts.find(call => call.state === "ringing");
  const one = winner.callerId === caller.id ? caller : recipient, two = one === caller ? recipient : caller;
  const result = await Promise.all([request(`/calls/${winner.callId}/cancel`, one.token, { method: "POST" }),
    request(`/calls/${winner.callId}/accept`, two.token, { method: "POST" })]);
  assert.deepEqual(result.map(response => response.status).sort(), [200, 409]);
  const row = await payload(await request(`/calls/${winner.callId}/invitation`, two.token), 200);
  assert.equal(row.state, result[0].ok ? "canceled" : "accepted");
});

test("delayed call wake-ups suppress canceled and expired ringing and retain missed calls", async () => {
  const caller = await actor(), recipient = await actor();
  const { conversation: { id } } = await conversations.openDirect(caller.id, { userId: recipient.id });
  const recipientContext = await auth.authenticate(recipient.token);
  const token = randomUUID();
  await createNotificationService(db, {}, () => {}).register(recipientContext, token);
  const calls = async () => payload(await request("/calls", caller.token,
    json("POST", { callId: randomUUID(), conversationId: id, kind: "voice" })), 201);
  const canceled = await calls();
  await payload(await request(`/calls/${canceled.callId}/cancel`, caller.token, { method: "POST" }), 200);
  const expired = await calls();
  const locked = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
  const expire = db.$transaction(async tx => {
    await tx.directCall.update({ where: { id: expired.callId }, data: { expiresAt: new Date(0) } });
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    locked.resolve(pid);
    await release.promise;
  });
  const pid = await locked.promise;
  const accept = request(`/calls/${expired.callId}/accept`, recipient.token, { method: "POST" });
  try { await waitForLockHeldBy(pid); } finally { release.resolve(); }
  await expire;
  assert.equal((await accept).status, 409);
  assert.equal((await payload(await request(`/calls/${expired.callId}/invitation`, recipient.token), 200)).state, "expired");
  const sent: unknown[] = [];
  const worker = createCallPushWorker(db, async (currentToken, data) => {
    assert.equal(currentToken, token);
    sent.push(data);
    return { status: "sent" };
  }, () => false, () => {});
  try {
    await worker.sweep();
    assert.deepEqual(sent, [{ type: "missed_call", callId: expired.callId }]);
  } finally { await worker.close(); }
});

test("explicit socket resume rebinds the selected device and call maintenance terminates revoked sessions", async t => {
  const caller = await actor(), recipient = await actor();
  const { conversation: { id } } = await conversations.openDirect(caller.id, { userId: recipient.id });
  const from = await connect(caller.token), first = await connect(recipient.token);
  t.after(from.close);
  t.after(first.close);
  const callId = randomUUID();
  assert.equal((await from.ack("call:start", { callId, conversationId: id, kind: "voice" })).ok, true);
  await first.event("call:incoming").catch(error => { throw new Error("Initial incoming event missing", { cause: error }); });
  assert.equal((await first.ack("call:accept", { callId })).ok, true);
  await from.event("call:accepted").catch(error => { throw new Error("Acceptance event missing", { cause: error }); });
  const closed = first.closed();
  first.close();
  await closed;
  const resume = await connect(recipient.token);
  t.after(resume.close);
  assert.equal((await resume.ack("call:resume", { callId })).ok, true);
  assert.equal((await from.event("call:resumed").catch(error => { throw new Error("Resume event missing", { cause: error }); })).callId, callId);
  from.emit("call:signal", { callId, signal: { description: { type: "offer", sdp: "restart-offer" } } });
  assert.equal((await resume.event("call:signal").catch(error => { throw new Error("Signal on resumed socket missing", { cause: error }); })).signal.description.sdp, "restart-offer");
  assert.equal((await request("/auth/logout", recipient.token, { method: "POST" })).status, 204);
  for (let attempt = 0; attempt < 15; attempt++) {
    await callLifecycle.sweep();
    if ((await db.directCall.findUniqueOrThrow({ where: { id: callId } })).endedAt) break;
    await pause(20);
  }
  assert.equal((await from.event("call:ended").catch(error => { throw new Error("Terminal revocation event missing", { cause: error }); })).reason, "unavailable");
  assert.equal((await payload(await request(`/calls/${callId}/invitation`, caller.token), 200)).state, "failed");
});

test("authenticated direct call events persist call history and blocking ends the selected call", async t => {
  const caller = await actor(), recipient = await actor(), outsider = await actor();
  const { conversation: { id } } = await conversations.openDirect(caller.id, { userId: recipient.id });
  const callerSocket = await connect(caller.token);
  t.after(callerSocket.close);
  const recipientSocket = await connect(recipient.token);
  t.after(recipientSocket.close);
  const callId = randomUUID();
  assert.equal((await callerSocket.ack("call:start", { callId, conversationId: id, kind: "video" })).ok, true);
  assert.equal((await recipientSocket.event("call:incoming")).callId, callId);
  assert.equal((await recipientSocket.ack("call:accept", { callId })).ok, true);
  assert.equal((await callerSocket.event("call:accepted")).callId, callId);
  callerSocket.emit("call:signal", { callId, signal: { description: { type: "offer", sdp: "test-offer" } } });
  assert.equal((await recipientSocket.event("call:signal")).signal.description.sdp, "test-offer");
  const accepted = await payload(await request(`/calls/${callId}`, recipient.token), 200);
  assert.equal(accepted.kind, "video");
  assert.ok(accepted.acceptedAt);
  assert.equal((await request(`/calls/${callId}`, outsider.token)).status, 404);
  const online = await payload(await request(`/conversations/${id}/presence`, caller.token), 200);
  assert.equal(online.find(item => item.userId === recipient.id).online, true);
  assert.equal((await request(`/users/${caller.id}/block`, recipient.token, { method: "POST" })).status, 204);
  assert.equal((await callerSocket.event("call:ended")).reason, "unavailable");
  assert.equal((await payload(await request("/calls/history", caller.token), 200)).calls[0].endReason, "unavailable");
  const ice = await payload(await request("/calls/ice", recipient.token), 200);
  const turn = ice.iceServers[1];
  assert.ok(turn.username.endsWith(":" + recipient.id));
  assert.equal(turn.credential, createHmac("sha1", iceSecret).update(turn.username).digest("base64"));
  assert.ok(Date.parse(ice.expiresAt) > Date.now());
  assert.equal((await request("/calls/ice", "invalid")).status, 401);
});
