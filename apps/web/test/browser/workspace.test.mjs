import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { openChromium } from "../support/chromium.mjs";
import { account, control, native, registerNative, web } from "../support/accounts.mjs";

test("RC3 browser workspace reliability", { timeout: 125_000 }, async t => {
  const credentials = account();
  const owner = await registerNative(credentials);
  const alice = await registerNative();
  const bob = await registerNative();
  const [first, second] = await Promise.all([alice, bob].map(async peer => {
    const response = await native("conversations/direct", "POST", { userId: peer.user.id }, owner.accessToken);
    assert.equal(response.status, 201);
    return response.json();
  }));
  const browser = await openChromium();
  const { send, evaluate, waitFor, key } = browser;
  let socketTokens = 0;
  t.after(async () => {
    try {
      await control({ authUnavailable: false, historyUnavailable: false, loseMessageResponse: false });
    } finally {
      await browser.close();
    }
  });
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  browser.on("Fetch.requestPaused", async ({ requestId, request }) => {
    try {
      if (++socketTokens === 1) {
        await send("Fetch.fulfillRequest", { requestId, responseCode: 503,
          responseHeaders: [{ name: "Content-Type", value: "application/json" }, { name: "Retry-After", value: "1" }],
          body: Buffer.from('{"error":"temporarily_unavailable"}').toString("base64") });
      } else if (request.url.startsWith(web + "/")) await send("Fetch.continueRequest", { requestId });
    } catch { /* The test closes the browser after the assertions. */ }
  });
  await send("Fetch.enable", { patterns: [{ urlPattern: web + "/api/socket-token", requestStage: "Request" }] });
  await send("Page.navigate", { url: web + "/#chat/" + first.id });
  await waitFor("!!document.querySelector('.auth-form input[autocomplete=username]')");
  const enter = (selector, value) => evaluate(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)});
    const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value").set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  const click = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const clickButton = (name) => evaluate(`Array.from(document.querySelectorAll("button")).find(b => b.textContent.trim() === ${JSON.stringify(name)}).click()`);
  const bodyContains = (value) => waitFor(`document.body.innerText.includes(${JSON.stringify(value)})`);
  const openChat = (peer) => evaluate(`Array.from(document.querySelectorAll(".conversation-row")).find(row =>
    row.textContent.includes(${JSON.stringify(peer.user.displayName)})).click()`);
  await enter(".auth-form input[autocomplete=username]", credentials.username);
  await enter(".auth-form input[type=password]", credentials.password);
  await click(".auth-submit");
  await waitFor("!!document.querySelector('.messenger')");

  await t.test("initial Socket.IO token failure recovers to a real connected RC3 socket", async () => {
    await waitFor("document.querySelector('.chat-connection')?.innerText === 'Connected'");
    assert.ok(socketTokens >= 2);
    await bodyContains("No messages yet");
  });

  await t.test("unsent drafts stay with their original chat", async () => {
    const selector = ".composer textarea";
    await enter(selector, "Unsent browser draft");
    await waitFor("!document.querySelector('.send-button').disabled");
    await openChat(bob);
    await waitFor(`document.querySelector(".chat-heading h2")?.innerText === ${JSON.stringify(bob.user.displayName)}`);
    assert.equal(await evaluate("document.querySelector('.composer textarea').value"), "");
    await openChat(alice);
    await waitFor("document.querySelector('.composer textarea')?.value === 'Unsent browser draft'");
  });

  await t.test("failed send retries the actual committed RC3 message without a duplicate", async () => {
    await evaluate(`Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
      window.dispatchEvent(new Event("offline"))`);
    await bodyContains("Offline");
    await control({ loseMessageResponse: true });
    await enter(".composer textarea", "Browser uncertain send");
    await click(".send-button");
    await bodyContains("Send failed");
    await clickButton("Retry send");
    await waitFor("document.querySelector('.message-check[aria-label=Sent]') !== null");
    const history = await (await native("conversations/" + first.id + "/messages", "GET", undefined, owner.accessToken)).json();
    assert.equal(history.messages.filter(item => item.content === "Browser uncertain send").length, 1);
  });

  await t.test("offline realtime reconnect replays a message from the actual RC3 cursor", async () => {
    const response = await native("conversations/" + first.id + "/messages", "POST",
      { clientMessageId: randomUUID(), content: "While the web socket was away" }, alice.accessToken);
    assert.equal(response.status, 201);
    assert.equal(await evaluate("document.body.innerText.includes('While the web socket was away')"), false);
    await evaluate(`delete navigator.onLine; window.dispatchEvent(new Event("online"))`);
    await bodyContains("While the web socket was away");
    await waitFor("document.querySelector('.chat-connection').innerText === 'Connected'");
    const live = await native("conversations/" + first.id + "/messages", "POST",
      { clientMessageId: randomUUID(), content: "Live after subscription recovery" }, alice.accessToken);
    assert.equal(live.status, 201);
    await bodyContains("Live after subscription recovery");
  });

  await t.test("history outage preserves loaded messages and has an inline recovery action", async () => {
    await control({ historyUnavailable: true });
    await openChat(alice);
    await bodyContains("Message history is temporarily unavailable.");
    await bodyContains("While the web socket was away");
    await control({ historyUnavailable: false });
    await clickButton("Retry messages");
    await waitFor("!document.querySelector('.history-feedback')");
  });

  await t.test("temporary session failure keeps the signed-in workspace and can recover", async () => {
    await control({ authUnavailable: true });
    await evaluate("window.dispatchEvent(new Event('chatapp:session-rejected'))");
    await bodyContains("Session check unavailable");
    assert.equal(await evaluate("!!document.querySelector('.messenger')"), true);
    await control({ authUnavailable: false });
    await clickButton("Retry session");
    await waitFor("document.querySelector('.chat-connection').innerText === 'Connected'");
  });

  await t.test("keyboard opens a dialog and Escape restores focus", async () => {
    const opener = '[aria-label="Conversation details"]';
    await evaluate(`document.querySelector(${JSON.stringify(opener)}).focus()`);
    assert.equal(await evaluate(`document.activeElement.matches(${JSON.stringify(opener)})`), true);
    await key("Enter", 13);
    await waitFor("!!document.querySelector('dialog[open]')");
    await key("Tab", 9);
    assert.equal(await evaluate("document.querySelector('dialog[open]').contains(document.activeElement)"), true);
    await key("Escape", 27);
    await waitFor(`!document.querySelector("dialog[open]") && document.activeElement.matches(${JSON.stringify(opener)})`);
  });

  await t.test("connection status is visible across desktop, tablet and phone widths", async () => {
    for (const width of [1440, 768, 390, 320]) {
      await send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: width <= 390 });
      assert.equal(await evaluate(`(() => {
        const status = document.querySelector(".chat-connection [role=status]"), box = status.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && box.right <= innerWidth &&
          document.documentElement.scrollWidth === innerWidth && status.innerText === "Connected";
      })()`), true, width + " CSS px");
    }
  });
});
