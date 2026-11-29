import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { control, cookieHeader, gateway, native, registerNative, registerWeb, web } from "../support/accounts.mjs";

test("a queued send cannot follow shared browser cookies to another authorized account", async () => {
  const browser = await registerWeb();
  const original = await registerNative();
  const chat = await (await gateway("backend/conversations/direct", "POST", {
    userId: original.user.id,
  }, cookieHeader(browser.cookies))).json();
  assert.ok(chat.id);
  const clientMessageId = randomUUID();
  const send = expectedUser => fetch(web + "/api/backend/conversations/" + chat.id + "/messages", {
    method: "POST", headers: {
      "Content-Type": "application/json", Origin: web, "X-Chatapp-Message-Account": expectedUser, Cookie: cookieHeader(browser.cookies),
    }, body: JSON.stringify({ clientMessageId, content: "belongs to another account" }),
  });
  assert.equal((await send(original.user.id)).status, 409);
  const history = await (await native(`conversations/${chat.id}/messages`, "GET", undefined, original.accessToken)).json();
  assert.equal(history.messages.length, 0);
  await control({ loseMessageResponse: true });
  try {
    assert.equal((await send(browser.user.id)).status, 503);
    assert.equal((await send(browser.user.id)).status, 200);
    assert.equal((await send(browser.user.id)).status, 200);
  } finally {
    await control({ loseMessageResponse: false });
  }
  const replayed = await (await native(`conversations/${chat.id}/messages`, "GET", undefined, original.accessToken)).json();
  assert.deepEqual(replayed.messages.map(message => [message.senderId, message.clientMessageId]), [[browser.user.id, clientMessageId]]);
});
