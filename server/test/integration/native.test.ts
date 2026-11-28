import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { Redis } from "ioredis";
import type { AuthSessionResponse, MessageSyncPage, PublicMessage } from "@messaging/contracts";
import { createAbuseLimits } from "../../src/infrastructure/abuse-limits.ts";
import { createSessionCleanup } from "../../src/modules/auth/session-cleanup.ts";
import { readConnection } from "../../src/config/settings.ts";
import { NativeApi, MessageProjection } from "../helpers/native-client.ts";
import { checkHttpContract, checkSocketContract } from "../helpers/check-contract.ts";

const password = "synthetic native test passphrase";
const dbUrl = readConnection(process.env, "DATABASE_URL");
const redisUrl = readConnection(process.env, "REDIS_URL");

async function port() {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>(resolve => listener.close(() => resolve()));
  return address.port;
}

async function until(check: () => Promise<boolean>) {
  const until = performance.now() + 5_000;
  do {
    try { if (await check()) return; } catch { /* listener may be starting */ }
    await pause(30);
  } while (performance.now() < until);
  assert.fail("Timed out waiting for native verification condition");
}

test("native clients recover messages and their positions after interruption and an actual API restart", { timeout: 35_000 }, async t => {
  const db = new PrismaClient({ datasourceUrl: dbUrl });
  const redis = new Redis(redisUrl);
  const storage = await mkdtemp(join(tmpdir(), "chatapp-native-"));
  const apiPort = await port();
  const opsPort = await port();
  const origin = "http://127.0.0.1:" + apiPort;
  const fixtureUsers: string[] = [];
  let child: ChildProcess | undefined;
  let output = "";
  const backupFile = join(storage, "backup-stamp");
  await writeFile(backupFile, String(Math.floor(Date.now() / 1000) - 60));
  async function start() {
    child = spawn(process.execPath, ["src/index.ts"], {
      env: { ...process.env, DATABASE_URL: dbUrl, REDIS_URL: redisUrl, API_HOST: "127.0.0.1",
        API_PORT: String(apiPort), OPS_PORT: String(opsPort), BACKUP_SUCCESS_FILE: backupFile,
        MEDIA_STORAGE_PATH: storage, MEDIA_MIN_FREE_BYTES: "0", FCM_DELIVERY_ENABLED: "false",
        GOOGLE_AUTH_MODE: "disabled", NODE_ENV: "test" }, stdio: ["ignore", "pipe", "pipe"],
    });
    const record = (data: Buffer) => { output = (output + data.toString()).slice(-200_000); };
    child.stdout!.on("data", record);
    child.stderr!.on("data", record);
    await until(async () => (await fetch(origin + "/health/ready")).ok);
  }
  async function stop() {
    const current = child;
    if (!current || current.exitCode !== null) return;
    const exit = once(current, "exit");
    current.kill("SIGTERM");
    const [code] = await exit;
    assert.equal(code, 0);
  }
  t.after(async () => {
    try { await stop(); }
    finally {
      const chats = await db.conversation.findMany({ where: { members: { some: { userId: { in: fixtureUsers } } } }, select: { id: true } });
      const ids = chats.map(row => row.id);
      await db.message.deleteMany({ where: { conversationId: { in: ids } } });
      await db.conversation.deleteMany({ where: { id: { in: ids } } });
      await db.user.deleteMany({ where: { id: { in: fixtureUsers } } });
      await db.$disconnect();
      redis.disconnect();
      await rm(storage, { recursive: true, force: true });
    }
  });

  await start();
  async function register(platform: "android" | "ios" | "desktop") {
    const client = new NativeApi(origin);
    const credentials = { username: "native_" + randomUUID().replaceAll("-", "").slice(0, 16),
      password, installationId: randomUUID(), platform, deviceName: "Native smoke client" };
    client.session = await client.json("/auth/register", "POST", credentials, 201);
    fixtureUsers.push(client.session!.user.id);
    checkHttpContract("post", "/v1/auth/register", 201, client.session);
    return { client, credentials };
  }

  const one = await register("android");
  const two = await register("ios");
  const three = await register("desktop");
  const currentId = (await one.client.json("/users/me/devices"))[0].id;

  const raw = one.client.session!.refreshToken;
  const concurrent = await Promise.all(Array.from({ length: 4 }, () =>
    one.client.request("/auth/refresh", "POST", { refreshToken: raw })));
  assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 401, 401, 401]);
  // Simulate loss of the winning response. An old token stays invalid. Credentials establish a fresh session.
  assert.equal((await one.client.request("/auth/refresh", "POST", { refreshToken: raw })).status, 401);
  one.client.session = await one.client.json("/auth/login", "POST", one.credentials);
  assert.equal((await one.client.json("/users/me/devices"))[0].id, currentId);
  const p = one.client.refresh();
  assert.equal(p, one.client.refresh());
  await p;
  await one.client.json("/push/tokens/current", "PUT", { token: "synthetic-first-device-token" }, 204);
  await one.client.json("/push/tokens/current", "PUT", { token: "synthetic-replacement-device-token" }, 204);
  assert.deepEqual((await db.pushToken.findMany({ where: { deviceId: currentId }, select: { token: true } })).map(row => row.token),
    ["synthetic-replacement-device-token"]);

  const direct = await one.client.json("/conversations/direct", "POST", { userId: two.client.session!.user.id }, 201);
  const group = await one.client.json("/conversations/groups", "POST", { title: "Native test", userIds: [two.client.session!.user.id] }, 201);
  const directPath = "/conversations/" + direct.id;
  const groupPath = "/conversations/" + group.id;
  const cursor = (await two.client.json<MessageSyncPage>(directPath + "/sync")).cursor;
  const first = await one.client.connect();
  const second = await two.client.connect();
  t.after(first.close);
  t.after(second.close);
  const joined = await first.ack("conversation:join", { conversationId: direct.id });
  assert.equal(joined.ok, true);
  checkSocketContract("clientEvents", "conversation:join", joined, true);
  assert.equal((await second.ack("conversation:join", { conversationId: direct.id })).ok, true);
  const interruption = second.closed();
  second.close();
  await interruption;

  const lostAck = { conversationId: direct.id, clientMessageId: randomUUID(), content: "Private synthetic content for log checks" };
  first.emit("message:send", lostAck);
  await until(async () => (await one.client.json(directPath + "/messages")).messages.length === 1);
  const repeated = await one.client.json<PublicMessage>(directPath + "/messages", "POST",
    { content: lostAck.content, clientMessageId: lostAck.clientMessageId });
  checkHttpContract("post", "/v1/conversations/{conversationId}/messages", 200, repeated);
  const secondMessage = await one.client.json<PublicMessage>(directPath + "/messages", "POST",
    { content: "Second committed native message", clientMessageId: randomUUID() }, 201);
  assert.ok(BigInt(secondMessage.position) > BigInt(repeated.position));
  const groupMessage = await one.client.json<PublicMessage>(groupPath + "/messages", "POST",
    { content: "Private group message", clientMessageId: randomUUID() }, 201);
  assert.equal(groupMessage.conversationId, group.id);

  const activeId = randomUUID(), pendingId = randomUUID();
  await one.client.json("/calls", "POST", { callId: activeId, conversationId: direct.id, kind: "voice" }, 201);
  await two.client.json(`/calls/${activeId}/accept`, "POST");
  // A DB timestamp ahead of the next API process clock must not hide an interrupted call.
  const skewed = await db.$executeRaw`UPDATE direct_calls SET started_at = clock_timestamp() + interval '1 minute',
    accepted_at = clock_timestamp() + interval '1 minute' WHERE id = ${activeId}::uuid`;
  assert.equal(skewed, 1);
  const four = await register("android");
  const pendingDirect = await three.client.json("/conversations/direct", "POST", { userId: four.client.session!.user.id }, 201);
  await three.client.json("/calls", "POST", { callId: pendingId, conversationId: pendingDirect.id, kind: "video" }, 201);

  const storyUpload = await one.client.request("/stories/media", "POST",
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/1eoAAAAASUVORK5CYII=", "base64"),
    { "Content-Type": "image/png", "X-File-Name": "restart.png", "X-Client-Message-Id": randomUUID() });
  assert.equal(storyUpload.status, 201);
  const story = await storyUpload.json();
  const storyMedia = story.media.downloadPath.replace(/^\/v1/, "");
  assert.equal((await one.client.request(storyMedia)).status, 200);
  await db.$executeRaw`UPDATE stories SET expires_at = clock_timestamp() - interval '10 minutes' WHERE id = ${story.id}::uuid`;
  assert.equal((await one.client.request(storyMedia)).status, 404);
  const beforeRestart = await db.story.findUniqueOrThrow({ where: { id: story.id }, select: { storageKey: true } });
  assert.ok(beforeRestart.storageKey);

  await stop();
  await start();
  for (const method of ["GET", "HEAD"]) {
    const denied = await one.client.request(storyMedia, method, undefined, { Range: "bytes=0-1" });
    assert.equal(denied.status, 404);
  }
  await until(async () => (await two.client.json(`/calls/${activeId}/invitation`)).state === "failed");
  assert.equal((await two.client.json(`/calls/${activeId}`)).endReason, "interrupted");
  assert.deepEqual((await four.client.json("/calls/invitations")).map((call: { callId: string }) => call.callId), [pendingId]);
  assert.equal((await four.client.json(`/calls/${pendingId}/decline`, "POST")).state, "declined");
  const reconnected = await two.client.connect();
  t.after(reconnected.close);
  assert.equal((await reconnected.ack("conversation:join", { conversationId: direct.id })).ok, true);
  const recovered = await two.client.json<MessageSyncPage>(directPath + "/sync?after=" + cursor);
  checkHttpContract("get", "/v1/conversations/{conversationId}/sync", 200, recovered);
  assert.deepEqual(recovered.messages.map(message => message.id), [repeated.id, secondMessage.id]);
  const projection = new MessageProjection();
  for (const message of [...recovered.messages].reverse()) {
    projection.observe(message);
    projection.observe(message);
  }
  assert.deepEqual(projection.ordered().map(message => message.id), [repeated.id, secondMessage.id]);

  await one.client.json(directPath + "/messages/" + repeated.id, "PUT", { content: "Edited later" });
  checkSocketContract("serverEvents", "message:updated", await reconnected.event("message:updated"));
  await two.client.json(directPath + "/messages/" + repeated.id + "/reactions", "POST", { emoji: "👍" });
  await one.client.json(directPath + "/messages/" + secondMessage.id, "DELETE");
  await two.client.json(directPath + "/read", "POST", { messageId: repeated.id });
  const changes = await two.client.json<MessageSyncPage>(directPath + "/sync?after=" + recovered.cursor);
  projection.sync(changes);
  assert.equal(projection.ordered().length, 2); // Shared deletion is a redacted message, retaining its position.
  assert.equal(projection.ordered()[0].content, "Edited later");
  assert.equal(projection.ordered()[0].reactions[0].count, 1);
  assert.ok(projection.ordered()[1].deletedAt);
  assert.equal((await two.client.json(directPath + "/read-cursors"))
    .find((item: { userId: string }) => item.userId === two.client.session!.user.id).lastReadMessageId, repeated.id);

  const media = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/1eoAAAAASUVORK5CYII=", "base64");
  const uploaded = await one.client.request(directPath + "/attachments", "POST", media,
    { "Content-Type": "image/png", "X-File-Name": "fixture.png", "X-Client-Message-Id": randomUUID() });
  assert.equal(uploaded.status, 201);
  const attachment = (await uploaded.json()).attachment;
  const downloaded = await two.client.request(attachment.downloadPath.replace(/^\/v1/, ""));
  assert.equal(downloaded.status, 200);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), media);

  const reconnectAgain = reconnected.closed();
  reconnected.close();
  await reconnectAgain;
  const online = await two.client.connect();
  t.after(online.close);
  await until(async () => (await (await fetch("http://127.0.0.1:" + opsPort + "/metrics")).text())
    .includes("chatapp_socket_reconnect_total 1"));
  assert.equal((await fetch(origin + "/metrics")).status, 404);
  assert.ok(output.includes("requestId"));
  assert.ok(!output.includes(one.client.session!.accessToken));
  assert.ok(!output.includes(lostAck.content));

  const peerDevice = (await two.client.json("/users/me/devices"))[0].id;
  const socketClosed = online.closed();
  await two.client.json("/users/me/devices/" + peerDevice, "DELETE", undefined, 204);
  await socketClosed;
  assert.equal((await two.client.request("/auth/me")).status, 401);
  await three.client.json("/auth/account", "DELETE", { username: three.credentials.username, password }, 204);
  assert.equal((await three.client.request("/auth/me")).status, 401);

  // User budgets are atomic in the shared Redis backend, with separate source and HTTP/socket response contracts.
  for (let i = 0; i < 40; i++) await one.client.json("/users/search?q=na");
  const blockedSearch = await one.client.request("/users/search?q=na");
  assert.equal(blockedSearch.status, 429);
  assert.ok(Number(blockedSearch.headers.get("Retry-After")) > 0);
  const limiter = createAbuseLimits(redis);
  const userId = one.client.session!.user.id;
  while (!(await limiter("user", userId, "message"))) { /* reach the documented budget */ }
  const budgetSocket = await one.client.connect();
  t.after(budgetSocket.close);
  assert.deepEqual(await budgetSocket.ack("message:send", { ...lostAck, clientMessageId: randomUUID() }), { ok: false, error: "rate_limited" });
  for (const action of ["invite", "upload"] as const) {
    for (let i = 0; i < 24; i++) await limiter("user", userId, action);
  }
  assert.equal((await one.client.request(groupPath + "/invites", "POST", {})).status, 429);
  assert.equal((await one.client.request(directPath + "/attachments", "POST", media, {
    "Content-Type": "image/png", "X-File-Name": "limited.png", "X-Client-Message-Id": randomUUID(),
  })).status, 429);
  const otherSockets = [];
  try {
    for (let i = 0; i < 11; i++) otherSockets.push(await one.client.connect());
    await assert.rejects(one.client.connect(), /rate_limited/);
  } finally {
    for (const socket of otherSockets) socket.close();
  }
});

test("session cleanup removes only expired sessions and old unused devices", { timeout: 10_000 }, async t => {
  const db = new PrismaClient({ datasourceUrl: dbUrl });
  const name = "cleanup_" + randomUUID().replaceAll("-", "").slice(0, 16);
  const user = await db.user.create({ data: { username: name, displayName: name } });
  const worker = createSessionCleanup(db, () => {});
  t.after(async () => { await worker.close(); await db.user.delete({ where: { id: user.id } }); await db.$disconnect(); });
  const oldTime = new Date(Date.now() - 31 * 24 * 3600_000);
  const [old, active, recent] = await Promise.all([oldTime, oldTime, new Date()].map(lastSeenAt =>
    db.userDevice.create({ data: { userId: user.id, platform: "android", deviceName: "Synthetic device", lastSeenAt } })));
  const key = () => randomUUID().replaceAll("-", "").repeat(2);
  const expired = await db.userSession.create({ data: { userId: user.id, deviceId: old.id, createdAt: oldTime,
    accessExpiresAt: oldTime, expiresAt: new Date(Date.now() - 1000), accessTokenHash: key(), refreshTokenHash: key() } });
  const live = await db.userSession.create({ data: { userId: user.id, deviceId: active.id,
    accessExpiresAt: new Date(Date.now() + 600_000), expiresAt: new Date(Date.now() + 600_000), accessTokenHash: key(), refreshTokenHash: key() } });
  await worker.sweep();
  assert.equal(await db.userSession.findUnique({ where: { id: expired.id } }), null);
  assert.equal(await db.userDevice.findUnique({ where: { id: old.id } }), null);
  assert.ok(await db.userSession.findUnique({ where: { id: live.id } }));
  assert.ok(await db.userDevice.findUnique({ where: { id: recent.id } }));
});
