import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { openChromium } from "../support/chromium.mjs";
import { account, native, registerNative, web } from "../support/accounts.mjs";

const screenshotDir = process.env.WEB_DESIGN_SCREENSHOTS;

test("Chatapp workspace design with the disposable RC3 backend", { timeout: 100_000 }, async t => {
  const credentials = account();
  const owner = await registerNative({ ...credentials, displayName: "Maya Chen" });
  const person = (displayName, handle) => ({ ...account(), displayName, username: handle + "_" + randomUUID().slice(0, 4) });
  const peer = await registerNative(person("Rowan Ellis", "rowan"));
  const friend = await registerNative(person("Sofia Patel", "sofia"));

  async function create(path, data, token = owner.accessToken) {
    const response = await native(path, "POST", data, token);
    assert.equal(response.status, 201, path);
    return response.json();
  }

  const direct = await create("conversations/direct", { userId: peer.user.id });
  const group = await create("conversations/groups", { title: "Weekend plans", userIds: [peer.user.id, friend.user.id] });
  const longName = "Waterfront walking club and neighborhood community photography group";
  const longGroup = await create("conversations/groups", { title: longName, userIds: [friend.user.id] });
  const longText = "waterfrontwalk".repeat(29);
  const seed = (id, content, token) => create(`conversations/${id}/messages`, { content, clientMessageId: randomUUID() }, token);

  for (const [content, token] of [
    ["Morning! I found a quieter trail down by the river.", peer.accessToken],
    ["Perfect. Is 9:30 still good for Saturday?", owner.accessToken],
    ["Yes. Meet me at the little coffee shop near the bridge.", peer.accessToken],
    ["I'll bring the trail map and a thermos.", owner.accessToken],
  ]) await seed(direct.id, content, token);
  await seed(group.id, "I saved a table for lunch after the walk.", peer.accessToken);
  await seed(group.id, "That sounds great. I can bring extra rain jackets.", friend.accessToken);
  await seed(group.id, "See you both by the bridge!", owner.accessToken);
  await create("stories", { clientId: randomUUID(), text: "First light along the river. A good morning to be outside." }, owner.accessToken);

  const browser = await openChromium();
  t.after(() => browser.close());
  const { send, evaluate, waitFor, key } = browser;
  const bodyHas = value => waitFor(`document.body.innerText.includes(${JSON.stringify(value)})`);
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const button = label => evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === ${JSON.stringify(label)}).click()`);
  const openChat = title => evaluate(`[...document.querySelectorAll(".conversation-row")].find(row => row.textContent.includes(${JSON.stringify(title)})).click()`);
  const viewport = (width, height = 900, mobile = width <= 430) =>
    send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
  const preference = value => evaluate(`(() => {
    const field = document.querySelector('select[aria-label="Color theme"]');
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const enter = (selector, value) => evaluate(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)});
    const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const media = (scheme, reduced = "reduce") => send("Emulation.setEmulatedMedia", { features: [
    { name: "prefers-color-scheme", value: scheme },
    { name: "prefers-reduced-motion", value: reduced },
  ] });

  await send("Page.enable");
  await media("light");
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
  async function capture(name) {
    if (!screenshotDir) return;
    await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    const { data } = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
    await writeFile(join(screenshotDir, name + ".png"), Buffer.from(data, "base64"));
  }

  await t.test("theme choice persists through reload and is applied at first paint", async () => {
    await viewport(1440);
    await send("Page.addScriptToEvaluateOnNewDocument", { source: `
      new PerformanceObserver(list => {
        if (list.getEntries().some(entry => entry.name === "first-contentful-paint")) {
          window.themeAtFirstContent = document.documentElement.dataset.theme ?? "system";
        }
      }).observe({type: "paint", buffered: true});` });
    await send("Page.navigate", { url: web + "/#chat/" + direct.id });
    await waitFor("!!document.querySelector('.auth-form')");
    assert.equal(await evaluate("getComputedStyle(document.body).backgroundColor"), "rgb(243, 245, 245)");
    await preference("dark");
    await waitFor("document.documentElement.dataset.theme === 'dark'");
    await send("Page.reload");
    await waitFor("window.themeAtFirstContent === 'dark' && !!document.querySelector('.auth-form')");
    await capture("desktop-login-dark");
    await button("Create an account");
    await bodyHas("Create your account");
    await preference("light");
    await capture("desktop-registration-light");
    await button("Sign in");
    await viewport(390, 844);
    await capture("mobile-login-light");
    await button("Create an account");
    await preference("dark");
    await capture("mobile-registration-dark");
    await button("Sign in");
    await preference("system");
    await media("dark");
    await waitFor("!document.documentElement.dataset.theme && getComputedStyle(document.body).backgroundColor === 'rgb(17, 18, 20)'");
    await viewport(1440);
    await enter(".auth-form input[autocomplete=username]", credentials.username);
    await enter(".auth-form input[type=password]", credentials.password);
    await click(".auth-submit");
    await waitFor("document.querySelector('.chat-connection')?.innerText === 'Connected'");
    await bodyHas("little coffee shop");
  });

  await t.test("desktop, tablet, and phone fit long names, messages, and composer", async () => {
    await capture("desktop-direct-dark");
    await preference("light");
    await capture("desktop-workspace-light");
    await seed(longGroup.id, longText, friend.accessToken);
    await openChat(longName);
    await bodyHas(longText);
    for (const width of [320, 360, 390, 430, 768, 1024, 1280, 1440, 1920]) {
      await viewport(width);
      assert.equal(await evaluate(`(() => {
        const q = s => document.querySelector(s);
        const fits = el => { const b = el.getBoundingClientRect(); return b.width > 0 && b.left >= 0 && b.right <= innerWidth && b.bottom <= innerHeight + 1; };
        return document.documentElement.scrollWidth === innerWidth &&
          q('.message-scroll').scrollWidth <= q('.message-scroll').clientWidth + 1 &&
          fits(q('.composer textarea')) && fits(q('.send-button')) &&
          fits(q('.chat-connection [role=status]')) && q('.message-bubble p').textContent.length > 0;
      })()`), true, width + " CSS px");
    }
    await viewport(768, 900, false);
    await openChat("Rowan Ellis");
    await bodyHas("little coffee shop");
    await capture("tablet-workspace-light");
    await click('[aria-label="Conversation details"]');
    await waitFor("!!document.querySelector('.chat-dialog-details[open]')");
    await capture("tablet-details-light");
    await key("Escape", 27);
    await waitFor("!document.querySelector('dialog[open]')");
    await preference("dark");
    await capture("tablet-navigation-dark");
    await viewport(390, 844);
    await click('[aria-label="Back to chats"]');
    await waitFor("!document.querySelector('.mobile-chat-open')");
    await capture("mobile-inbox-dark");
    await openChat(longName);
    await waitFor("document.querySelector('.chat-heading h2')?.textContent.includes('Waterfront walking')");
    assert.equal(await evaluate(`(() => {
      const header = document.querySelector(".chat-header"), title = header.querySelector("h2");
      return title.scrollWidth > title.clientWidth && header.scrollWidth === header.clientWidth;
    })()`), true);
    await viewport(640, 1100, false);
    await evaluate("document.body.style.zoom = '2'");
    assert.equal(await evaluate("document.documentElement.scrollWidth === innerWidth && document.querySelector('.send-button').getBoundingClientRect().right <= innerWidth"), true);
    await evaluate("document.body.style.zoom = ''");
    await viewport(390, 844);
    await click('[aria-label="Back to chats"]');
    await openChat("Weekend plans");
    await bodyHas("extra rain jackets");
    await capture("mobile-group-dark");
    await enter(".composer textarea", "I’ll bring a first-aid kit.");
    await capture("mobile-composer-dark");
    await click('[aria-label="Conversation details"]');
    await waitFor("!!document.querySelector('.chat-dialog-details[open]')");
    await waitFor("!!document.querySelector('.group-actions')");
    assert.equal(await evaluate(`(() => {
      const row = document.querySelector('.workspace-row:has(.group-actions)');
      const copy = row.querySelector('.workspace-row-copy');
      const action = row.querySelector('.group-actions summary').getBoundingClientRect();
      return copy.clientWidth >= 140 && row.scrollWidth <= row.clientWidth + 1 &&
        action.left >= copy.getBoundingClientRect().right && action.width >= 44 && action.height >= 44;
    })()`), true, "contextual group actions fit beside readable names with a 44px target");
    await capture("mobile-group-details-dark");
    await key("Escape", 27);
    await waitFor("!document.querySelector('dialog[open]')");
    await viewport(1440);
    await capture("desktop-group-dark");
    await click('[aria-label="Conversation details"]');
    await waitFor("!!document.querySelector('.chat-dialog-details[open]')");
    await capture("desktop-group-details-dark");
    await key("Escape", 27);
    await waitFor("!document.querySelector('dialog[open]')");
  });

  await t.test("attachment preview can be cancelled or sent through the existing API", async () => {
    const choose = () => evaluate(`(() => {
      const file = new File([atob('JVBERi0xLjQKJSVFT0YK')], 'river-route.pdf', {type: 'application/pdf'});
      const transfer = new DataTransfer();
      transfer.items.add(file);
      const input = document.querySelector('.composer input[type=file]');
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', {bubbles:true}));
    })()`);
    await choose();
    await waitFor("!!document.querySelector('[aria-label=\"Attachment preview\"]')");
    await click('[aria-label="Remove attachment"]');
    await waitFor("!document.querySelector('[aria-label=\"Attachment preview\"]')");
    await choose();
    await click('[aria-label="Send attachment"]');
    await waitFor("!!document.querySelector('.attachment-card')");
    assert.equal(await evaluate("document.querySelector('.composer textarea').value"), "I’ll bring a first-aid kit.");
    const { messages } = await (await native(`conversations/${group.id}/messages`, "GET", undefined, owner.accessToken)).json();
    assert.equal(messages.filter(item => item.attachment?.fileName === "river-route.pdf").length, 1);
  });

  await t.test("settings and accessible dialogs have reduced motion and measured contrast", async () => {
    async function contrast(selector, backgroundSelector, screenshot) {
      return evaluate(`(async () => {
        const target = document.querySelector(${JSON.stringify(selector)});
        const surface = document.querySelector(${JSON.stringify(backgroundSelector)});
        const capture = new Image();
        capture.src = "data:image/png;base64,${screenshot}";
        await capture.decode();
        const canvas = document.createElement("canvas");
        canvas.width = innerWidth;
        canvas.height = innerHeight;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(capture, 0, 0);
        const box = surface.getBoundingClientRect();
        const pixel = Array.from(ctx.getImageData(Math.round(box.left + box.width / 2), Math.round(box.top + 5), 1, 1).data);
        ctx.fillStyle = getComputedStyle(target).color;
        ctx.fillRect(0, 0, 1, 1);
        const text = Array.from(ctx.getImageData(0, 0, 1, 1).data);
        const light = values => values.slice(0, 3).map(v => v/255).reduce((s,v,i) => s + [.2126,.7152,.0722][i] *
          (v <= .04045 ? v/12.92 : ((v+.055)/1.055)**2.4),0);
        const a = light(text), b = light(pixel);
        return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
      })()`);
    }
    const samples = {};
    for (const theme of ["light", "dark"]) {
      await preference(theme);
      await waitFor(`document.documentElement.dataset.theme === "${theme}"`);
      // A compositor capture can return the previous theme after the root attribute changes.
      // Confirm the actual frame belongs to the requested theme before sampling the original points.
      let data;
      for (let attempt = 0; attempt < 6 && !data; attempt++) {
        await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
        const snapshot = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
        const painted = await evaluate(`(async () => {
          const frame = new Image();
          frame.src = "data:image/png;base64,${snapshot.data}";
          await frame.decode();
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 1;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(frame, 0, 0);
          return ctx.getImageData(0, 0, 1, 1).data[1] < 128 ? "dark" : "light";
        })()`);
        if (painted === theme) data = snapshot.data;
      }
      assert.ok(data, `Compositor never painted the selected ${theme} theme`);
      samples[theme] = {};
      for (const [foreground, background, minimum = 4.5] of [
        [".theirs .message-bubble p", ".theirs .message-bubble"],
        [".mine .message-bubble p", ".mine .message-bubble"],
        [".chat-heading > span", ".chat-header"],
        [".selected .conversation-preview", ".selected.conversation-row"],
        [".send-button", ".send-button"],
        [".details-button svg", ".chat-header", 3],
      ]) {
        const ratio = await contrast(foreground, background, data);
        samples[theme][foreground] = Number(ratio.toFixed(2));
        assert.ok(ratio >= minimum, `${foreground} ${theme} ratio ${ratio}`);
      }
    }
    t.diagnostic(JSON.stringify(samples));
    await click('[aria-label="Conversation details"]');
    await waitFor("!!document.querySelector('dialog[open]')");
    assert.equal(await evaluate("getComputedStyle(document.querySelector('dialog')).animationName"), "none");
    assert.equal(await evaluate("document.querySelector('dialog[open]').contains(document.activeElement)"), true);
    await key("Escape", 27);
    await waitFor("!document.querySelector('dialog[open]')");
    await click('[aria-label="Open profile settings"]');
    await bodyHas("Profile");
    await capture("desktop-profile-dark");
    await button("Appearance");
    await bodyHas("Compact messages");
    await preference("light");
    await capture("desktop-settings-light");
    await viewport(390, 844);
    await capture("mobile-settings-light");
    await button("Profile");
    await capture("mobile-profile-light");
  });

  await t.test("story viewer and existing incoming call render with actual RC3 records", async () => {
    await viewport(1440);
    await click('a[href="#chats"].workspace-nav-link');
    await button("Stories");
    await bodyHas("First light along the river.");
    await click(".story-row");
    await waitFor("!!document.querySelector('.story-lifetime')");
    await capture("desktop-stories-light");
    await viewport(390, 844);
    await capture("mobile-stories-light");
    await key("Escape", 27);
    await waitFor("!document.querySelector('dialog[open]')");
    await openChat("Rowan Ellis");
    await viewport(1440);
    await preference("dark");
    await waitFor("document.querySelector('.chat-connection')?.innerText === 'Connected'");
    await create("calls", { conversationId: direct.id, callId: randomUUID(), kind: "voice" }, peer.accessToken);
    await waitFor("document.querySelector('.call-panel [role=status]')?.textContent === 'Incoming'");
    await capture("desktop-incoming-call-dark");
    await button("Decline");
    await click('a[href="#calls"].workspace-nav-link');
    await bodyHas("Declined · Voice");
    await capture("desktop-calls-dark");
    await viewport(390, 844);
    await capture("mobile-calls-dark");
  });

  await t.test("story loading and temporary outage stay distinct from an empty feed", async () => {
    let heldRequest;
    let intercept = true;
    browser.on("Fetch.requestPaused", async ({ requestId }) => {
      if (intercept) heldRequest = requestId;
      else await send("Fetch.continueRequest", { requestId });
    });
    await send("Fetch.enable", { patterns: [{ urlPattern: web + "/api/backend/stories/feed*", requestStage: "Request" }] });
    try {
      await button("Stories");
      await waitFor("document.querySelector('dialog[open] .skeleton-list')?.textContent.includes('Loading stories')");
      for (let i = 0; !heldRequest && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.ok(heldRequest, "story feed request was intercepted");
      intercept = false;
      await send("Fetch.fulfillRequest", {
        requestId: heldRequest, responseCode: 503,
        responseHeaders: [{ name: "Content-Type", value: "application/json" }],
        body: Buffer.from('{"error":"temporarily_unavailable"}').toString("base64"),
      });
      await bodyHas("Couldn't load stories.");
      assert.equal(await evaluate("document.body.innerText.includes('No active stories')"), false);
      await button("Retry stories");
      await bodyHas("First light along the river.");
    } finally {
      await send("Fetch.disable");
    }
  });
});
