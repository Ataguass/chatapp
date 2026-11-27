import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { PrismaClient } from "@prisma/client";
import { readConnection } from "../../src/config/settings.ts";
import { createAuthService } from "../../src/modules/auth/service.ts";
import { createConversationService } from "../../src/modules/conversations/service.ts";
import { createMessageService } from "../../src/modules/messages/service.ts";
import { createNotificationService } from "../../src/modules/notifications/service.ts";
import { createDeviceService } from "../../src/modules/users/devices.ts";
import { createPushWorker, enqueueMessagePush } from "../../src/modules/notifications/worker.ts";
import { createCallLifecycle } from "../../src/modules/calls/lifecycle.ts";
import { createCallPushWorker, enqueueCallPush } from "../../src/modules/calls/push.ts";

const url = readConnection(process.env, "DATABASE_URL");

async function fixture(t: TestContext) {
  const db = new PrismaClient({ datasourceUrl: url });
  const auth = createAuthService(db);
  const actors: string[] = [], chats: string[] = [];
  const notification = createNotificationService(db, {}, () => {});
  const conversations = createConversationService(db);
  const messages = createMessageService(db, enqueueMessagePush);

  t.after(async () => {
    await db.message.deleteMany({ where: { conversationId: { in: chats } } });
    await db.conversation.deleteMany({ where: { id: { in: chats } } });
    await db.user.deleteMany({ where: { id: { in: actors } } });
    await db.$disconnect();
  });

  async function actor() {
    const username = "push_" + randomUUID().replaceAll("-", "").slice(0, 17);
    const details = { username, password: "synthetic push integration password", deviceName: "Push fixture",
      platform: "android" as const, installationId: randomUUID() };
    const session = await auth.register({ ...details, displayName: "Push fixture" });
    actors.push(session.user.id);
    return { session, details, context: await auth.authenticate(session.accessToken) };
  }

  return { db, auth, actor, conversations, messages, notification, chats };
}

test("a crashed worker leaves recoverable leases and each active installation is dispatched once after reclaim", { timeout: 20_000 }, async t => {
  const { db, auth, actor, conversations, messages, notification, chats } = await fixture(t);
  const sender = await actor(), peer = await actor();
  const second = await auth.login({ ...peer.details, installationId: randomUUID() });
  const firstToken = randomUUID(), secondToken = randomUUID();
  await notification.register(peer.context, firstToken);
  await notification.register(await auth.authenticate(second.accessToken), secondToken);
  const { conversation } = await conversations.openDirect(sender.session.user.id, { userId: peer.session.user.id });
  chats.push(conversation.id);
  const sent = await messages.send(conversation.id, sender.session.user.id, { clientMessageId: randomUUID(), content: "Private fixture" });
  assert.equal(await db.messagePushJob.count({ where: { messageId: sent.message.id } }), 2);
  // Force the fixtures due independently of host or database wall-clock corrections.
  await db.messagePushJob.updateMany({ where: { messageId: sent.message.id }, data: { availableAt: new Date(0) } });

  // This child claims jobs with a transport that stalls before returning a provider result.
  const script = "import { PrismaClient } from '@prisma/client';" +
    "import { createPushWorker } from './src/modules/notifications/worker.ts';" +
    "const db=new PrismaClient();" +
    "const worker=createPushWorker(db,()=>new Promise(()=>{}),()=>{});" +
    "setInterval(()=>{},1000); await worker.sweep();";
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, DATABASE_URL: url }, stdio: "ignore",
  });
  const exit = once(child, "exit");
  let leased = 0;
  try {
    for (let tries = 0; tries < 100 && leased !== 2; tries++) {
      leased = await db.messagePushJob.count({ where: { messageId: sent.message.id, leaseId: { not: null } } });
      if (leased !== 2) await pause(30);
    }
    assert.equal(leased, 2);
  } finally {
    child.kill("SIGKILL");
    await exit;
  }

  const calls: string[] = [];
  const send = async (token: string, data: Record<string, string>) => {
    calls.push(token);
    assert.deepEqual(data, { type: "message", conversationId: conversation.id, messageId: sent.message.id });
    return { status: token === firstToken ? "invalid" : "sent" } as const;
  };
  const one = createPushWorker(db, send, () => {}), two = createPushWorker(db, send, () => {});
  try {
    await one.sweep();
    assert.deepEqual(calls, []);
    // Move the persisted lease to its expiry rather than waiting sixty seconds.
    await db.messagePushJob.updateMany({ where: { messageId: sent.message.id }, data: { availableAt: new Date(0) } });
    await Promise.all([one.sweep(), two.sweep()]);
    assert.deepEqual(calls.sort(), [firstToken, secondToken].sort());
    assert.equal(await db.messagePushJob.count({ where: { messageId: sent.message.id } }), 0);
    assert.equal(await db.pushToken.count({ where: { token: firstToken } }), 0);
    assert.equal(await db.pushToken.count({ where: { token: secondToken } }), 1);
  } finally { await Promise.all([one.close(), two.close()]); }
});

test("queued push skips removed group members and revoked device installations", async t => {
  const { db, actor, conversations, messages, notification, chats } = await fixture(t);
  const sender = await actor(), removed = await actor(), revoked = await actor();
  const group = await conversations.createGroup(sender.session.user.id, "Synthetic push group",
    [removed.session.user.id, revoked.session.user.id]);
  chats.push(group.id);
  await notification.register(removed.context, randomUUID());
  await notification.register(revoked.context, randomUUID());
  const result = await messages.send(group.id, sender.session.user.id, { clientMessageId: randomUUID(), content: "Private fixture" });
  assert.equal(await db.messagePushJob.count({ where: { messageId: result.message.id } }), 2);
  await conversations.removeMember(group.id, sender.session.user.id, removed.session.user.id);
  await createDeviceService(db).revoke(revoked.context, revoked.context.deviceId);
  let calls = 0;
  const worker = createPushWorker(db, async () => { calls++; return { status: "sent" }; }, () => {});
  try {
    await worker.sweep();
    assert.equal(calls, 0);
    assert.equal(await db.messagePushJob.count({ where: { messageId: result.message.id } }), 0);
  } finally { await worker.close(); }
});

test("a restarted call worker reclaims only expired leases for the original eligible installations", { timeout: 15_000 }, async t => {
  const { db, auth, actor, conversations, messages, notification, chats } = await fixture(t);
  const caller = await actor(), recipient = await actor();
  const second = await auth.login({ ...recipient.details, installationId: randomUUID() });
  const tokens = [randomUUID(), randomUUID()];
  await notification.register(recipient.context, tokens[0]);
  await notification.register(await auth.authenticate(second.accessToken), tokens[1]);
  const { conversation } = await conversations.openDirect(caller.session.user.id, { userId: recipient.session.user.id });
  chats.push(conversation.id);
  const lifecycle = createCallLifecycle(db, messages, () => {}, enqueueCallPush);
  const callId = randomUUID();
  await lifecycle.start(caller.context, { callId, conversationId: conversation.id, kind: "voice" });
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    "import { PrismaClient } from '@prisma/client'; import { createCallPushWorker } from './src/modules/calls/push.ts';" +
    "const worker=createCallPushWorker(new PrismaClient(),()=>new Promise(()=>{}),()=>false,()=>{});" +
    "setInterval(()=>{},1000); await worker.sweep();"], { env: { ...process.env, DATABASE_URL: url }, stdio: "ignore" });
  const exit = once(child, "exit");
  try {
    let count = 0;
    for (let attempt = 0; attempt < 100 && count !== 2; attempt++) {
      count = await db.callPushJob.count({ where: { callId, leaseId: { not: null } } });
      if (count !== 2) await pause(25);
    }
    assert.equal(count, 2);
  } finally { child.kill("SIGKILL"); await exit; }

  const received: string[] = [];
  const worker = createCallPushWorker(db, async (token, data) => {
    assert.deepEqual(data, { type: "incoming_call", callId });
    received.push(token);
    return { status: "sent" };
  }, () => false, () => {});
  try {
    await worker.sweep();
    assert.deepEqual(received, []);
    await db.callPushJob.updateMany({ where: { callId }, data: { availableAt: new Date(0) } });
    await worker.sweep();
    assert.deepEqual(received.sort(), tokens.sort());
    assert.equal(await db.callPushJob.count({ where: { callId } }), 0);
  } finally { await worker.close(); }
});
