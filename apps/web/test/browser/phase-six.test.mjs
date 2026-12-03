import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { restartFixtureApi, updateFixture } from "../support/disposable-rc3.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { account, backend, native, registerNative, web } from "../support/accounts.mjs";
import { openChromium } from "../support/chromium.mjs";

const telemetry = String.raw`(() => {
  if (window.callTest) return;
  const Original = window.RTCPeerConnection;
  const connections = [], tracks = [];
  window.callTest = { connections, tracks };
  window.RTCPeerConnection = class extends Original {
    constructor(...args) { super(...args); connections.push(this); }
  };
  const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    if (constraints.audio && window.callTest.failAudio) throw new DOMException("test", window.callTest.failAudio);
    if (constraints.video && window.callTest.failVideo) throw new DOMException("test", window.callTest.failVideo);
    const stream = await get(constraints);
    tracks.push(...stream.getTracks());
    return stream;
  };
  window.callTest.rtp = async (kind) => {
    const reports = await Promise.all(connections.filter(pc => pc.connectionState === "connected").map(pc => pc.getStats()));
    return reports.some(report => [...report.values()].some(row => row.type === "inbound-rtp" && row.kind === kind &&
      row.bytesReceived > 0 && (kind !== "video" || row.framesDecoded > 0)));
  };
})()`;
const offline = "Object.defineProperty(navigator, 'onLine', { configurable:true, value:false }); dispatchEvent(new Event('offline'));";
const online = "delete navigator.onLine; dispatchEvent(new Event('online'));";

function page(browser) {
  const { send, evaluate, waitFor } = browser;
  const button = label => "[...document.querySelectorAll('button')].find(b=>!b.disabled&&(b.getAttribute('aria-label')===" + JSON.stringify(label) +
    "||b.textContent.trim()===" + JSON.stringify(label) + "))";
  return { send, evaluate, waitFor,
    open: hash => send("Page.navigate", { url: web + "/" + hash }),
    theme: color => send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: color },
      { name: "prefers-reduced-motion", value: "reduce" }] }),
    size: (width, height) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width <= 430 }),
    click: async label => { await waitFor("!!" + button(label)); await evaluate(button(label) + ".click()"); },
    text: text => waitFor("document.body?.innerText.includes(" + JSON.stringify(text) + ")"),
    phase: phase => waitFor("document.querySelector('.call-panel')?.dataset.callPhase===" + JSON.stringify(phase)),
    clear: () => waitFor("!document.querySelector('.call-panel')"),
    ready: () => waitFor("document.querySelector('.chat-connection')?.innerText.trim() === 'Connected'"),
    rtp: kind => waitFor("window.callTest?.rtp(" + JSON.stringify(kind) + ")"),
  };
}

async function accountLogin(tab, login) {
  await tab.waitFor("!!document.querySelector('.auth-form')");
  for (const [selector, value] of [["[autocomplete=username]", login.username], ["[type=password]", login.password]]) {
    await tab.evaluate("(() => {const input=document.querySelector('.auth-form input" + selector + "');" +
      "Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input," + JSON.stringify(value) +
      ");input.dispatchEvent(new Event('input',{bubbles:true}));})()");
  }
  await tab.evaluate("document.querySelector('.auth-submit').click()");
  await tab.waitFor("!!document.querySelector('.messenger')");
}

async function screenshot(tab, name) {
  const root = process.env.WEB_PHASE6_SCREENSHOTS;
  if (!root) return;
  await mkdir(root, { recursive: true });
  await tab.evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
  const capture = await tab.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  await writeFile(join(root, name + ".png"), Buffer.from(capture.data, "base64"));
}

async function assertCleanup(tab) {
  assert.equal(await tab.evaluate("callTest.connections.every(pc=>pc.connectionState==='closed'&&!pc.ontrack&&!pc.onicecandidate&&!pc.onconnectionstatechange) && callTest.tracks.every(track=>track.readyState==='ended'&&!track.onended)"), true);
}

async function frameSample(tab) {
  const metrics = async () => Object.fromEntries((await tab.send("Performance.getMetrics")).metrics.map(({ name, value }) => [name, value]));
  const before = await metrics();
  const began = performance.now();
  const values = await tab.evaluate(String.raw`new Promise(resolve => {
    const stage=document.querySelector(".message-scroll");
    const times=[]; let last, frame=0;
    function step(now) {
      if(last!==undefined)times.push(now-last);
      last=now;
      stage.scrollTop=(stage.scrollHeight-stage.clientHeight)*(frame%60)/59;
      if(++frame<=60) requestAnimationFrame(step); else resolve(times);
    }
    requestAnimationFrame(step);
  })`);
  const after = await metrics();
  return {
    p95FrameMs: Number(values.sort((a,b)=>a-b)[Math.ceil(values.length * .95) - 1].toFixed(1)),
    rendererTaskPercent: Number((100_000 * (after.TaskDuration - before.TaskDuration) / (performance.now() - began)).toFixed(1)),
    jsHeapMiB: Number((after.JSHeapUsedSize / 1024 ** 2).toFixed(1)),
  };
}

test("two independent Edge profiles use real RC3 signaling and local WebRTC media", { timeout: 270_000 }, async t => {
  const loginA = account(), loginB = account();
  const userA = await registerNative({ ...loginA, displayName: "Maya Chen" });
  const userB = await registerNative({ ...loginB, displayName: "Rowan Ellis" });
  const direct = await native("conversations/direct", "POST", { userId: userB.user.id }, userA.accessToken);
  assert.equal(direct.status, 201);
  const chat = (await direct.json()).id;
  const samples = ["Meet beside the old trail map.", "I packed a spare camera battery.", "Great. Let's check the forecast first."];
  for (let i = 0; i < 15; i++) {
    const seed = await native("conversations/" + chat + "/messages", "POST",
      { content: samples[i % samples.length], clientMessageId: randomUUID() }, (i % 2 ? userB : userA).accessToken);
    assert.equal(seed.status, 201);
  }
  const browserA = await openChromium({ fakeMedia: true });
  t.after(() => browserA.close());
  const browserB = await openChromium({ fakeMedia: true });
  t.after(() => browserB.close());
  const a = page(browserA), b = page(browserB);
  const chatLink = "#chat/" + chat;
  await Promise.all([a.send("Page.enable"), b.send("Page.enable"), a.send("Performance.enable")]);
  await Promise.all([
    a.size(1440, 860), b.size(390, 844), a.theme("light"), b.theme("dark"),
    a.send("Page.addScriptToEvaluateOnNewDocument", { source: telemetry }),
    b.send("Page.addScriptToEvaluateOnNewDocument", { source: telemetry }),
  ]);
  await Promise.all([a.open(chatLink), b.open(chatLink)]);
  await Promise.all([accountLogin(a, loginA), accountLogin(b, loginB)]);
  await Promise.all([a.ready(), b.ready()]);
  await Promise.all([a.evaluate(telemetry), b.evaluate(telemetry)]);

  function history(user) { return native("calls/history", "GET", undefined, user.accessToken).then(response => response.json()); }
  let lastStart = -Infinity;
  async function start(kind, waitIncoming = true, caller = a) {
    const remaining = 3300 - (performance.now() - lastStart);
    if (remaining > 0) await delay(remaining);
    await caller.evaluate(`(() => {
      window.callAuditObserver?.disconnect();
      window.callAuditFeedback = [];
      const seen = new Set();
      window.callAuditObserver = new MutationObserver(() => {
        const note = document.querySelector(".app-toast")?.textContent;
        const phase = document.querySelector(".call-panel")?.dataset.callPhase;
        const entry = JSON.stringify({ note, phase });
        if ((note || phase) && !seen.has(entry)) {
          seen.add(entry);
          window.callAuditFeedback.push(entry);
        }
      });
      window.callAuditObserver.observe(document.body, { subtree: true, attributes: true, childList: true });
    })()`);
    await caller.click(kind === "voice" ? "Voice call" : "Video call");
    try {
      await caller.phase("ringing");
    } catch (error) {
      const feedback = await caller.evaluate("window.callAuditFeedback");
      throw new Error(kind + " did not ring. Observed states " + JSON.stringify(feedback), { cause: error });
    } finally { await caller.evaluate("window.callAuditObserver?.disconnect()"); }
    lastStart = performance.now();
    if (waitIncoming) await (caller === a ? b : a).phase("incoming");
  }
  async function end(side = a, label = "End call") {
    await side.click(label);
    await Promise.all([a.clear(), b.clear()]);
    await assertCleanup(a);
    await assertCleanup(b);
    await delay(3050);
  }

  await t.test("voice invitation, keyboard focus, audio packets, mute, duration and cleanup", async () => {
    const idle = await frameSample(a);
    await start("voice");
    await screenshot(a, "desktop-outgoing-voice-light");
    await screenshot(b, "mobile-incoming-voice-dark");
    await browserB.key("Tab", 9);
    const focus = await b.evaluate(`(() => {
      const accept=document.querySelector('.call-panel .primary-button');
      accept.focus();
      const panel=document.querySelector('.call-panel').getBoundingClientRect();
      return { focused:document.activeElement===accept, touch:accept.getBoundingClientRect().height>=44,
        fits:panel.left>=0 && panel.right<=innerWidth && panel.bottom<=innerHeight+1, outline:getComputedStyle(accept).outlineStyle };
    })()`);
    assert.deepEqual(focus, { focused: true, touch: true, fits: true, outline: "solid" });
    await b.click("Accept");
    await Promise.all([a.phase("active"), b.phase("active"), a.rtp("audio"), b.rtp("audio")]);
    await a.click("Mute microphone");
    assert.equal(await a.evaluate("callTest.tracks.filter(t=>t.kind==='audio'&&t.readyState==='live').every(t=>!t.enabled)"), true);
    await a.click("Mute microphone");
    assert.equal(await a.evaluate("callTest.tracks.some(t=>t.kind==='audio'&&t.readyState==='live'&&t.enabled)"), true);
    await a.waitFor("!!document.querySelector('[aria-label=\"Call duration\"]')");
    await screenshot(a, "desktop-active-voice-light");
    await screenshot(b, "mobile-active-voice-dark");
    t.diagnostic("Desktop scroll and renderer sample with 15 messages and 60 frames " + JSON.stringify({ idle, voice: await frameSample(a) }));
    await end();
    assert.ok((await history(userA)).calls.some(row => row.kind === "voice" && row.acceptedAt && row.endedAt));
  });

  await t.test("video invitation, live local preview and decoded remote video on both browsers", async () => {
    await start("video");
    await screenshot(b, "mobile-incoming-video-dark");
    await a.waitFor("document.querySelector('[aria-label=\"Your camera preview\"]')?.videoWidth > 0");
    await b.click("Accept");
    await Promise.all([a.phase("active"), b.phase("active"), a.rtp("video"), b.rtp("video")]);
    await a.waitFor("document.querySelector('[aria-label=\"Remote video\"]')?.videoWidth > 0");
    await b.waitFor("document.querySelector('[aria-label=\"Remote video\"]')?.videoWidth > 0");
    await screenshot(a, "desktop-active-video-light");
    await screenshot(b, "mobile-active-video-dark");
    t.diagnostic("Active video desktop scroll and renderer sample " + JSON.stringify(await frameSample(a)));
    await a.size(820, 900);
    await a.waitFor("innerWidth === 820 && innerHeight === 900");
    assert.equal(await a.evaluate(`(() => {
      const {left,right,top,bottom}=document.querySelector('.call-panel').getBoundingClientRect();
      return left>=0 && right<=innerWidth+1 && top>=0 && bottom<=innerHeight+1 &&
        [...document.querySelectorAll('.call-panel button')].every(button=>button.getBoundingClientRect().height>=44);
    })()`), true);
    await screenshot(a, "tablet-active-video-light");
    await a.size(1440, 860);
    await a.waitFor("innerWidth === 1440 && innerHeight === 860");
    await b.click("Turn off camera");
    assert.ok(await b.evaluate("callTest.tracks.some(t=>t.kind==='video' && t.readyState==='live' && !t.enabled)"));
    await b.click("Turn off camera");
    await end(b);
  });

  await t.test("discover an offline invitation on reconnect and record caller cancellation", async () => {
    await b.evaluate(offline);
    await b.text("Offline");
    await start("voice", false);
    assert.equal(await b.evaluate("!!document.querySelector('.call-panel')"), false);
    await b.evaluate(online);
    await b.phase("incoming");
    await end(a, "Cancel call");
    const row = (await history(userB)).calls[0];
    assert.equal(row.endReason, "ended");
    assert.equal(row.acceptedAt, null);
  });

  await t.test("competing tabs share ownership and stale declines resolve as declined", async () => {
    const extra = await browserB.newTab();
    const tab = page(extra);
    try {
      await tab.open(chatLink);
      await tab.ready();
      await start("voice");
      await tab.phase("incoming");
      await Promise.all([b.click("Accept"), tab.click("Accept")]);
      await a.phase("active");
      await a.rtp("audio");
      const phase = "document.querySelector('.call-panel')?.dataset.callPhase ?? null";
      let mounted;
      for (let attempt = 0; attempt < 60; attempt++) {
        mounted = await Promise.all([b.evaluate(phase), tab.evaluate(phase)]);
        if (mounted.includes("active") && mounted.includes(null)) break;
        await delay(100);
      }
      assert.deepEqual(mounted.toSorted(), ["active", null]);
      await end(a);
    } finally {
      if (await a.evaluate("document.querySelector('.call-panel')?.dataset.callPhase==='active'")) await end(a);
      await extra.close();
    }
    await start("voice");
    await end(b, "Decline");
    assert.equal((await history(userA)).calls[0].endReason, "declined");
  });

  // Several full call lifecycles in under a minute share RC3's normal per-account API and socket budget.
  await delay(60_500);

  await t.test("microphone permission and missing hardware are recoverable and camera denial preserves audio", async () => {
    await a.evaluate("callTest.failAudio='NotAllowedError'");
    await a.click("Voice call");
    await a.text("Microphone access was denied.");
    await screenshot(a, "desktop-permission-error-light");
    await a.clear();
    await a.evaluate("callTest.failAudio='NotFoundError'");
    await a.click("Voice call");
    await a.text("No microphone is available.");
    await a.clear();
    await a.evaluate("delete callTest.failAudio;callTest.failVideo='NotAllowedError'");
    await start("video");
    await a.text("Camera access was denied.");
    await b.click("Accept");
    await Promise.all([a.phase("active"), b.phase("active"), a.rtp("audio"), b.rtp("audio")]);
    await end();
    await a.evaluate("delete callTest.failVideo");
  });

  await t.test("socket disconnect and browser reload can recover an eligible accepted call", async () => {
    await start("voice");
    await b.click("Accept");
    await Promise.all([a.phase("active"), b.phase("active")]);
    await a.evaluate(offline);
    await a.phase("reconnecting");
    await screenshot(a, "desktop-reconnecting-light");
    await a.evaluate(online);
    await a.phase("active");
    await a.rtp("audio");
    await b.send("Page.reload");
    await b.phase("reconnecting");
    await b.evaluate(telemetry);
    await screenshot(b, "mobile-reconnecting-dark");
    await b.click("Resume call");
    await Promise.all([a.phase("active"), b.phase("active"), b.rtp("audio")]);
    await end();
  });

  if (process.env.WEB_PHASE6_DISPOSABLE === "1") {
    await t.test("expired invitation becomes a missed call and refuses stale acceptance", async () => {
      assert.equal(backend, "http://127.0.0.1:14480");
      await start("voice");
      const id = (await history(userA)).calls[0].id;
      assert.match(id, /^[a-f0-9-]{36}$/);
      await updateFixture("UPDATE direct_calls SET expires_at=now()-interval '1 second' WHERE id='" + id + "'",
        "chatapp-web6-verification");
      const stale = await native("calls/" + id + "/accept", "POST", undefined, userB.accessToken);
      assert.equal(stale.status, 409);
      await Promise.all([a.clear(), b.clear()]);
      await b.text("Missed call.");
      await screenshot(b, "mobile-missed-call-dark");
      await b.open("#calls");
      await b.text("Missed · Voice");
      await screenshot(b, "mobile-call-history-dark");
      await a.open("#calls");
      await a.text("No answer · Voice");
      await screenshot(a, "desktop-call-history-light");
      await Promise.all([a.open(chatLink), b.open(chatLink)]);
      await Promise.all([a.ready(), b.ready()]);
    });

    await t.test("API restart ends connected media and history identifies interruption", async () => {
      // The other peer's socket starts this independent case after the missed invitation.
      await start("voice", true, b);
      await a.click("Accept");
      await Promise.all([a.phase("active"), b.phase("active"), a.rtp("audio")]);
      await restartFixtureApi("chatapp-web6-verification");
      await Promise.all([a.clear(), b.clear()]);
      await Promise.all([assertCleanup(a), assertCleanup(b)]);
      await a.open("#calls");
      await a.text("Interrupted · Voice");
      await a.open(chatLink);
      await a.ready();
    });
  }

  await t.test("session revocation clears the pending call and prevents reopening it", async () => {
    await start("voice");
    const revoked = await native("auth/logout-all", "POST", undefined, userB.accessToken);
    assert.equal(revoked.status, 204);
    await b.clear();
    await b.send("Page.reload");
    await b.waitFor("!!document.querySelector('.auth-form')");
    assert.equal(await b.evaluate("!!document.querySelector('.call-panel')"), false);
    await a.click("Cancel call");
    await a.clear();
  });
});
