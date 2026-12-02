import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { account, backend, control, native, registerNative, web } from "../support/accounts.mjs";
import { openChromium } from "../support/chromium.mjs";

function page(browser) {
  const { send, evaluate, waitFor, key } = browser;
  return {
    send, evaluate, waitFor, key,
    size: (width, mobile = width <= 430) => send("Emulation.setDeviceMetricsOverride",
      { width, height: 840, deviceScaleFactor: 1, mobile }),
    open: hash => send("Page.navigate", { url: web + "/" + hash }),
    click: selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`),
    button: name => evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === ${JSON.stringify(name)}).click()`),
    text: phrase => waitFor(`document.body?.innerText.includes(${JSON.stringify(phrase)})`),
    enter: (selector, value) => evaluate(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      const prototype = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value").set.call(node, ${JSON.stringify(value)});
      node.dispatchEvent(new Event('input', { bubbles: true }));
    })()`),
  };
}

async function login(tab, credentials) {
  await tab.waitFor("!!document.querySelector('.auth-form input[autocomplete=username]')");
  await tab.enter(".auth-form input[autocomplete=username]", credentials.username);
  await tab.enter(".auth-form input[type=password]", credentials.password);
  await tab.click(".auth-submit");
  await tab.waitFor("!!document.querySelector('.messenger')");
}

async function fixture(path, body, token) {
  const response = await native(path, "POST", body, token);
  assert.equal(response.status, 201, path);
  return response.json();
}

const offline = `Object.defineProperty(navigator, 'onLine', { configurable:true, value:false }); window.dispatchEvent(new Event('offline'));`;
const online = `delete navigator.onLine; window.dispatchEvent(new Event('online'));`;
const composer = ".composer textarea";

async function screenshot(name, target) {
  const directory = process.env.WEB_PHASE4_SCREENSHOTS;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await target.evaluate("new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))");
  const { data } = await target.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  await writeFile(join(directory, name + ".png"), Buffer.from(data, "base64"));
}

test("durable drafts and sends recover across actual browser processes and account switches", { timeout: 100_000 }, async t => {
  const credentials = account();
  const owner = await registerNative({ ...credentials, displayName: "Maya Chen" });
  const peerCredentials = account();
  const peer = await registerNative({ ...peerCredentials, displayName: "Rowan Ellis" });
  const direct = await fixture("conversations/direct", { userId: peer.user.id }, owner.accessToken);
  const group = await fixture("conversations/groups", { title: "Trail volunteers", userIds: [peer.user.id] }, owner.accessToken);
  const profile = await mkdtemp(join(tmpdir(), "chatapp-durable-profile-"));
  let browser = await openChromium({ profile });
  t.after(async () => {
    await control({ messageWriteUnavailable: false, loseMessageResponse: false });
    await browser.close();
    await rm(profile, { force: true, recursive: true, maxRetries: 5, retryDelay: 150 });
  });
  let tab = page(browser);
  await tab.size(1440);
  await tab.open("#chat/" + direct.id);
  await login(tab, credentials);
  await tab.waitFor("!!document.querySelector('.composer textarea')");
  await tab.enter(composer, "Bring the river map");
  await tab.open("#chat/" + group.id);
  await tab.waitFor("document.querySelector('.chat-heading h2')?.textContent === 'Trail volunteers'");
  await tab.enter(composer, "Group draft stays separate");
  await tab.send("Page.reload");
  await tab.waitFor("document.querySelector('.composer textarea')?.value === 'Group draft stays separate'");
  await tab.open("#chat/" + direct.id);
  await tab.waitFor("document.querySelector('.composer textarea')?.value === 'Bring the river map'");

  await t.test("queue a failed send without clearing the draft and preserve it after process restart", async () => {
    await tab.evaluate(offline);
    await control({ messageWriteUnavailable: true });
    await tab.click(".send-button");
    await tab.text("Send failed");
    await screenshot("desktop-failed-queued-draft", tab);
    assert.equal(await tab.evaluate("document.querySelector('.composer textarea').value"), "Bring the river map");
    const before = await tab.evaluate(`Object.keys(localStorage).find(key=>key.includes(".send:"))`);
    assert.ok(before);
    await browser.close();
    browser = await openChromium({ profile });
    tab = page(browser);
    await tab.size(1440);
    await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: offline });
    await tab.open("#chat/" + direct.id);
    await tab.waitFor("!!document.querySelector('.messenger, .auth-form')");
    if (await tab.evaluate("!!document.querySelector('.auth-form')")) await login(tab, credentials);
    await tab.waitFor("!!document.querySelector('.composer textarea')");
    const restored = await tab.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(before)}))`);
    assert.equal(restored?.conversationId, direct.id, "the same profile held the queued send after browser restart");
    assert.equal(restored?.status, "failed");
    await tab.text("Send failed");
    assert.equal(await tab.evaluate(`Object.keys(localStorage).find(key=>key.includes(".send:"))`), before);
    await tab.waitFor("document.querySelector('.composer textarea')?.value === 'Bring the river map'");
  });

  await t.test("an interrupted attachment keeps its ID but never persists file bytes", async () => {
    await tab.open("#chat/" + group.id);
    await tab.waitFor("document.querySelector('.chat-heading h2')?.textContent === 'Trail volunteers'");
    await tab.evaluate(offline);
    await control({ messageWriteUnavailable: true });
    await tab.evaluate(`(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([atob('JVBERi0xLjQKJSVFT0YK')], 'interrupted.pdf', { type: 'application/pdf' }));
      const input = document.querySelector('.composer input[type=file]');
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', {bubbles:true}));
    })()`);
    await tab.click('[aria-label="Send attachment"]');
    await tab.text("Attachment send failed");
    const readRecord = `Object.entries(localStorage).find(([key,value])=>key.includes('.send:') && value.includes('interrupted.pdf'))?.[1]`;
    const saved = JSON.parse(await tab.evaluate(readRecord));
    assert.equal(saved.fileName, "interrupted.pdf");
    assert.equal("file" in saved, false);
    await tab.send("Page.reload");
    await tab.text("Attachment unavailable in this tab");
    const recovered = JSON.parse(await tab.evaluate(readRecord));
    assert.equal(recovered.clientMessageId, saved.clientMessageId);
    await tab.button("Dismiss failed send");
    await tab.waitFor("!document.body.innerText.includes('Attachment unavailable in this tab')");
    await control({ messageWriteUnavailable: false });
    await tab.open("#chat/" + direct.id);
    await tab.text("Send failed");
  });

  await t.test("session revocation hides queued content from the next account and same-account login can resume", async () => {
    const credential = await tab.evaluate("fetch('/api/socket-token').then(r=>r.json()).then(value=>value.accessToken)");
    assert.equal((await native("auth/logout", "POST", undefined, credential)).status, 204);
    await control({ messageWriteUnavailable: false });
    await tab.button("Retry send");
    await tab.waitFor("!!document.querySelector('.auth-form')");
    await login(tab, peerCredentials);
    await tab.waitFor("!!document.querySelector('.composer textarea')");
    assert.equal(await tab.evaluate("document.querySelector('.composer textarea').value"), "");
    assert.equal(await tab.evaluate("document.body.innerText.includes('Bring the river map')"), false);
    await tab.evaluate(`fetch('/api/session', { method:'DELETE' }).then(() => window.dispatchEvent(new Event('chatapp:session-rejected')))`);
    await tab.waitFor("!!document.querySelector('.auth-form')");
    await login(tab, credentials);
    await tab.waitFor("document.querySelector('.composer textarea')?.value === 'Bring the river map'");
  });

  await t.test("two tabs recover an uncertain response with one committed message and ordered successors", async () => {
    const before = await control({ messageWriteUnavailable: true });
    await tab.enter(composer, "Bring some spare batteries");
    await tab.click(".send-button");
    await tab.text("Queued");
    await tab.send("Runtime.evaluate", { expression: `window.otherChatTab = window.open(location.href, "phase-four", "popup"); Boolean(window.otherChatTab)`, userGesture: true });
    await tab.waitFor("!!window.otherChatTab?.document?.querySelector('.composer')");
    await tab.evaluate(`Object.defineProperty(window.otherChatTab.navigator, 'onLine', { configurable:true, value:false });
      window.otherChatTab.dispatchEvent(new window.otherChatTab.Event('offline'));`);
    // Let any replay already holding the shared lock finish under the failure fixture.
    await tab.evaluate(`navigator.locks.request(${JSON.stringify("chatapp-outbox:" + owner.user.id)}, () => true)`);
    await tab.waitFor("[...document.querySelectorAll('button')].some(button => button.title === 'Retry send' && !button.disabled)");
    await control({ messageWriteUnavailable: false, loseMessageResponse: true });
    // The first write commits without a response. RC3 must recognize the same ID on retry.
    await tab.button("Retry send");
    for (let i = 0; i < 90 && (await control()).lostResponses === before.lostResponses; i++) await delay(40);
    assert.equal((await control()).lostResponses, before.lostResponses + 1);
    const read = async () => (await (await native(`conversations/${direct.id}/messages`, "GET", undefined, owner.accessToken)).json()).messages;
    await tab.evaluate(online);
    await tab.evaluate(`delete window.otherChatTab.navigator.onLine; window.otherChatTab.dispatchEvent(new window.otherChatTab.Event('online'))`);
    await tab.waitFor("document.querySelector('.message-scroll').innerText.includes('Bring some spare batteries') && !Object.keys(localStorage).some(key=>key.includes('.send:'))");
    const sent = (await read()).filter(message => message.senderId === owner.user.id);
    assert.deepEqual(sent.map(message => message.content), ["Bring the river map", "Bring some spare batteries"]);
    await tab.evaluate("window.otherChatTab.close()");
  });

  await t.test("browser quota exhaustion keeps the current draft editable with a visible warning", async () => {
    await tab.evaluate(`window.originalStorageWrite = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key.startsWith('chatapp.chat.v1.')) throw new DOMException("full", "QuotaExceededError");
        return window.originalStorageWrite.call(this, key, value);
      };`);
    try {
      await tab.enter(composer, "Keep this draft in memory");
      await tab.text("Browser storage is unavailable");
      assert.equal(await tab.evaluate("document.querySelector('.composer textarea').value"), "Keep this draft in memory");
    } finally {
      await tab.evaluate("Storage.prototype.setItem = window.originalStorageWrite");
    }
  });
});

test("group roles, invitations, realtime signals and private media in the browser", { timeout: 105_000 }, async t => {
  const credentials = account(), memberCredentials = account();
  const owner = await registerNative({ ...credentials, displayName: "Maya Chen" });
  const member = await registerNative({ ...memberCredentials, displayName: "Rowan Ellis" });
  const outsider = await registerNative({ ...account(), displayName: "Sofia Patel" });
  const browser = await openChromium();
  const joiningBrowser = await openChromium();
  t.after(async () => { await Promise.all([browser.close(), joiningBrowser.close()]); });
  const tab = page(browser), joining = page(joiningBrowser);
  await tab.size(1440);
  await tab.open("#chats");
  await login(tab, credentials);
  await tab.click('[aria-label="More ways to start a chat"]');
  await tab.button("New group");
  await tab.enter(".group-title-field input", "River walking club");
  await tab.enter('dialog input[aria-label="Search by username"]', outsider.user.username);
  await tab.waitFor("!!document.querySelector('.person-row')");
  await tab.click(".person-row");
  await tab.button("Create group");
  await tab.waitFor("document.querySelector('.chat-heading h2')?.textContent === 'River walking club'");
  const groupId = await tab.evaluate("location.hash.split('/')[1]");

  await t.test("owner creates an invite and the recipient can decline or join using the supported link flow", async () => {
    await tab.click('[aria-label="Conversation details"]');
    await tab.text("Create an invite link");
    await tab.button("Create an invite link");
    await tab.waitFor("!!document.querySelector('.invite-link input')?.value");
    const link = await tab.evaluate("document.querySelector('.invite-link input').value");
    assert.ok(link.startsWith(web + "/#join/"));
    await joining.size(390);
    await joining.open(new URL(link).hash);
    await login(joining, memberCredentials);
    await joining.text("Preview invitation");
    await joining.button("Preview invitation");
    await joining.text("Decline invitation");
    await joining.button("Decline invitation");
    await joining.waitFor("!document.querySelector('dialog[open]')");
    assert.equal(await joining.evaluate("document.querySelectorAll('.conversation-row').length"), 0);
    await joining.open(new URL(link).hash);
    await joining.waitFor("!!document.querySelector('dialog[open] .primary-button')");
    await joining.click("dialog[open] .primary-button");
    await joining.waitFor("document.querySelector('dialog[open] .primary-button')?.textContent === 'Join group'");
    await joining.click("dialog[open] .primary-button");
    await joining.waitFor("document.querySelector('.chat-heading h2')?.textContent === 'River walking club'");
    await tab.key("Escape", 27);
    await tab.waitFor("!document.querySelector('dialog[open]')");
  });

  await t.test("realtime messages, typing, reactions and cursor receipts use the real RC3 contracts", async () => {
    await Promise.all([tab, joining].map(item => item.waitFor("document.querySelector('.chat-connection')?.innerText === 'Connected'")));
    await tab.enter(composer, "Meet at the bridge");
    await joining.text("Maya Chen is typing");
    await tab.click(".send-button");
    await joining.waitFor("Array.from(document.querySelectorAll('.message-bubble p')).some(row => row.textContent === 'Meet at the bridge')");
    await tab.waitFor("!!document.querySelector('.message-check[aria-label=\"Read by 1\"]')");
    await joining.click(".message-menu");
    await joining.click('[aria-label="Thumbs up"]');
    await joining.waitFor("document.querySelector('[aria-label=\"Thumbs up\"]')?.getAttribute('aria-pressed') === 'true'");
    await tab.waitFor("document.querySelector('.message-reactions')?.textContent.includes('👍 1')");
    await joining.key("Escape", 27);
    await joining.waitFor("!document.querySelector('dialog[open]')");
    await screenshot("desktop-group-reaction", tab);
  });

  await t.test("role changes remove stale controls and private files disappear after deletion or removal", async () => {
    await joining.click('[aria-label="Conversation details"]');
    await joining.text("Leave group");
    assert.equal(await joining.evaluate("document.body.innerText.includes('Save group name')"), false);
    const rolePath = `conversations/${groupId}/members/${member.user.id}/role`;
    assert.equal((await native(rolePath, "PATCH", { role: "admin" }, owner.accessToken)).status, 200);
    await joining.text("Save group name");
    assert.equal((await native(rolePath, "PATCH", { role: "member" }, owner.accessToken)).status, 200);
    await joining.waitFor("!document.body.innerText.includes('Save group name') && document.body.innerText.includes('Leave group')");
    await screenshot("mobile-current-member-role", joining);
    await joining.key("Escape", 27);
    await joining.waitFor("!document.querySelector('dialog[open]')");
    const pdf = new Blob([Buffer.from("JVBERi0xLjQKJSVFT0YK", "base64")], { type: "application/pdf" });
    const path = `${backend}/v1/conversations/${groupId}/attachments`;
    async function attach(name) {
      const upload = await fetch(path, { method: "POST", body: pdf, headers: {
        Authorization: "Bearer " + owner.accessToken, "Content-Type": "application/pdf",
        "X-Client-Message-Id": randomUUID(), "X-File-Name": name,
      } });
      assert.equal(upload.status, 201);
      return upload.json();
    }
    const message = await attach("river-map.pdf");
    await joining.waitFor("!!document.querySelector('.attachment-card')");
    await joining.click('[aria-label="Conversation details"]');
    await joining.evaluate("document.querySelector('.shared-media > summary').focus()");
    await joining.key("Enter", 13);
    await joining.waitFor("!!document.querySelector('.shared-media .account-tabs')");
    await joining.button("Files");
    await joining.text("river-map.pdf");
    await joining.button("Check availability");
    await joining.waitFor("!!document.querySelector('.shared-attachment a')");
    await screenshot("mobile-shared-file", joining);
    await tab.size(768, false);
    await tab.click('[aria-label="Conversation details"]');
    await tab.click(".shared-media > summary");
    await tab.waitFor("!!document.querySelector('.shared-media .account-tabs')");
    await tab.button("Files");
    await screenshot("tablet-shared-files", tab);
    const fileUrl = backend + message.attachment.downloadPath;
    assert.equal((await fetch(fileUrl, { headers: { Authorization: "Bearer " + member.accessToken } })).status, 200);
    assert.equal((await native(`conversations/${groupId}/messages/${message.id}`, "DELETE", undefined, owner.accessToken)).status, 200);
    await joining.waitFor("!document.querySelector('.shared-attachment')");
    assert.equal((await fetch(fileUrl, { headers: { Authorization: "Bearer " + member.accessToken } })).status, 404);
    const remaining = await attach("club-notes.pdf");
    const liveFileUrl = backend + remaining.attachment.downloadPath;
    assert.equal((await fetch(liveFileUrl, { headers: { Authorization: "Bearer " + member.accessToken } })).status, 200);
    assert.equal((await native(`conversations/${groupId}/members/${member.user.id}`, "DELETE", undefined, owner.accessToken)).status, 200);
    await joining.waitFor("!document.querySelector('dialog[open]') && !document.body.innerText.includes('River walking club')");
    const rejected = await fetch(liveFileUrl, { headers: { Authorization: "Bearer " + member.accessToken } });
    assert.ok([403, 404].includes(rejected.status));
    assert.equal((await fetch(liveFileUrl, { headers: { Authorization: "Bearer " + owner.accessToken } })).status, 200);
  });
});
