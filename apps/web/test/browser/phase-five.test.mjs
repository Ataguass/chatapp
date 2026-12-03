import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { updateFixture } from "../support/disposable-rc3.mjs";
import { account, backend, control, native, registerNative, web } from "../support/accounts.mjs";
import { openChromium } from "../support/chromium.mjs";

const fixtureDir = process.env.WEB_PHASE5_SCREENSHOTS;
const photo = process.env.WEB_PHASE5_IMAGE ? await readFile(process.env.WEB_PHASE5_IMAGE) :
  Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXm8AAAAASUVORK5CYII=", "base64");
const video = process.env.WEB_PHASE5_VIDEO ? await readFile(process.env.WEB_PHASE5_VIDEO) : null;
const pdf = Buffer.from("JVBERi0xLjQKJSVFT0YK", "base64");

function page(browser) {
  const { send, evaluate, waitFor, key } = browser;
  const findButton = label => `[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)} && b.offsetWidth)`;
  return {
    send, evaluate, waitFor, key,
    size: (width, height = 860) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width <= 430 }),
    theme: (value, reduced = true) => send("Emulation.setEmulatedMedia", { features: [
      { name: "prefers-color-scheme", value }, { name: "prefers-reduced-motion", value: reduced ? "reduce" : "no-preference" },
    ] }),
    open: hash => send("Page.navigate", { url: web + "/" + hash }),
    click: async selector => {
      await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`);
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    },
    button: async label => {
      await waitFor(`!!${findButton(label)}`);
      await evaluate(findButton(label) + ".click()");
    },
    text: value => waitFor(`document.body?.innerText.includes(${JSON.stringify(value)})`),
    enter: (selector, value) => evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles:true }));
    })()`),
    file: async (selector, name, type, data) => {
      // Chunks keep each CDP message comfortably below the WebSocket payload limit.
      const encoded = data.toString("base64");
      await evaluate("window.phaseFiveFile = []");
      for (let i = 0; i < encoded.length; i += 200_000) {
        await evaluate(`window.phaseFiveFile.push(Uint8Array.from(atob(${JSON.stringify(encoded.slice(i, i + 200_000))}), c=>c.charCodeAt(0)))`);
      }
      await evaluate(`(() => {
        const transfer = new DataTransfer();
        transfer.items.add(new File(window.phaseFiveFile, ${JSON.stringify(name)}, { type:${JSON.stringify(type)} }));
        delete window.phaseFiveFile;
        const input = document.querySelector(${JSON.stringify(selector)});
        input.files = transfer.files;
        input.dispatchEvent(new Event('change', {bubbles:true}));
      })()`);
    },
  };
}

async function capture(target, name) {
  if (!fixtureDir) return;
  await mkdir(fixtureDir, { recursive: true });
  await target.evaluate(`(async () => {
    const visible = [...document.querySelectorAll("img")].filter(img =>
      img.getBoundingClientRect().bottom > 0 && img.getBoundingClientRect().top < innerHeight && img.getBoundingClientRect().width);
    await Promise.race([Promise.allSettled(visible.map(img => img.decode())), new Promise(resolve => setTimeout(resolve, 3000))]);
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  })()`);
  const { data } = await target.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  await writeFile(join(fixtureDir, name + ".png"), Buffer.from(data, "base64"));
}

async function login(target, credentials) {
  await target.waitFor("!!document.querySelector('.auth-form')");
  await target.enter(".auth-form input[autocomplete=username]", credentials.username);
  await target.enter(".auth-form input[type=password]", credentials.password);
  await target.click(".auth-submit");
  await target.waitFor("!!document.querySelector('.messenger')");
}

async function create(path, body, actor) {
  const response = await native(path, "POST", body, actor.accessToken);
  assert.equal(response.status, 201, path);
  return response.json();
}

async function attach(conversation, actor, name, type, bytes) {
  const response = await fetch(`${backend}/v1/conversations/${conversation.id}/attachments`, { method: "POST",
    headers: { Authorization: "Bearer " + actor.accessToken, "Content-Type": type, "X-File-Name": name,
      "X-Client-Message-Id": randomUUID() }, body: bytes });
  assert.equal(response.status, 201, name);
  return response.json();
}

const composer = ".composer textarea";

test("Phase 5 responsive design, media and stories on a disposable RC3 backend", { timeout: 175_000 }, async t => {
  const ownerLogin = account(), peerLogin = account();
  const owner = await registerNative({ ...ownerLogin, displayName: "Maya Chen" });
  const peer = await registerNative({ ...peerLogin, displayName: "Rowan Ellis" });
  const outsider = await registerNative({ ...account(), displayName: "Sofia Patel" });
  const group = await create("conversations/groups", { title: "Weekend walking club", userIds: [peer.user.id, outsider.user.id] }, owner);
  const direct = await create("conversations/direct", { userId: peer.user.id }, owner);
  const note = await create("stories", { clientId: randomUUID(), text: "Saturday walks are back. Meet at the footbridge at nine." }, owner);
  for (const [chat, content, actor] of [
    [group, "I booked a table outside after the walk.", owner],
    [group, "I'll bring the maps and meet you at the footbridge.", peer],
    [group, "Good plan. The weather looks clear until lunch.", outsider],
    [direct, "How quiet was the north trail this morning?", peer],
    [direct, "Pretty quiet. The mist was still hanging over the reservoir.", owner],
    [direct, "Let's take that route again on Saturday.", peer],
  ]) await create(`conversations/${chat.id}/messages`, { content, clientMessageId: randomUUID() }, actor);
  const primary = await attach(direct, owner, "north-reservoir.png", "image/png", photo);
  const referenceName = "trail-reference-" + "shoreline".repeat(10) + ".png";
  await attach(direct, peer, referenceName, "image/png", photo);
  if (video) await attach(direct, owner, "reservoir-clip.mp4", "video/mp4", video);
  await attach(group, owner, "route-notes.pdf", "application/pdf", pdf);
  await attach(group, peer, "morning-at-the-bridge.png", "image/png", photo);
  const ownerBrowser = await openChromium(), peerBrowser = await openChromium();
  t.after(async () => {
    await control({ holdUpload: false, messageWriteUnavailable: false });
    await Promise.all([ownerBrowser.close(), peerBrowser.close()]);
  });
  const desktop = page(ownerBrowser), phone = page(peerBrowser);
  await desktop.size(1440);
  await desktop.theme("dark");
  await desktop.open("#chat/" + direct.id);
  await desktop.waitFor("!!document.querySelector('.auth-form')");
  await capture(desktop, "desktop-login-dark");
  await desktop.theme("light");
  await desktop.button("Create an account");
  await desktop.text("Create your account");
  await capture(desktop, "desktop-registration-light");
  await desktop.click(".auth-switch:last-child button");
  await desktop.theme("dark");
  await login(desktop, ownerLogin);
  await desktop.text("Saturday");
  await desktop.waitFor("document.querySelector('.attachment-preview')?.naturalWidth > 0");
  await capture(desktop, "desktop-direct-dark");

  await t.test("light and dark workspace reflows and inline editing preserves the separate draft", async () => {
    await desktop.enter(composer, "Keep this thinking draft");
    for (const [width, height] of [[320, 700], [390, 474], [768, 860], [1440, 860]]) {
      await desktop.size(width, height);
      await desktop.waitFor(`innerWidth === ${width} && innerHeight === ${height}`);
      await desktop.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
      const layout = await desktop.evaluate(`(() => {
        const box = document.querySelector('.composer').getBoundingClientRect();
        return { scrollWidth: document.documentElement.scrollWidth, left: box.left, right: box.right, bottom: box.bottom,
          weight: getComputedStyle(document.querySelector('.inbox-heading h1')).fontWeight };
      })()`);
      assert.ok(layout.scrollWidth === width && layout.left >= 0 && layout.right <= width && layout.bottom <= height + 1 &&
        layout.weight === "600", width + " CSS px · " + JSON.stringify(layout));
    }
    await desktop.click(".message-line.mine .message-menu");
    await desktop.button("Edit");
    await desktop.text("Editing message");
    await desktop.enter(composer, "The mist stayed over the reservoir until sunrise.");
    await desktop.click('[aria-label="Save edit"]');
    await desktop.text("Edited");
    assert.equal(await desktop.evaluate("document.querySelector('.composer textarea').value"), "Keep this thinking draft");
    await desktop.evaluate("document.querySelector('.message-scroll').scrollTop = 0");
    await desktop.size(390);
    await desktop.theme("light");
    await capture(desktop, "mobile-conversation-light");
    await desktop.click('[aria-label="Back to chats"]');
    await desktop.waitFor("!document.querySelector('.mobile-chat-open')");
    await capture(desktop, "mobile-inbox-light");
    await desktop.theme("dark");
    await capture(desktop, "mobile-inbox-dark");
    await desktop.theme("light");
    await desktop.size(1440);
    await desktop.open("#chat/" + group.id);
    await desktop.text("Weekend walking club");
    await desktop.text("weather looks clear");
    await capture(desktop, "desktop-group-light");
  });

  await t.test("member actions use a compact contextual menu and retain confirmation and keyboard focus", async () => {
    await desktop.size(1440);
    await desktop.open("#chat/" + group.id);
    await desktop.waitFor("document.querySelector('.chat-heading h2')?.textContent === 'Weekend walking club'");
    await desktop.theme("light");
    await desktop.click('[aria-label="Conversation details"]');
    await desktop.waitFor("!!document.querySelector('summary[aria-label=\"Manage Rowan Ellis\"]')");
    await capture(desktop, "desktop-group-information-light");
    await desktop.size(390);
    await desktop.theme("dark");
    await desktop.evaluate(`document.querySelector('summary[aria-label="Manage Rowan Ellis"]').focus()`);
    await desktop.key("Enter", 13);
    await desktop.waitFor("!!document.querySelector('.member-actions details[open]')");
    await desktop.key("ArrowDown", 40);
    assert.match(await desktop.evaluate("document.activeElement.textContent"), /Make admin/);
    await desktop.key("Escape", 27);
    await desktop.waitFor("!document.querySelector('.member-actions details[open]') && !!document.querySelector('dialog[open]')");
    assert.equal(await desktop.evaluate("document.activeElement.getAttribute('aria-label')"), "Manage Rowan Ellis");
    await capture(desktop, "mobile-group-information-dark");
    await desktop.size(768);
    await desktop.click(".shared-media > summary");
    await desktop.waitFor("!!document.querySelector('.shared-gallery img')?.naturalWidth");
    await desktop.evaluate("document.querySelector('.shared-media').scrollIntoView({block:'center'})");
    await capture(desktop, "tablet-shared-media-dark");
    await desktop.size(390);
    await desktop.evaluate("document.querySelector('.shared-media').scrollIntoView({block:'end'})");
    await capture(desktop, "mobile-shared-media-dark");
    await desktop.size(1440);
    await desktop.theme("light");
    await desktop.evaluate("document.querySelector('.shared-media').scrollIntoView({block:'end'})");
    await capture(desktop, "desktop-shared-media-light");
    await desktop.key("Escape", 27);
    await desktop.waitFor("!document.querySelector('.chat-dialog-details[open]')");
  });

  await t.test("authorized gallery and full-screen viewer load image and video, zoom and navigate", async () => {
    await desktop.size(1440);
    await desktop.theme("dark");
    await desktop.evaluate("document.querySelector('.chat-dialog-details[open] > header > button')?.click()");
    await desktop.open("#chat/" + direct.id);
    const reference = `document.querySelector(${JSON.stringify(`button[aria-label="View ${referenceName}"]`)})`;
    await desktop.waitFor(`!!${reference}`);
    const referenceLayout = await desktop.evaluate(`(() => {
      const card = ${reference};
      const label = card.querySelector("strong");
      return { bubble:card.closest(".message-bubble").getBoundingClientRect().width,
        image:card.querySelector("img").getBoundingClientRect().width,
        labelOverflow:label.scrollWidth > label.clientWidth + 1 };
    })()`);
    assert.ok(referenceLayout.bubble <= referenceLayout.image + 21 && !referenceLayout.labelOverflow,
      "a long filename wraps inside an image-sized bubble · " + JSON.stringify(referenceLayout));
    await desktop.click('button[aria-label="View north-reservoir.png"]');
    const began = performance.now();
    await desktop.waitFor("!!document.querySelector('.viewer-stage .media-asset[data-status=ready] img')?.complete");
    assert.equal(await desktop.evaluate(`(() => {
      const stage = document.querySelector('.viewer-stage');
      return stage.scrollWidth <= stage.clientWidth + 1 && stage.scrollHeight <= stage.clientHeight + 1;
    })()`), true, "100% zoom fits the full image without scrolling");
    t.diagnostic(`Full-screen image ready after ${Math.round(performance.now() - began)} ms from the view action.`);
    await capture(desktop, "desktop-media-viewer-dark");
    await desktop.click('[aria-label="Zoom in"]');
    await desktop.text("125%");
    const href = await desktop.evaluate("document.querySelector('a[download]').getAttribute('href')");
    assert.equal(href, "/api/backend" + primary.attachment.downloadPath.slice(3));
    assert.ok([403, 404].includes((await fetch(backend + primary.attachment.downloadPath, {
      headers: { Authorization: "Bearer " + outsider.accessToken },
    })).status));
    await desktop.evaluate("document.querySelector('.viewer-stage').focus()");
    await desktop.key("ArrowLeft", 37);
    await desktop.text(referenceName);
    if (video) {
      await desktop.key("ArrowLeft", 37);
      await desktop.waitFor("document.querySelector('.viewer-stage video')?.readyState >= 1");
      await desktop.evaluate("void (window.detachedFixtureVideo = document.querySelector('.viewer-stage video'))");
      await capture(desktop, "desktop-video-preview-dark");
    }
    await desktop.size(390);
    await desktop.theme("light");
    await desktop.click('[aria-label="Next media"]');
    await desktop.waitFor("!!document.querySelector('.viewer-stage .media-asset[data-status=ready] img')?.complete");
    if (video) await desktop.waitFor("window.detachedFixtureVideo.paused && !window.detachedFixtureVideo.hasAttribute('src')");
    await capture(desktop, "mobile-media-viewer-light");
    await desktop.click('[aria-label="Next media"]');
    await desktop.waitFor("document.querySelector('.viewer-filename strong')?.textContent === 'north-reservoir.png'");
    assert.equal((await native(`conversations/${direct.id}/messages/${primary.id}`, "DELETE", undefined, owner.accessToken)).status, 200);
    await desktop.text("This attachment is no longer available.");
    await desktop.key("Escape", 27);
    await desktop.waitFor("!document.querySelector('.chat-dialog-viewer[open]')");
  });

  await t.test("upload progress, cancellation and reload use the same verified file and message ID", async () => {
    await desktop.evaluate(`(() => {
      const revoke = URL.revokeObjectURL.bind(URL);
      window.revokedFixturePreviews = [];
      URL.revokeObjectURL = url => { window.revokedFixturePreviews.push(url); revoke(url); };
    })()`);
    await desktop.file(".composer input[type=file]", "morning-photo.png", "image/png", photo);
    await desktop.waitFor("!!document.querySelector('.composer-preview')?.naturalWidth");
    const previewUrl = await desktop.evaluate("document.querySelector('.composer-preview').src");
    await capture(desktop, "mobile-attachment-composer-light");
    await desktop.click('[aria-label="Remove attachment"]');
    await desktop.waitFor("!document.querySelector('.composer-attachment')");
    await desktop.waitFor(`window.revokedFixturePreviews.includes(${JSON.stringify(previewUrl)})`);
    await desktop.file(".composer input[type=file]", "send-later.pdf", "application/pdf", pdf);
    const before = await control({ holdUpload: true });
    await desktop.click('[aria-label="Send attachment"]');
    await desktop.waitFor(`!!document.querySelector('progress[aria-label="Upload progress"]')`);
    for (let i = 0; i < 30 && (await control()).heldUploads === before.heldUploads; i++) await delay(30);
    assert.equal((await control()).heldUploads, before.heldUploads + 1);
    await desktop.button("Cancel upload");
    await desktop.text("Upload cancelled");
    assert.equal(await desktop.evaluate(`[...document.querySelectorAll('.pending-line .outbox-actions button')].every(button =>
      button.getBoundingClientRect().width === 44 && button.getBoundingClientRect().height === 44)`), true);
    const entry = `JSON.parse(Object.values(localStorage).find(value=>value.includes('send-later.pdf')))`;
    const saved = await desktop.evaluate(entry);
    assert.ok(saved.fingerprint.sha256);
    assert.equal("file" in saved, false);
    await control({ holdUpload: false });
    await desktop.send("Page.reload");
    await desktop.text("Attachment unavailable in this tab");
    await desktop.button("Reselect attachment");
    await desktop.file(".composer input[type=file]:last-of-type", "send-later.pdf", "application/pdf", pdf);
    await desktop.text("Original attachment restored");
    assert.equal((await desktop.evaluate(entry)).clientMessageId, saved.clientMessageId);
    await desktop.button("Retry send");
    await desktop.waitFor("!![...document.querySelectorAll('.attachment-card')].find(node=>node.textContent.includes('send-later.pdf'))");
    const messages = await (await native(`conversations/${direct.id}/messages`, "GET", undefined, owner.accessToken)).json();
    assert.equal(messages.messages.filter(message => message.clientMessageId === saved.clientMessageId).length, 1);
  });

  let published;
  await t.test("story creation uploads a captioned photo with the selected audience and shows confirmed views", async () => {
    await desktop.size(1440);
    await desktop.click('button[title="Stories"]');
    await desktop.button("Audience");
    await desktop.waitFor("!!document.querySelector('dialog select')");
    await desktop.evaluate(`(() => {
      const select = document.querySelector('dialog select');
      select.value = "selected";
      select.dispatchEvent(new Event("change", {bubbles:true}));
    })()`);
    await desktop.enter("dialog input", peer.user.username);
    await desktop.text(peer.user.displayName);
    await desktop.button("Add");
    await desktop.button("Save audience");
    await desktop.text("Story audience saved.");
    await desktop.button("New story");
    await desktop.file("dialog input[type=file]", "reservoir-story.png", "image/png", photo);
    await desktop.enter("dialog textarea", "Quiet water at the north reservoir.");
    await capture(desktop, "desktop-story-composer-light");
    await desktop.button("Post story");
    await desktop.text("Story posted.");
    const feed = await (await native("stories/feed", "GET", undefined, owner.accessToken)).json();
    published = feed.stories[0];
    assert.equal(published.text, "Quiet water at the north reservoir.");
    assert.equal(published.type, "image");
    assert.equal((await native(`stories/${published.id}`, "GET", undefined, outsider.accessToken)).status, 404);
    await capture(desktop, "desktop-stories-light");
    await desktop.click(".story-row");
    await desktop.waitFor("!!document.querySelector('.story-stage .media-asset[data-status=ready] img')?.complete");
    await capture(desktop, "desktop-story-viewer-light");
    await phone.size(390);
    await phone.theme("dark");
    await phone.open("#chats");
    await phone.waitFor("!!document.querySelector('.auth-form')");
    await capture(phone, "mobile-authentication-dark");
    await login(phone, peerLogin);
    await phone.click('button[title="Stories"]');
    await phone.text("New");
    await capture(phone, "mobile-stories-dark");
    await phone.click(".story-row");
    await phone.waitFor("!!document.querySelector('.story-stage .media-asset[data-status=ready] img')?.complete");
    await capture(phone, "mobile-story-viewer-dark");
    await desktop.button("Viewers");
    await desktop.waitFor(`document.querySelector('[aria-label="Story viewers"]')?.textContent.includes('Rowan Ellis')`);
  });

  await t.test("story playback respects reduced motion and stale media remains private after expiry", async () => {
    assert.ok(published);
    await phone.theme("dark", false);
    await phone.click('[aria-label="Pause story"]');
    const saved = await phone.evaluate("document.querySelector('.story-playback').value");
    await delay(380);
    assert.equal(await phone.evaluate("document.querySelector('.story-playback').value"), saved);
    await phone.click('[aria-label="Play story"]');
    await phone.waitFor(`document.querySelector('.story-playback').value > ${saved}`);
    await phone.theme("dark");
    await phone.waitFor(`!document.querySelector('[aria-label="Pause story"]')`);
    const began = performance.now();
    await phone.click('[aria-label="Next story"]');
    await phone.waitFor(`document.querySelector('.story-stage')?.textContent.includes(${JSON.stringify(note.text)})`);
    t.diagnostic(`Manual story transition ready after ${Math.round(performance.now() - began)} ms from the next action.`);
    await phone.click('[aria-label="Previous story"]');
    await phone.waitFor("!!document.querySelector('.story-stage .media-asset[data-status=ready] img')");
    await phone.button("Back to stories");
    await phone.waitFor("!!document.querySelector('.story-row')");
    if (process.env.WEB_PHASE5_DISPOSABLE_EXPIRY === "1") {
      assert.equal(backend, "http://127.0.0.1:14480");
      assert.match(published.id, /^[a-f0-9-]{36}$/);
      await updateFixture(
        `UPDATE stories SET created_at=now()-interval '25 hours', expires_at=now()-interval '1 second' WHERE id='${published.id}'`,
        "chatapp-web5-verification");
    } else {
      assert.equal((await native(`stories/${published.id}`, "DELETE", undefined, owner.accessToken)).status, 204);
    }
    await phone.click(".story-row");
    await phone.text("This story has expired or is no longer available.");
    assert.equal((await fetch(backend + published.media.downloadPath, {
      headers: { Authorization: "Bearer " + peer.accessToken },
    })).status, 404);
    await phone.key("Escape", 27);
    await phone.waitFor("!document.querySelector('dialog[open]')");
    await phone.click('a[href="#settings"]');
    await phone.text("Display name");
    await capture(phone, "mobile-profile-settings-dark");
    await phone.button("Appearance");
    await phone.text("Compact messages");
    await capture(phone, "mobile-appearance-dark");
    await phone.click('a[href="#calls"]');
    await phone.text("Your voice and video call history.");
    await capture(phone, "mobile-calls-dark");
    await desktop.key("Escape", 27);
    await desktop.waitFor("!document.querySelector('dialog[open]')");
    await desktop.click('a[href="#settings"]');
    await desktop.text("Display name");
    await desktop.evaluate("document.querySelector('.app-toast button')?.click()");
    await capture(desktop, "desktop-settings-light");
  });
});
