import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { control, cookieHeader, gateway, native, registerNative, registerWeb } from "../support/accounts.mjs";

test("RC3 dependency failure propagates 503 and the same cookie recovers", async () => {
  const { user, cookies } = await registerWeb();
  const cookie = cookieHeader(cookies);
  await control({ authUnavailable: true });
  try {
    const failed = await gateway("session", "GET", undefined, cookie);
    assert.equal(failed.status, 503);
    assert.equal(failed.headers.get("Retry-After"), "3");
    assert.equal(failed.headers.get("X-Request-Id"), "web-fixture");
    assert.deepEqual(failed.headers.getSetCookie(), []);
    assert.equal((await gateway("socket-token", "GET", undefined, cookie)).status, 503);
  } finally {
    await control({ authUnavailable: false });
  }
  assert.equal((await (await gateway("session", "GET", undefined, cookie)).json()).id, user.id);
});

test("concurrent expired-cookie requests perform one RC3 rotation and revoked sessions return 401", async () => {
  const { user, cookies } = await registerWeb();
  // Warm the catch-all dev route so compilation does not serialize this concurrency fixture.
  assert.equal((await gateway("backend/users/me", "GET", undefined, cookieHeader(cookies))).status, 200);
  const cookie = cookieHeader({ chat_refresh: cookies.chat_refresh });
  const before = await control({ delayRefresh: true });
  try {
    const results = await Promise.all([
      gateway("session", "GET", undefined, cookie),
      gateway("socket-token", "GET", undefined, cookie),
      gateway("backend/users/me", "GET", undefined, cookie),
    ]);
    assert.deepEqual(results.map(res => res.status), [200, 200, 200]);
    assert.equal((await control()).refreshes - before.refreshes, 1);
    assert.equal((await results[0].json()).id, user.id);
    const { accessToken } = await results[1].json();
    assert.equal((await native("auth/logout", "POST", undefined, accessToken)).status, 204);
    const rotated = Object.fromEntries(results[1].headers.getSetCookie().map(line => line.split(";", 1)[0].split("=")));
    assert.equal((await gateway("session", "GET", undefined, cookieHeader(rotated))).status, 401);
  } finally {
    await control({ delayRefresh: false });
  }
});

test("refresh endpoint outage leaves an expired browser cookie recoverable", async () => {
  const { user, cookies } = await registerWeb();
  const cookie = cookieHeader({ chat_refresh: cookies.chat_refresh });
  await control({ refreshUnavailable: true });
  try {
    const unavailable = await gateway("session", "GET", undefined, cookie);
    assert.equal(unavailable.status, 503);
    assert.deepEqual(unavailable.headers.getSetCookie(), []);
  } finally {
    await control({ refreshUnavailable: false });
  }
  const recovered = await gateway("session", "GET", undefined, cookie);
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).id, user.id);
  assert.equal(recovered.headers.getSetCookie().length, 3);
});

test("a lost response after RC3 commits can be retried without creating a second message", async () => {
  const { cookies } = await registerWeb();
  const peer = await registerNative();
  const cookie = cookieHeader(cookies);
  const chat = await gateway("backend/conversations/direct", "POST", { userId: peer.user.id }, cookie);
  assert.equal(chat.status, 201);
  const path = "backend/conversations/" + (await chat.json()).id + "/messages";
  const input = { clientMessageId: randomUUID(), content: "Durable retry fixture" };
  const before = await control({ loseMessageResponse: true });
  assert.equal((await gateway(path, "POST", input, cookie)).status, 503);
  assert.equal((await control()).lostResponses - before.lostResponses, 1);
  const retry = await gateway(path, "POST", input, cookie);
  assert.equal(retry.status, 200);
  const message = await retry.json();
  const history = await (await gateway(path, "GET", undefined, cookie)).json();
  assert.deepEqual(history.messages.map(message => message.clientMessageId), [input.clientMessageId]);
  assert.equal(message.id, history.messages[0].id);
});
