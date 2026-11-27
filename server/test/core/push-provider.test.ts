import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { PrismaClient } from "@prisma/client";
import { createNotificationService } from "../../src/modules/notifications/service.ts";
import { requireSeparateFirebasePrincipals } from "../../src/infrastructure/firebase-credentials.ts";

const directory = mkdtempSync(join(tmpdir(), "chatapp-push-test-"));
const accountFile = join(directory, "account.json");
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
writeFileSync(accountFile, JSON.stringify({ project_id: "chatapp-test", client_email: "sender@example.test",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }));
after(() => rmSync(directory, { recursive: true, force: true }));

const db = {} as PrismaClient;
const response = (status: number, code?: string, retryAfter?: string) => Response.json(
  code ? { error: { details: [{ errorCode: code }] } } : {},
  { status, headers: retryAfter ? { "Retry-After": retryAfter } : undefined });

function provider(outcomes: Response[], oauthStatus = 200, enabled = true) {
  let tokens = 0;
  const requests: RequestInit[] = [];
  const logs: string[] = [];
  const service = createNotificationService(db, { enabled, projectId: "chatapp-test", serviceAccountFile: accountFile },
    name => logs.push(name), async (url, init) => {
      if (String(url).includes("oauth2.googleapis.com")) {
        tokens++;
        return Response.json({ access_token: `synthetic-${tokens}`, expires_in: 3600 }, { status: oauthStatus });
      }
      requests.push(init!);
      const outcome = outcomes.shift();
      assert.ok(outcome, "Unexpected provider request");
      return outcome;
    });
  const expiresAt = Date.now() + 45_000;
  return { service, requests, logs, expiresAt, tokens: () => tokens,
    send: () => service.send("synthetic-device-token", { type: "message" }, new AbortController().signal, expiresAt) };
}

test("FCM refreshes a rejected sender bearer once and sends bounded Android, Apple and web lifetimes", async () => {
  const client = provider([response(401), response(200)]);
  assert.deepEqual(await client.send(), { status: "sent" });
  assert.equal(client.tokens(), 2);
  assert.deepEqual(client.requests.map(item => new Headers(item.headers).get("Authorization")),
    ["Bearer synthetic-1", "Bearer synthetic-2"]);
  const { message } = JSON.parse(String(client.requests[1].body));
  assert.ok(Number.parseInt(message.android.ttl) <= 45);
  assert.equal(message.webpush.headers.TTL + "s", message.android.ttl);
  assert.equal(message.apns.headers["apns-expiration"], String(Math.floor(client.expiresAt / 1_000)));
});

test("FCM classifies permission, repeated authentication and third-party credential failures as retryable credentials", async () => {
  for (const [outcomes, expectedTokens] of [
    [[response(401), response(401)], 2],
    [[response(401, "THIRD_PARTY_AUTH_ERROR")], 1],
    [[response(403, "SENDER_ID_MISMATCH")], 1],
    [[response(403)], 1],
  ] as const) {
    const client = provider([...outcomes]);
    assert.equal((await client.send()).status, "credential");
    assert.equal(client.tokens(), expectedTokens);
    assert.deepEqual(client.logs, ["push.credentials_unavailable"]);
  }
  const rejected = provider([], 400);
  assert.equal((await rejected.send()).status, "credential");
  assert.equal(rejected.requests.length, 0);
});

test("FCM retries 429 and 5xx, removes only confirmed unregistered tokens and drops expired work before HTTP", async () => {
  const client = provider([response(429, undefined, "120"), response(503), response(404, "UNREGISTERED"), response(400)]);
  assert.deepEqual(await client.send(), { status: "retry", delayMs: 120_000 });
  assert.deepEqual(await client.send(), { status: "retry", delayMs: 60_000 });
  assert.equal((await client.send()).status, "invalid");
  assert.equal((await client.send()).status, "permanent");
  assert.equal((await client.service.send("test", {}, new AbortController().signal, Date.now() - 1)).status, "permanent");
  assert.equal(client.requests.length, 4);
});

test("configured FCM credentials do not enable provider traffic by default", async () => {
  const client = provider([], 200, false);
  assert.equal(client.service.enabled, false);
  assert.equal((await client.send()).status, "permanent");
  assert.equal(client.tokens(), 0);
});

test("concurrent FCM sends share an OAuth bearer and replacement IDs without forwarding private data", async () => {
  const client = provider([response(200), response(200), response(408)]);
  const messageId = randomUUID(), conversationId = randomUUID();
  const send = () => client.service.send("synthetic-device-token", { type: "message", messageId, conversationId,
    content: "private fixture text", name: "private fixture author" }, new AbortController().signal, client.expiresAt);
  assert.deepEqual(await Promise.all([send(), send()]), [{ status: "sent" }, { status: "sent" }]);
  assert.equal(client.tokens(), 1);
  assert.equal((await send()).status, "retry");
  for (const request of client.requests) {
    const { message } = JSON.parse(String(request.body));
    assert.deepEqual(message.data, { type: "message", conversationId, messageId });
    assert.equal(message.android.notification.tag, messageId);
    assert.equal(message.webpush.notification.tag, messageId);
    assert.equal(message.notification.body, "Open Chatapp to view your message");
  }
});

test("Firebase credential isolation compares principals even if their files are different", () => {
  const copy = join(directory, "copy.json"), viewer = join(directory, "viewer.json");
  writeFileSync(copy, JSON.stringify({ client_email: "Sender@example.test" }));
  writeFileSync(viewer, JSON.stringify({ client_email: "identity@example.test" }));
  assert.throws(() => requireSeparateFirebasePrincipals(copy, accountFile), /different service accounts/);
  assert.doesNotThrow(() => requireSeparateFirebasePrincipals(viewer, accountFile));
});

test("incoming call FCM is an expiring data-only wake-up and exposes no caller information", async () => {
  const client = provider([response(200), response(200)]);
  const callId = randomUUID();
  for (const type of ["incoming_call", "missed_call"]) await client.service.send("synthetic-device-token", {
    type, callId, senderName: "Private fixture", conversationId: randomUUID(), kind: "video",
  }, new AbortController().signal, client.expiresAt);
  const [incoming, missed] = client.requests.map(request => JSON.parse(String(request.body)).message);
  assert.deepEqual(incoming.data, { type: "incoming_call", callId });
  assert.equal(incoming.notification, undefined);
  assert.equal(incoming.android.notification, undefined);
  assert.ok(Number.parseInt(incoming.android.ttl) <= 45);
  assert.deepEqual(missed.data, { type: "missed_call", callId });
  assert.equal(missed.android.notification.tag, callId);
  assert.equal(missed.notification.title, "Missed call");
});
