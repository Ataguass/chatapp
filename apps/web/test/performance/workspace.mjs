import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { openChromium } from "../support/chromium.mjs";

const [app = process.cwd(), output = "workspace-benchmark.json", requestedRuns = "6"] = process.argv.slice(2);
const runs = Number(requestedRuns);
const profilePrepend = process.env.WEB_PROFILE_PREPEND === "1";
assert.ok(Number.isInteger(runs) && runs > 0 && runs <= 30);
const root = resolve(app, "../..");
const { Server } = createRequire(resolve(root, "server/package.json"))("socket.io");
const port = 14308;
const target = 14309;
const origin = "http://127.0.0.1:" + port;
const fixedTime = Date.parse("2026-11-28T12:00:00Z");
const session = { id: "actor-test", displayName: "Maya Chen", username: "mayac", avatarUrl: null, bio: "", createdAt: new Date(fixedTime).toISOString() };
const peer = { ...session, id: "peer-test", displayName: "Elliot Rivera", username: "erivera" };
const id = value => "60000000-0000-4000-8000-" + String(value).padStart(12, "0");
const mainChat = id(1);
const alternateChat = id(2);
const historyCounts = [100, 500, 1000, 5000];
const inboxCounts = [25, 150, 500];
const avatarPath = "/api/backend/users/" + peer.id + "/avatar";
const avatar = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5+dO4AAAAASUVORK5CYII=", "base64");
const content = [
  "I’ll be at the trailhead at nine. Ping me from the north entrance.",
  "The draft is ready for review. I left a note on the second section.",
  "Great, I’ll take care of the last item and bring the updated checklist.",
  "See you there!",
  "Thanks for checking. Let’s leave some space between the visits so nobody has to rush.",
];
const chats = Array.from({ length: 500 }, (_, i) => {
  const name = i === 1 ? "Weekend walking club" : "Conversation " + String(i + 1).padStart(3, "0");
  const contact = i === 0 ? peer : { ...peer, id: "contact-" + i, avatarUrl: i % 5 === 0 ? avatarPath : null, username: "contact" + i, displayName: name };
  const group = i === 1 || i % 3 === 2;
  return { id: id(i + 1), type: group ? "group" : "direct", title: group ? name : null,
    createdAt: session.createdAt, participants: [session, contact] };
});

function message(chat, index) {
  const author = chat === mainChat ? peer.id : chats[1].participants[1].id;
  return {
    id: id((chat === mainChat ? 10000 : 20000) + index),
    position: String(index), conversationId: chat, senderId: Math.floor(index / 2) % 2 ? author : session.id,
    type: "text", content: "Message " + index + " · " + content[index % content.length],
    createdAt: new Date(fixedTime + index * 90_000).toISOString(),
    attachment: null, clientMessageId: "synthetic-" + index, reactions: [],
    editedAt: null, deletedAt: null, replyToMessageId: null, replyTo: null,
  };
}

const data = new Map([[mainChat, Array.from({ length: 5000 }, (_, i) => message(mainChat, i + 1))],
  [alternateChat, Array.from({ length: 50 }, (_, i) => message(alternateChat, i + 1))]]);
const socketToken = "synthetic-test-token";
let inboxSize = inboxCounts[0];
let avatarRequests = 0;
let eventIndex = 0;

function json(response, data, statusCode = 200) {
  response.writeHead(statusCode, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(data));
}

const proxy = createServer((req, res) => {
  const url = new URL(req.url, origin);
  const path = url.pathname;
  if (path === "/api/session") return json(res, session);
  if (path === "/api/socket-token") return json(res, { accessToken: socketToken, accessExpiresAt: Date.now() + 3_600_000 });
  if (path === avatarPath) {
    ++avatarRequests;
    res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
    return res.end(avatar);
  }
  if (path === "/__benchmark-event") {
    const event = url.searchParams.get("type");
    if (event === "incoming") {
      const incoming = message(mainChat, 5001 + eventIndex++);
      data.get(mainChat).push({ ...incoming, senderId: peer.id });
      socketServer.emit("message:new", { ...incoming, senderId: peer.id });
    } else if (event === "reaction") {
      socketServer.emit("message:reaction", { conversationId: mainChat, messageId: id(15000), userId: peer.id, count: 1, emoji: "👍", active: true });
    } else if (event === "typing") socketServer.emit("typing:start", { conversationId: mainChat, userId: peer.id });
    else if (event === "receipt") {
      const readAt = new Date().toISOString();
      socketServer.emit("conversation:read", { conversationId: mainChat, userId: peer.id, lastReadMessageId: id(15000), readAt });
    } else if (event === "unread") {
      const incoming = message(alternateChat, 51);
      data.get(alternateChat).push({ ...incoming, senderId: chats[1].participants[1].id });
      socketServer.emit("message:new", { ...incoming, senderId: chats[1].participants[1].id });
    } else if (event === "conversation") {
      socketServer.emit("conversation:created", { ...chats[2], id: id(1001), title: "New project chat" });
    } else return json(res, { error: "invalid_event" }, 400);
    return json(res, { ok: true });
  }
  if (path === "/api/backend/conversations/page") {
    const cursor = Number(url.searchParams.get("cursor") ?? "0");
    const end = Math.min(cursor + 100, inboxSize);
    return json(res, { conversations: chats.slice(cursor, end), nextCursor: end < inboxSize ? String(end) : null });
  }
  const history = /^\/api\/backend\/conversations\/([^/]+)\/(messages|sync|read-cursors|delivery-cursors)$/.exec(path);
  if (history) {
    const rows = data.get(history[1]) ?? [];
    if (history[2] === "messages") {
      const cursor = url.searchParams.get("before");
      const end = cursor ? rows.findIndex(row => row.id === cursor) : rows.length;
      if (end < 0) return json(res, { error: "invalid_cursor" }, 400);
      const from = Math.max(0, end - 50);
      return json(res, { messages: rows.slice(from, end), nextCursor: from ? rows[from].id : null });
    }
    if (history[2] === "sync") return json(res, { cursor: String(rows.length), messages: [], removedMessageIds: [], hasMore: false });
    return json(res, []);
  }
  if (path.startsWith("/api/")) return json(res, {});
  const upstream = request({ hostname: "127.0.0.1", port: target, path: req.url, method: req.method, headers: req.headers }, upstream => {
    res.writeHead(upstream.statusCode, upstream.headers);
    upstream.pipe(res);
  });
  upstream.on("error", () => { if (!res.headersSent) json(res, {}, 503); else res.destroy(); });
  req.pipe(upstream);
});

const socketServer = new Server(proxy, { serveClient: false, transports: ["polling", "websocket"] });
socketServer.use((socket, next) => next(socket.handshake.auth.token === socketToken ? undefined : new Error("invalid fixture token")));
socketServer.on("connection", socket => socket.on("conversation:join", (_message, acknowledge) => acknowledge?.({ ok: true })));

await new Promise((resolve, reject) => proxy.once("error", reject).listen(port, "127.0.0.1", resolve));
const next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(target)],
  { cwd: app, stdio: "inherit", windowsHide: true });
const nextClosed = once(next, "exit");
let browser;

// Run timing in the page to avoid counting the DevTools polling interval in the milestones.
function pageHelpers() {
  function waitFor(condition, timeout = 12_000) {
    return new Promise((resolve, reject) => {
      let timer;
      const observer = new MutationObserver(check);
      function clear() { observer.disconnect(); clearTimeout(timer); }
      function check() {
        if (condition()) { clear(); resolve(performance.now()); }
      }
      timer = setTimeout(() => { clear(); reject(new Error("Workspace milestone did not become visible.")); }, timeout);
      observer.observe(document, { childList: true, subtree: true, characterData: true, attributes: true });
      check();
    });
  }
  function afterPaint() { return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now())))); }
  window.workspaceBench = {
    waitFor, afterPaint, timings: {},
    rows: () => document.querySelectorAll(".message-line:not(.pending-line)").length,
    conversations: () => document.querySelectorAll(".conversation-row").length,
    messages: () => document.querySelector(".message-scroll"),
    async older(until, checkAnchor) {
      const samples = [];
      while (this.rows() < until) {
        const listed = this.rows();
        const scroller = this.messages();
        scroller.scrollTop = checkAnchor ? 350 : 0;
        await afterPaint();
        const button = [...scroller.querySelectorAll("button")].find(button => button.textContent === "Load earlier messages");
        if (!button) throw new Error("Missing older messages button after " + listed + " rows");
        const row = scroller.querySelector(".message-line");
        const top = checkAnchor ? row?.getBoundingClientRect().top : 0;
        const started = performance.now();
        button.click();
        const added = await waitFor(() => this.rows() === listed + 50);
        const drift = checkAnchor ? Math.abs(row.getBoundingClientRect().top - top) : null;
        samples.push({ duration: added - started, drift });
      }
      return samples;
    },
    async scroll() {
      const node = this.messages();
      const max = node.scrollHeight - node.clientHeight;
      const samples = [];
      let last;
      for (let frame = 0; frame <= 45; frame++) {
        const now = await new Promise(resolve => requestAnimationFrame(resolve));
        if (last !== undefined) samples.push(now - last);
        last = now;
        node.scrollTop = max * frame / 45;
      }
      return samples;
    },
    async change(action, condition) {
      const started = performance.now();
      await action();
      await waitFor(condition);
      return await afterPaint() - started;
    },
    input(input, value) {
      const proto = input instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    },
  };
  const capture = new MutationObserver(() => {
    const timings = window.workspaceBench.timings;
    if (!timings.inbox && window.workspaceBench.conversations() === Number(new URL(location.href).searchParams.get("inbox")))
      timings.inbox = performance.now();
    if (!timings.initialHistory && window.workspaceBench.rows() === 50) timings.initialHistory = performance.now();
    if (timings.inbox && timings.initialHistory) capture.disconnect();
  });
  capture.observe(document, { childList: true, subtree: true });
}

function stats(values) {
  const sorted = values.toSorted((left, right) => left - right);
  return {
    samples: sorted.length,
    median: (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2,
    p95: sorted[Math.ceil(sorted.length * .95) - 1],
  };
}

try {
  for (let iteration = 0; iteration < 80; iteration++) {
    if ((await fetch(origin).catch(() => null))?.ok) break;
    if (iteration === 79) throw new Error("Production Next server did not start");
    await delay(100);
  }
  browser = await openChromium();
  const { send, evaluate, waitFor } = browser;
  await send("Performance.enable");
  await send("Network.enable");
  await send("Network.setCacheDisabled", { cacheDisabled: true });
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: "(" + pageHelpers.toString() + ")()" });
  const samples = [];
  for (let run = 0; run < runs; run++) {
    data.get(mainChat).splice(5000);
    data.get(alternateChat).splice(50);
    avatarRequests = 0;
    eventIndex = 0;
    inboxSize = inboxCounts[run % inboxCounts.length];
    await send("Page.navigate", { url: origin + "/?inbox=" + inboxSize + "&run=" + run + "#chat/" + mainChat });
    await waitFor("workspaceBench?.rows() === 50 && workspaceBench.conversations() === " + inboxSize +
      " && !!document.querySelector('.chat-connection .is-online')");
    const initial = await evaluate("({...workspaceBench.timings, jsBytes:performance.getEntriesByType('resource').filter(e=>new URL(e.name).pathname.endsWith('.js')).reduce((n,e)=>n+e.encodedBodySize,0)})");
    const views = {};
    for (const count of historyCounts) {
      let prepend;
      let pages;
      if (profilePrepend && count === 5000) {
        pages = await evaluate("workspaceBench.older(4950,false)");
        const metrics = async () => Object.fromEntries((await send("Performance.getMetrics")).metrics.map(({ name, value }) => [name, value]));
        const before = await metrics();
        if (run === 0) {
          await send("Profiler.enable");
          await send("Profiler.start");
        }
        pages.push(...await evaluate("workspaceBench.older(5000,false)"));
        if (run === 0) {
          const { profile } = await send("Profiler.stop");
          await writeFile(output + ".cpuprofile", JSON.stringify(profile));
        }
        const after = await metrics();
        prepend = Object.fromEntries(["ScriptDuration", "LayoutDuration", "RecalcStyleDuration", "TaskDuration"]
          .map(name => [name, Math.round((after[name] - before[name]) * 1000)]));
      } else pages = await evaluate("workspaceBench.older(" + count + "," + (count === 100) + ")");
      if (count === 100) assert.ok(pages[0].drift < 2, "Prepending history kept the original row within two pixels");
      const scroll = await evaluate("workspaceBench.scroll()");
      const metrics = Object.fromEntries((await send("Performance.getMetrics")).metrics.map(metric => [metric.name, metric.value]));
      views[count] = {
        pages, frameMs: stats(scroll), jsHeapMiB: metrics.JSHeapUsedSize / 1024 ** 2, nodes: metrics.Nodes,
        ...(prepend ? { prepend } : {}),
      };
    }
    const actions = await evaluate('(' + (async function () {
      const b = window.workspaceBench;
      const event = type => fetch("/__benchmark-event?type=" + type).then(response => {
        if (!response.ok) throw new Error("Could not deliver fixture event " + type);
      });
      const latest = () => [...b.messages().querySelectorAll(".message-line:not(.pending-line)")].at(-1);
      const typing = await b.change(() => event("typing"), () => document.querySelector(".chat-heading .is-typing"));
      const reaction = await b.change(() => event("reaction"), () => latest()?.querySelector(".message-reactions"));
      const receipt = await b.change(() => event("receipt"), () => latest()?.querySelector('[aria-label="Read"]'));
      const incoming = await b.change(() => event("incoming"), () => b.rows() === 5001);
      const unread = await b.change(() => event("unread"), () => document.querySelector(".unread-count")?.textContent === "1");
      const added = await b.change(() => event("conversation"), () => [...document.querySelectorAll(".conversation-title")].some(title => title.textContent === "New project chat"));
      const searchBox = document.querySelector('[aria-label="Search conversations"]');
      const search = await b.change(() => b.input(searchBox, "Weekend walking club"), () => b.conversations() === 1);
      const selection = await b.change(() => document.querySelector(".conversation-row").click(), () =>
        document.querySelector(".chat-heading h2")?.textContent === "Weekend walking club" && b.rows() === 50);
      const composer = document.querySelector(".composer textarea");
      const draft = await b.change(() => b.input(composer, "I’ll bring a map for the group."), () => !!document.querySelector(".conversation-preview.is-draft"));
      const clear = await b.change(() => b.input(searchBox, ""), () => b.conversations() > 1);
      const reselect = await b.change(() => [...document.querySelectorAll(".conversation-row")].find(button => button.textContent.includes("Elliot Rivera")).click(), () =>
        document.querySelector(".chat-heading h2")?.textContent === "Elliot Rivera" && b.rows() === 5001);
      return { typing, reaction, receipt, incoming, unread, added, search, selection, draft, clear, reselect };
    }).toString() + ')()');
    samples.push({ inboxSize, initial, views, actions, avatarRequests });
    await writeFile(output, JSON.stringify({ browser: (await send("Browser.getVersion")).product,
      method: "production Next.js, authentic local Socket.IO client/server, synthetic RC3-shaped HTTP responses, 50-row history pages, headless Edge software compositor, 1440×900", samples,
    }, null, 2) + "\n");
    console.log("Completed workspace benchmark run " + (run + 1) + "/" + runs + " with " + inboxSize + " inbox rows.");
  }
} finally {
  await browser?.close();
  socketServer.disconnectSockets(true);
  proxy.closeAllConnections();
  await new Promise(resolve => socketServer.close(resolve));
  if (next.exitCode === null && process.platform === "win32") {
    const stop = spawn("taskkill.exe", ["/PID", String(next.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    await once(stop, "exit");
  } else if (next.exitCode === null) next.kill();
  await Promise.race([nextClosed, delay(3000)]);
}
