import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { account, backend, native, registerNative, web } from "../support/accounts.mjs";
import { openChromium } from "../support/chromium.mjs";

const number = (name, fallback, minimum, maximum) => {
  const value = Number(process.env[name] ?? fallback);
  assert.ok(Number.isInteger(value) && value >= minimum && value <= maximum, name);
  return value;
};

const rounds = number("WEB_CALL_ROUNDS", 7, 3, 12);
const frameCount = number("WEB_CALL_FRAMES", 60, 30, 180);
const output = process.env.WEB_CALL_PROFILE_PATH;
const forceRelay = process.env.WEB_CALL_FORCE_RELAY === "1";

function installTelemetry(relayOnly) {
  const peers = [];
  const tracks = [];
  const profile = { peers, tracks, iceErrors: [], commits: 0, workspaceMatches: 0, workspaceRenders: 0 };
  window.videoAudit = profile;
  const NativePeer = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends NativePeer {
    constructor(config) {
      super(relayOnly ? { ...config, iceTransportPolicy: "relay" } : config);
      peers.push(this);
      if (relayOnly) this.addEventListener("icecandidateerror", event => {
        profile.iceErrors.push({ code: event.errorCode, message: event.errorText });
      });
    }
  };

  const media = navigator.mediaDevices;
  const capture = media.getUserMedia.bind(media);
  media.getUserMedia = async constraints => {
    const stream = await capture(constraints);
    tracks.push(...stream.getTracks());
    return stream;
  };

  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    inject: () => 1,
    onCommitFiberUnmount() {},
    onCommitFiberRoot(_id, root) {
      profile.commits++;
      let node = root.current;
      while (node) {
        if (typeof node.memoizedProps?.checkSession === "function" && typeof node.memoizedProps?.onSignedOut === "function") {
          profile.workspaceMatches++;
          if (node.flags & 1) profile.workspaceRenders++;
          return;
        }
        if (node.child) { node = node.child; continue; }
        while (node && !node.sibling) node = node.return;
        if (node) node = node.sibling;
      }
    },
  };
}

async function transportStats() {
  const reports = await Promise.all(window.videoAudit.peers.filter(peer => peer.connectionState === "connected").map(peer => peer.getStats()));
  return reports.flatMap(report => [...report.values()]
    .filter(value => (value.type === "inbound-rtp" || value.type === "outbound-rtp") && (value.kind === "video" || value.kind === "audio"))
    .map(value => ({ type: value.type, kind: value.kind, bytes: value.bytesReceived ?? value.bytesSent ?? 0,
      frames: value.framesDecoded ?? value.framesEncoded ?? 0, width: value.frameWidth, height: value.frameHeight,
      decodeSeconds: value.totalDecodeTime })));
}

async function candidateTypes() {
  const reports = await Promise.all(window.videoAudit.peers.filter(peer => peer.connectionState === "connected").map(peer => peer.getStats()));
  return reports.flatMap(report => [...report.values()].filter(row => row.type === "transport" && row.selectedCandidatePairId).map(transport => {
    const pair = report.get(transport.selectedCandidatePairId);
    return { local: report.get(pair?.localCandidateId)?.candidateType, remote: report.get(pair?.remoteCandidateId)?.candidateType };
  }));
}
const countReact = "(({commits,workspaceMatches,workspaceRenders})=>({commits,workspaceMatches,workspaceRenders}))(window.videoAudit)";
const action = label => "[...document.querySelectorAll('button')].find(button=>!button.disabled && (button.getAttribute('aria-label')===" +
  JSON.stringify(label) + " || button.textContent.trim()===" + JSON.stringify(label) + "))";
const prep = "(" + installTelemetry.toString() + ")(" + forceRelay + ")";
const statsExpr = "(" + transportStats.toString() + ")()";
const candidateExpr = "(" + candidateTypes.toString() + ")()";

function wrap(browser) {
  return { ...browser,
    click: async label => { await browser.waitFor("!!" + action(label)); await browser.evaluate(action(label) + ".click()"); },
    phase: phase => browser.waitFor("document.querySelector('.call-panel')?.dataset.callPhase===" + JSON.stringify(phase)),
    stats: () => browser.evaluate(statsExpr),
  };
}

async function login(browser, login, chat, width, height) {
  await browser.send("Security.setIgnoreCertificateErrors", { ignore: true });
  await browser.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 500 });
  await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" },
    { name: "prefers-reduced-motion", value: "reduce" }] });
  await browser.send("Page.addScriptToEvaluateOnNewDocument", { source: prep });
  await browser.send("Page.navigate", { url: web + "/#chat/" + chat });
  try {
    await browser.waitFor("!!document.querySelector('.auth-form')");
  } catch (error) {
    const page = await browser.evaluate("({origin:location.origin,body:document.body?.innerText.slice(0,150),scripts:[...document.scripts].map(script=>script.getAttribute('src')).filter(Boolean).slice(0,5)})");
    throw new Error("Cannot open the benchmark sign-in page: " + JSON.stringify(page), { cause: error });
  }
  for (const [selector, value] of [["[autocomplete=username]", login.username], ["[type=password]", login.password]]) {
    await browser.evaluate("(() => {const input=document.querySelector('.auth-form input" + selector + "');" +
      "Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input," + JSON.stringify(value) +
      ");input.dispatchEvent(new Event('input',{bubbles:true}));})()");
  }
  await browser.evaluate("document.querySelector('.auth-submit').click()");
  await browser.waitFor("!!document.querySelector('.chat-connection .is-online')");
  await browser.waitFor("document.querySelectorAll('.message-line').length >= 15");
  assert.equal(await browser.evaluate("typeof window.videoAudit"), "object");
}

const nearest = (values, fraction) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
const round = value => Math.round(value * 10) / 10;

async function sample(browser, scroll = true) {
  const getMetrics = async () => Object.fromEntries((await browser.send("Performance.getMetrics")).metrics.map(({ name, value }) => [name, value]));
  const before = await getMetrics();
  const beforeReact = await browser.evaluate(countReact);
  const began = performance.now();
  const result = await browser.evaluate("new Promise(resolve => {" +
    "const stage=document.querySelector('.message-scroll'), intervals=[], video=[...document.querySelectorAll('.call-stage video')];" +
    "const mediaEvents={};const types=['timeupdate','resize','playing','waiting','loadedmetadata'];" +
    "const count=event=>{mediaEvents[event.type]=(mediaEvents[event.type]??0)+1;};" +
    "for(const player of video) for(const type of types) player.addEventListener(type,count);" +
    "const quality=()=>video.map(player=>{const {totalVideoFrames,droppedVideoFrames}=player.getVideoPlaybackQuality();return{totalVideoFrames,droppedVideoFrames};});" +
    "const beforeQuality=quality();const first=stage.scrollTop;let last,frame=0,span=0;" +
    "function step(now){if(last!==undefined)intervals.push(now-last);last=now;" +
    "if(" + scroll + ")stage.scrollTop=(stage.scrollHeight-stage.clientHeight)*frame/" + frameCount + ";" +
    "if(++frame<=" + frameCount + ")requestAnimationFrame(step);else{" +
    "span=stage.scrollHeight-stage.clientHeight;const qualityDelta=quality().map((value,index)=>({presented:value.totalVideoFrames-beforeQuality[index].totalVideoFrames,dropped:value.droppedVideoFrames-beforeQuality[index].droppedVideoFrames}));" +
    "for(const player of video) for(const type of types) player.removeEventListener(type,count);stage.scrollTop=first;" +
    "resolve({intervals,qualityDelta,mediaEvents,span});}}" +
    "requestAnimationFrame(step);})");
  const elapsed = performance.now() - began;
  const after = await getMetrics();
  const afterReact = await browser.evaluate(countReact);
  assert.ok(!scroll || result.span > 100, "scroll fixture has enough overflow");
  return { ...result,
    rendererTaskPercent: round(100_000 * (after.TaskDuration - before.TaskDuration) / elapsed),
    layoutCount: after.LayoutCount - before.LayoutCount, styleCount: after.RecalcStyleCount - before.RecalcStyleCount,
    layoutMs: round((after.LayoutDuration - before.LayoutDuration) * 1000),
    styleMs: round((after.RecalcStyleDuration - before.RecalcStyleDuration) * 1000),
    jsHeapMiB: round(after.JSHeapUsedSize / 1024 ** 2),
    reactCommits: afterReact.commits - beforeReact.commits, workspaceRenders: afterReact.workspaceRenders - beforeReact.workspaceRenders,
  };
}

function summarize(windows) {
  const intervals = windows.flatMap(result => result.intervals);
  return { count: intervals.length, medianMs: round(nearest(intervals, .5)), p95Ms: round(nearest(intervals, .95)),
    slowFrames: intervals.filter(value => value > 25).length,
    rendererTaskPercentMedian: nearest(windows.map(row => row.rendererTaskPercent), .5),
    layoutMsMedian: nearest(windows.map(row => row.layoutMs), .5),
    styleMsMedian: nearest(windows.map(row => row.styleMs), .5),
    workspaceRenders: windows.reduce((sum, row) => sum + row.workspaceRenders, 0),
    reactCommits: windows.reduce((sum, row) => sum + row.reactCommits, 0),
  };
}

async function profile() {
  assert.ok(/^https:\/\/127\.0\.0\.1:\d+$/.test(web ?? "") && /^http:\/\/127\.0\.0\.1:\d+$/.test(backend ?? ""),
    "Set WEB_TEST_ORIGIN and RC3_API_URL to loopback fixture URLs");
  const loginA = account(), loginB = account();
  const userA = await registerNative({ ...loginA, displayName: "Maya Chen" });
  const userB = await registerNative({ ...loginB, displayName: "Rowan Ellis" });
  const direct = await native("conversations/direct", "POST", { userId: userB.user.id }, userA.accessToken);
  assert.equal(direct.status, 201, "direct conversation");
  const chat = (await direct.json()).id;
  const messages = ["Meet beside the old trail map.", "I packed a spare camera battery.", "Great. Let's check the forecast first."];
  for (let index = 0; index < 15; index++) {
    const reply = await native("conversations/" + chat + "/messages", "POST",
      { content: messages[index % messages.length], clientMessageId: randomUUID() }, (index % 2 ? userB : userA).accessToken);
    assert.equal(reply.status, 201, "synthetic message");
  }
  let a, b;
  try {
    a = wrap(await openChromium({ fakeMedia: true }));
    b = wrap(await openChromium({ fakeMedia: true }));
    await Promise.all([login(a, loginA, chat, 1440, 860), login(b, loginB, chat, 390, 844), a.send("Performance.enable")]);
    const initialReact = await a.evaluate(countReact);
    const runs = {};
    const collect = async (scenario, count = rounds, scroll = true) => {
      await sample(a, scroll);
      for (let run = 0; run < count; run++) (runs[scenario] ??= []).push(await sample(a, scroll));
    };
    const paths = [];
    async function call(kind) {
      await a.click(kind === "voice" ? "Voice call" : "Video call");
      await Promise.all([a.phase("ringing"), b.phase("incoming")]);
      await b.click("Accept");
      try {
        await Promise.all([a.phase("active"), b.phase("active")]);
      } catch (error) {
        if (forceRelay) {
          const peers = await Promise.all([a, b].map(browser => browser.evaluate(`(async () => ({
            errors: videoAudit.iceErrors,
            peers: await Promise.all(videoAudit.peers.map(async peer => {
              const stats = [...(await peer.getStats()).values()];
              const candidates = direction => stats.filter(row => row.type === direction + "-candidate" &&
                row.candidateType === "relay").map(({ protocol, relayProtocol }) => ({ protocol, relayProtocol }));
              const pairs = stats.filter(row => row.type === "candidate-pair").map(
                ({ state, requestsSent, responsesReceived }) => ({ state, requestsSent, responsesReceived }));
              return { ice: peer.iceConnectionState, gathering: peer.iceGatheringState,
                localRelay: candidates("local"), remoteRelay: candidates("remote"), pairs };
            })),
          }))()`)));
          console.error("Relay ICE diagnostic " + JSON.stringify(peers));
        }
        throw error;
      }
      const media = row => row.type === "inbound-rtp" && row.kind === (kind === "voice" ? "audio" : "video") &&
        row.bytes > 0 && (kind === "voice" || row.frames > 0);
      for (let retry = 0; retry < 70; retry++) {
        const [statsA, statsB] = await Promise.all([a.stats(), b.stats()]);
        if (!statsA.some(media) || !statsB.some(media)) { await delay(100); continue; }
        const selected = await Promise.all([a.evaluate(candidateExpr), b.evaluate(candidateExpr)]);
        if (forceRelay) {
          for (const peer of selected) assert.ok(peer.length > 0 && peer.every(pair => pair.local === "relay" && pair.remote === "relay"),
            "both selected ICE candidate endpoints must be relays");
        }
        paths.push({ kind, selected });
        return;
      }
      assert.fail("both browsers receive WebRTC media");
    }
    const teardown = [];
    async function end(kind) {
      await a.click("End call");
      const clean = "videoAudit.peers.every(peer=>peer.connectionState==='closed'&&!peer.ontrack&&!peer.onicecandidate&&!peer.onconnectionstatechange)" +
        "&&videoAudit.tracks.every(track=>track.readyState==='ended'&&!track.onended)&&!document.querySelector('.call-panel')";
      await Promise.all([a.waitFor(clean), b.waitFor(clean)]);
      teardown.push({ kind, resourceCounts: await Promise.all([a, b].map(browser => browser.evaluate(
        "({createdPeers:videoAudit.peers.length,capturedTracks:videoAudit.tracks.length})"))) });
      await delay(3300);
      await a.send("HeapProfiler.collectGarbage");
      teardown.at(-1).aRetainedJSHeapMiB = round((await a.send("Runtime.getHeapUsage")).usedSize / 1024 ** 2);
    }
    async function diagnostics(css) {
      await a.evaluate("document.getElementById('video-audit-css')?.remove();if(" + JSON.stringify(Boolean(css)) + "){const a=document.createElement('style');a.id='video-audit-css';a.textContent=" + JSON.stringify(css) + ";document.head.append(a);}");
    }
    async function captureCall(kind) {
      const directory = process.env.WEB_CALL_SCREENSHOTS;
      if (!directory) return;
      await mkdir(directory, { recursive: true });
      async function capture(target, name) {
        await target.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
        const image = await target.send("Page.captureScreenshot", { format: "png", fromSurface: true });
        await writeFile(join(directory, name + ".png"), Buffer.from(image.data, "base64"));
      }
      await capture(a, "desktop-active-" + kind + "-light");
      const features = value => [{ name: "prefers-color-scheme", value }, { name: "prefers-reduced-motion", value: "reduce" }];
      await b.send("Emulation.setEmulatedMedia", { features: features("dark") });
      await capture(b, "mobile-active-" + kind + "-dark");
      await b.send("Emulation.setEmulatedMedia", { features: features("light") });
    }
    await collect("idle");
    await call("voice");
    await captureCall("voice");
    await collect("voice");
    await end("voice");
    await call("video");
    await captureCall("video");
    const videoBefore = await a.stats();
    await collect("video");
    const videoAfter = await a.stats();
    if (process.env.WEB_CALL_DIAGNOSTICS === "1") {
      await collect("videoNoScroll", 3, false);
      await diagnostics(".call-self{visibility:hidden!important}");
      await collect("videoWithoutLocalPreviewPaint", 3);
      await diagnostics(".call-stage{visibility:hidden!important}");
      const hiddenBefore = await a.stats();
      await collect("videoWithoutStagePaint", 3);
      const hiddenAfter = await a.stats();
      assert.ok(hiddenAfter.some(after => after.kind === "video" && after.bytes > (hiddenBefore.find(before => before.type === after.type && before.kind === after.kind)?.bytes ?? 0)),
        "diagnostic styles preserve live video transport");
      await diagnostics(".chat-header,.composer,.call-panel{backdrop-filter:none!important}");
      await collect("videoWithoutBackdropFilters", 3);
      await diagnostics("");
    }
    if (process.env.WEB_CALL_DIAGNOSTICS === "compositing") {
      const cases = {
        previewLayer: ".call-panel .call-stage > .call-self{transform:translateZ(0) scaleX(-1)!important}",
        previewNoMirror: ".call-panel .call-stage > .call-self{transform:none!important}",
        stageLayer: ".call-panel .call-stage{transform:translateZ(0)!important}",
        stageContainment: ".call-panel .call-stage{contain:layout paint style!important}",
        previewLayerIsolation: ".call-panel .call-stage > .call-self{will-change:transform;transform:translateZ(0) scaleX(-1)!important;contain:paint!important}",
      };
      for (const [name, css] of Object.entries(cases)) {
        await diagnostics(css);
        await collect(name, 3);
      }
      await diagnostics("");
    }
    await end("video");
    for (const kind of ["voice", "video"]) { await call(kind); await end(kind); }
    const summary = Object.fromEntries(Object.entries(runs).map(([scenario, results]) => [scenario, summarize(results)]));
    const evidence = { summary, settings: { scenarioRounds: rounds, framesPerRound: frameCount, desktop: [1440, 860],
      otherPeer: [390, 844], seededMessages: 15, browser: await a.send("Browser.getVersion"),
      platform: process.platform, forceRelay, reactInstrumentationMatchedWorkspace: initialReact.workspaceMatches > 0 },
      videoBefore, videoAfter, paths, cleanup: teardown, samples: runs };
    if (output) await writeFile(output, JSON.stringify(evidence, null, 2) + "\n", "utf8");
    process.stdout.write(JSON.stringify({ summary, settings: evidence.settings, videoBefore, videoAfter, paths, cleanup: teardown }, null, 2) + "\n");
  } finally {
    await Promise.allSettled([a?.close(), b?.close()]);
  }
}

await profile();
