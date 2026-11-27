import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import type { CallInvitation, DirectCallInvitationView } from "@messaging/contracts";
import { readConnection } from "../src/config/settings.ts";
import { NativeApi } from "../test/helpers/native-client.ts";

if (process.env.CHATAPP_DISPOSABLE_LOAD !== "1") throw new Error("Use an isolated disposable API and database");
const api = process.env.CHATAPP_LOAD_ORIGIN ?? "http://api:4080";
const db = new PrismaClient({ datasourceUrl: readConnection(process.env, "DATABASE_URL") });
const users: string[] = [], chats: string[] = [];
const startMs: number[] = [], ringMs: number[] = [], acceptMs: number[] = [], signalMs: number[] = [];
const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2));
};

async function account() {
  const client = new NativeApi(api);
  client.session = await client.json("/auth/register", "POST", { username: "loadcall_" + randomUUID().slice(0, 8),
    password: "isolated benchmark fixtures only", platform: "desktop", deviceName: "Call benchmark" }, 201);
  users.push(client.session!.user.id);
  return client;
}

async function pair() {
  const one = await account(), two = await account();
  const direct = await one.json<{ id: string }>("/conversations/direct", "POST", { userId: two.session!.user.id }, 201);
  chats.push(direct.id);
  return { one, two, id: direct.id };
}

try {
  const pairs = [];
  for (let i = 0; i < 4; i++) pairs.push(await pair());
  const started = performance.now();
  await Promise.all(pairs.map(async ({ one, two, id }) => {
    const caller = await one.connect(), recipient = await two.connect();
    try {
      for (let i = 0; i < 6; i++) {
        const callId = randomUUID(), path = `/calls/${callId}`, warm = i > 0;
        let time = performance.now();
        const call = await one.json<DirectCallInvitationView>("/calls", "POST", { callId, conversationId: id, kind: "voice" }, 201);
        assert.equal(call.state, "ringing");
        if (warm) startMs.push(performance.now() - time);
        assert.equal((await recipient.event<CallInvitation>("call:incoming")).callId, callId);
        if (warm) ringMs.push(performance.now() - time);
        assert.ok((await caller.ack("call:resume", { callId })).ok);
        time = performance.now();
        assert.ok((await recipient.ack("call:accept", { callId })).ok);
        assert.equal((await caller.event<{ callId: string }>("call:accepted")).callId, callId);
        if (warm) acceptMs.push(performance.now() - time);
        time = performance.now();
        caller.emit("call:signal", { callId, signal: { description: { type: "offer", sdp: "synthetic timing fixture" } } });
        assert.equal((await recipient.event<{ callId: string }>("call:signal")).callId, callId);
        if (warm) signalMs.push(performance.now() - time);
        assert.equal((await one.json<DirectCallInvitationView>(path + "/end", "POST")).state, "ended");
      }
    } finally { caller.close(); recipient.close(); }
  }));
  assert.equal(await db.directCall.count({ where: { conversationId: { in: chats }, endedAt: null } }), 0);
  console.log(JSON.stringify({ pairs: pairs.length, measuredCalls: startMs.length, seconds: (performance.now() - started) / 1000,
    ...Object.fromEntries(Object.entries({ startMs, ringMs, acceptMs, signalMs }).map(([key, values]) =>
      [key, { p50: percentile(values, .5), p95: percentile(values, .95) }])), openCallsAfterEnd: 0 }));
} finally {
  await db.conversation.deleteMany({ where: { id: { in: chats } } });
  await db.user.deleteMany({ where: { id: { in: users } } });
  await db.$disconnect();
}
