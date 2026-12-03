import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { account, control, native, registerNative, web } from "../support/accounts.mjs";
import { capture, launchEngine, openChat, signIn, syntheticPhoto, testTool } from "../support/playwright.mjs";

const engines = (process.env.WEB_COMPAT_ENGINES ?? "chromium").split(",").map(value => value.trim()).filter(Boolean);
const reportDirectory = process.env.WEB_PHASE7_REPORT_DIR;
const viewport = { width: 1440, height: 900 };
const connected = ".chat-connection [role=status]";
const compose = ".composer textarea";
const testStory = "Quiet water and a short walk before breakfast.";

async function create(path, body, token) {
  const response = await native(path, "POST", body, token);
  assert.equal(response.status, 201, path);
  return response.json();
}

async function mediaCapability(page) {
  return page.evaluate(async () => {
    const result = { peer: typeof RTCPeerConnection === "function", secure: isSecureContext, capture: false, deviceError: null };
    if (!navigator.mediaDevices?.getUserMedia || !result.peer) return result;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
      try {
        result.capture = stream.getAudioTracks().length > 0 && stream.getVideoTracks().length > 0;
      } finally { stream.getTracks().forEach(track => track.stop()); }
    } catch (error) { result.deviceError = error.name; }
    return result;
  });
}

async function waitConnected(page) {
  await page.locator(connected).filter({ hasText: /^Connected$/ }).waitFor();
}

async function waitForRemoteVideo(page) {
  const play = page.getByRole("button", { name: "Play call audio", exact: true });
  if (await play.isVisible()) await play.click();
  try {
    await page.waitForFunction(() => document.querySelector('video[aria-label="Remote video"]')?.videoWidth > 0);
  } catch (error) {
    const state = await page.evaluate(() => {
      const video = document.querySelector('video[aria-label="Remote video"]');
      return video && { ready: video.readyState, paused: video.paused, error: video.error?.code,
        remoteTracks: video.srcObject?.getTracks().map(track => ({ kind: track.kind, state: track.readyState, muted: track.muted })) };
    });
    throw new Error("Remote video did not decode. Media element state " + JSON.stringify(state), { cause: error });
  }
}

async function waitingValue(read, accept, description) {
  const limit = performance.now() + 12_000;
  let value;
  while (performance.now() < limit) {
    value = await read();
    if (accept(value)) return value;
    await delay(100);
  }
  assert.fail(description);
}

test("local browser engine compatibility against the isolated RC3 backend", { timeout: 480_000 }, async t => {
  assert.ok(engines.length, "Select at least one engine");
  const credentials = account(), peerCredentials = account();
  const owner = await registerNative({ ...credentials, displayName: "Maya Chen" });
  const peer = await registerNative({ ...peerCredentials, displayName: "Rowan Ellis" });
  const direct = await create("conversations/direct", { userId: peer.user.id }, owner.accessToken);
  const group = await create("conversations/groups", { title: "Weekend walking club", userIds: [peer.user.id] }, owner.accessToken);
  for (const chat of [direct, group]) {
    await create("conversations/" + chat.id + "/messages", { content: "I marked the quiet trail on the map.", clientMessageId: randomUUID() }, owner.accessToken);
  }
  await create("stories", { clientId: randomUUID(), text: testStory }, owner.accessToken);
  const photos = await syntheticPhoto();
  const report = [];
  t.after(async () => {
    await control({ authUnavailable: false, loseMessageResponse: false });
    if (!reportDirectory) return;
    await mkdir(reportDirectory, { recursive: true });
    await writeFile(join(reportDirectory, "compatibility.json"), JSON.stringify(report, null, 2) + "\n");
  });

  for (const engine of engines) await t.test(engine, { timeout: 125_000 }, async suite => {
    const browser = await launchEngine(engine, { fakeMedia: true });
    const entry = { engine, version: browser.version(), checks: {}, capabilities: {} };
    report.push(entry);
    suite.after(async () => {
      try { await control({ authUnavailable: false, loseMessageResponse: false }); }
      finally { await browser.close(); }
    });
    const ignoreHTTPSErrors = web.startsWith("https://127.0.0.1:");
    const context = await browser.newContext({ viewport, colorScheme: "dark", reducedMotion: "reduce", ignoreHTTPSErrors });
    const page = await context.newPage();
    page.setDefaultTimeout(13_000);
    const seenErrors = [];
    page.on("pageerror", error => seenErrors.push(error.name + ": " + error.message));
    const check = async (name, task) => {
      try { await task(); entry.checks[name] = "pass"; }
      catch (error) { entry.checks[name] = "fail"; throw error; }
    };

    await suite.test("login, theme, direct and group navigation, persistent draft and viewport", () => check("account-draft-theme-reflow", async () => {
      await page.goto(web + "/#chat/" + direct.id);
      await page.locator(".auth-form").waitFor();
      await capture(page, engine, "login-dark");
      await signIn(page, credentials);
      await page.locator(".chat-heading h2").filter({ hasText: /^Rowan Ellis$/ }).waitFor();
      await waitConnected(page);
      entry.capabilities = await page.evaluate(() => ({
        indexedDBAvailable: typeof indexedDB === "object",
        localStorageAvailable: Boolean(localStorage),
        webLocks: typeof navigator.locks?.request === "function",
        secureContext: isSecureContext,
      }));
      const draft = "Keep this " + engine + " draft for Maya.";
      await page.locator(compose).fill(draft);
      await page.reload();
      await page.locator(".chat-heading h2").filter({ hasText: /^Rowan Ellis$/ }).waitFor();
      if (entry.capabilities.webLocks) {
        await page.waitForFunction(value => document.querySelector(".composer textarea")?.value === value, draft);
      } else {
        await page.getByText(/Browser storage is unavailable/).waitFor();
        assert.equal(await page.locator(compose).inputValue(), "");
      }
      await openChat(page, "Weekend walking club");
      assert.equal(await page.locator(compose).inputValue(), "");
      await page.locator("select[aria-label='Color theme']").first().selectOption("light");
      await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
      await capture(page, engine, "group-light");
      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
      await capture(page, engine, "mobile-conversation-light");
      await page.getByRole("button", { name: "Back to chats" }).click();
      await capture(page, engine, "mobile-inbox-light");
      await page.setViewportSize(viewport);
      await openChat(page, "Rowan Ellis");
    }));

    await suite.test("session outage, real reconnect catch-up and lost committed send deduplication", () => check("session-realtime-outbox", async () => {
      await control({ authUnavailable: true });
      await page.evaluate(() => window.dispatchEvent(new Event("chatapp:session-rejected")));
      await page.locator(connected).filter({ hasText: "Session check unavailable" }).waitFor();
      assert.ok(await page.locator(".messenger").isVisible());
      await control({ authUnavailable: false });
      await page.getByRole("button", { name: "Retry session" }).filter({ visible: true }).first().click();
      await waitConnected(page);

      await control({ slowHistory: true });
      try {
        await openChat(page, "Weekend walking club");
        await openChat(page, "Rowan Ellis");
        await page.locator(".composer textarea").waitFor();
      } finally { await control({ slowHistory: false }); }

      await page.evaluate(() => {
        Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
        window.dispatchEvent(new Event("offline"));
      });
      await page.locator(connected).filter({ hasText: /^Offline$/ }).waitFor();
      const away = "I updated the route while " + engine + " was offline.";
      await create("conversations/" + direct.id + "/messages", { content: away, clientMessageId: randomUUID() }, peer.accessToken);
      await page.evaluate(() => {
        delete navigator.onLine;
        window.dispatchEvent(new Event("online"));
      });
      await waitConnected(page);
      await page.locator(".message-bubble").getByText(away, { exact: true }).waitFor();

      const outgoing = "A unique " + engine + " outbox check after the connection returned.";
      const lost = (await control()).lostResponses;
      await control({ loseMessageResponse: true });
      await page.locator(compose).fill(outgoing);
      await page.getByRole("button", { name: "Send message" }).click();
      await waitingValue(() => control(), value => value.lostResponses > lost, "The RC3 upstream lost response was injected");
      await page.waitForFunction(text => [...document.querySelectorAll(".message-line:not(.pending-line) p")]
        .some(node => node.textContent === text), outgoing);
      const result = await native("conversations/" + direct.id + "/messages", "GET", undefined, owner.accessToken);
      assert.equal(result.status, 200);
      const { messages } = await result.json();
      assert.equal(messages.filter(item => item.content === outgoing).length, 1);
    }));

    let attachmentUrl;
    await suite.test("real upload, private no-store media, story viewer and browser features", () => check("media-stories-storage", async () => {
      const fileName = "reservoir-" + engine + ".png";
      await page.locator(".composer input[type=file]").first().setInputFiles({ name: fileName, mimeType: "image/png", buffer: photos });
      await page.getByRole("button", { name: "Send attachment" }).click();
      const attachment = page.getByRole("button", { name: "View " + fileName });
      await attachment.waitFor();
      await attachment.click();
      const dialog = page.getByRole("dialog", { name: "Media viewer" });
      const img = dialog.getByRole("img", { name: fileName });
      await img.waitFor();
      attachmentUrl = await img.getAttribute("src");
      const media = await context.request.get(new URL(attachmentUrl, web).href);
      assert.equal(media.status(), 200);
      assert.match(media.headers()["cache-control"], /\bno-store\b/);
      await page.waitForFunction(name => [...document.querySelectorAll("dialog img")].some(node => node.alt === name && node.naturalWidth > 0), fileName);
      await capture(page, engine, "media-viewer-light");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "Stories", exact: true }).click();
      const story = page.getByRole("dialog", { name: "Stories" });
      await story.locator(".story-row").filter({ hasText: testStory }).click();
      await story.locator(".story-text").filter({ hasText: testStory }).waitFor();
      await capture(page, engine, "story-light");
      await page.keyboard.press("Escape");
      await story.waitFor({ state: "hidden" });
    }));

    await suite.test("device capability and direct calls or explicit degraded feedback", () => check("direct-calling", async () => {
      const media = await mediaCapability(page);
      entry.capabilities.directMedia = media;
      await waitConnected(page);
      if (!media.capture) {
        await page.getByRole("button", { name: "Voice call", exact: true }).click();
        await page.getByText(/microphone|media devices/i).filter({ visible: true }).first().waitFor();
        entry.capabilities.callVerification = "Device rejection feedback only";
        return;
      }
      const guestContext = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "dark", reducedMotion: "reduce",
        ignoreHTTPSErrors });
      try {
        const guest = await guestContext.newPage();
        await guest.goto(web + "/#chat/" + direct.id);
        await signIn(guest, peerCredentials);
        await waitConnected(guest);
        // Exercise both initiating surfaces independently of the first caller's RC3 cooldown.
        for (const kind of ["voice", "video"]) {
          const [caller, callee] = kind === "voice" ? [page, guest] : [guest, page];
          await caller.getByRole("button", { name: kind === "voice" ? "Voice call" : "Video call", exact: true }).click();
          try {
            await callee.locator(".call-panel [role=status]").filter({ hasText: /^Incoming$/ }).waitFor();
          } catch (error) {
            const endpoints = await Promise.all([caller, callee].map(tab => tab.evaluate(() => {
              const panel = document.querySelector(".call-panel");
              return { phase: panel?.getAttribute("data-call-phase"), status: panel?.querySelector("[role=status]")?.textContent,
                feedback: document.querySelector(".app-toast")?.textContent };
            })));
            throw new Error(kind + " invitation did not appear: " + JSON.stringify(endpoints), { cause: error });
          }
          await callee.getByRole("button", { name: "Accept", exact: true }).click();
          await Promise.all([page.locator(".call-panel [role=status]").filter({ hasText: /^Connected$/ }).waitFor(),
            guest.locator(".call-panel [role=status]").filter({ hasText: /^Connected$/ }).waitFor()]);
          if (kind === "video") {
            await Promise.all([waitForRemoteVideo(page), waitForRemoteVideo(guest)]);
          }
          await capture(page, engine, "active-" + kind + "-light");
          await capture(guest, engine, "mobile-active-" + kind + "-dark");
          if (engine === "chromium") {
            for (const contextPage of [page, guest]) {
              if (!(await contextPage.evaluate(() => Boolean(window.axe)))) {
                await contextPage.addScriptTag({ path: testTool("axe-core/axe.min.js") });
              }
              const violations = await contextPage.evaluate(async () => (await window.axe.run(".call-panel", {
                runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
              })).violations.map(issue => issue.id));
              assert.deepEqual(violations, [], "Call panel accessibility rules");
            }
          }
          await caller.getByRole("button", { name: "End call", exact: true }).click();
          await Promise.all([caller, callee].map(tab => tab.locator(".call-panel").waitFor({ state: "hidden" })));
        }
        entry.capabilities.callVerification = "Local voice connected and remote video decoded in two synthetic contexts";
      } finally { await guestContext.close(); }
    }));

    await suite.test("logout protects previously opened private media", () => check("logout-private-media", async () => {
      assert.ok(attachmentUrl, "A previous scenario opened a private attachment");
      await page.getByRole("button", { name: "Open profile settings" }).click();
      await page.getByRole("button", { name: "Devices", exact: true }).click();
      await page.getByRole("button", { name: "Sign out", exact: true }).click();
      await page.locator(".auth-form").waitFor();
      const response = await context.request.get(new URL(attachmentUrl, web).href);
      assert.equal(response.status(), 401);
      assert.deepEqual(seenErrors, [], "Application had no uncaught page errors");
    }));

    suite.diagnostic(JSON.stringify(entry));
  });
});
