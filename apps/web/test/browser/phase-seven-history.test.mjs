import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { account, backend, native, registerNative, web } from "../support/accounts.mjs";
import { openChromium } from "../support/chromium.mjs";

test("loading three RC3 history pages preserves the viewport anchor and message order", { timeout: 90_000 }, async t => {
  const credentials = account();
  const owner = await registerNative({ ...credentials, displayName: "Morgan Shah" });
  const peer = await registerNative({ ...account(), displayName: "Elliot Rivera" });
  const result = await native("conversations/direct", "POST", { userId: peer.user.id }, owner.accessToken);
  assert.equal(result.status, 201);
  const { id } = await result.json();
  for (let position = 1; position <= 105; position++) {
    const token = position % 2 ? owner.accessToken : peer.accessToken;
    const caption = "Trail log entry " + position;
    const message = position === 25 ?
      await fetch(backend + "/v1/conversations/" + id + "/attachments", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "image/png", "X-File-Name": "trail-marker.png",
          "X-Client-Message-Id": randomUUID(), "X-Message-Text": caption },
        body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=", "base64"),
      }) :
      await native("conversations/" + id + "/messages", "POST", {
        content: (position % 13 === 0 ? "Keep the river on your left until the next junction. ".repeat(10) : "") + caption,
        clientMessageId: randomUUID(),
      }, token);
    assert.equal(message.status, 201, "seed message position " + position);
  }

  const browser = await openChromium();
  t.after(() => browser.close());
  const { send, evaluate, waitFor } = browser;
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: web + "/#chat/" + id });
  await waitFor("!!document.querySelector('.auth-form')");
  for (const [selector, value] of [["[autocomplete=username]", credentials.username], ["[type=password]", credentials.password]]) {
    await evaluate("(() => {const input=document.querySelector('.auth-form input" + selector + "');" +
      "Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input," + JSON.stringify(value) +
      ");input.dispatchEvent(new Event('input',{bubbles:true}));})()");
  }
  await evaluate("document.querySelector('.auth-submit').click()");
  await waitFor("document.querySelector('.chat-connection .is-online') && document.querySelectorAll('.message-line').length === 50");
  const older = "[...document.querySelectorAll('.message-scroll button')].find(button => button.textContent === 'Load earlier messages')";
  await evaluate("document.querySelector('.message-scroll').scrollTop = 460");
  await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const anchor = await evaluate(String.raw`(() => {
    const scroller = document.querySelector(".message-scroll");
    const bounds = scroller.getBoundingClientRect();
    const row = [...scroller.querySelectorAll(".message-line")].find(element => element.getBoundingClientRect().top >= bounds.top);
    window.historyFixtureAnchor = row.querySelector(".message-menu");
    window.historyFixtureAnchor.focus({ preventScroll: true });
    return { text: row.querySelector(".message-bubble p").textContent, offset: row.getBoundingClientRect().top - bounds.top };
  })()`);
  await evaluate(older + ".click()");
  await waitFor("document.querySelectorAll('.message-line').length === 100");
  const used = await evaluate("(" + function (text) {
    const scroller = document.querySelector(".message-scroll");
    const item = [...scroller.querySelectorAll(".message-line")].find(element => element.querySelector(".message-bubble p").textContent === text);
    return item.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  }.toString() + ")(" + JSON.stringify(anchor.text) + ")");
  assert.ok(Math.abs(used - anchor.offset) < 2, "prepending a page keeps the same row within two pixels");
  assert.equal(await evaluate("document.activeElement === window.historyFixtureAnchor"), true,
    "the original message action control keeps keyboard focus");
  assert.equal(await evaluate("!!document.querySelector('[aria-label=\"View trail-marker.png\"]')"), true);

  await waitFor("!!" + older);
  await evaluate(older + ".click()");
  await waitFor("document.querySelectorAll('.message-line').length === 105");
  assert.equal(await evaluate("!!" + older), false);
  const positions = await evaluate("[...document.querySelectorAll('.message-line .message-bubble p')].map(row => Number(row.textContent.split(' ').at(-1)))");
  assert.deepEqual(positions, Array.from({ length: 105 }, (_, i) => i + 1));
});
