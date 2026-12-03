import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function openChromium(options = {}) {
  const executable = process.env.WEB_TEST_BROWSER ?? [
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].find(existsSync);
  if (!executable) throw new Error("Set WEB_TEST_BROWSER to an installed Chromium-family browser");
  const profile = options.profile ?? await mkdtemp(join(tmpdir(), "chatapp-web-"));
  const devToolsPort = join(profile, "DevToolsActivePort");
  if (options.profile) await rm(devToolsPort, { force: true });
  const browser = spawn(executable, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-extensions",
    "--disable-background-networking", "--disable-component-update", "--disable-sync",
    ...(options.fakeMedia ? ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] : []),
    "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank"], { stdio: "ignore", windowsHide: true });
  const done = once(browser, "close").catch(() => undefined);
  let socket;
  const pending = new Map();
  const events = new Map();
  let nextId = 0;
  async function close() {
    if (socket?.readyState === WebSocket.OPEN) {
      // The Windows launcher can exit before the actual browser does.
      const disconnected = once(socket, "close");
      try {
        socket.send(JSON.stringify({ id: Number.MAX_SAFE_INTEGER, method: "Browser.close" }));
        await Promise.race([disconnected, delay(5000)]);
      } finally {
        socket.close();
      }
    } else {
      socket?.close();
    }
    if (browser.pid && browser.exitCode === null) browser.kill();
    await Promise.race([done, delay(3000)]);
    if (!options.profile) await rm(profile, { force: true, recursive: true, maxRetries: 5, retryDelay: 150 });
  }
  try {
    let port;
    for (let i = 0; i < 90; i++) {
      try { port = (await readFile(devToolsPort, "utf8")).split(/\r?\n/)[0]; break; }
      catch { await delay(100); }
    }
    if (!port) throw new Error("Browser DevTools was not ready");
    const tabs = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
    socket = new WebSocket(tabs.find(tab => tab.type === "page").webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", reject, { once: true });
    });
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) {
        const call = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) call?.reject(new Error(message.error.message));
        else call?.resolve(message.result);
      } else events.get((message.sessionId ?? "") + ":" + message.method)?.(message.params);
    });
    socket.addEventListener("close", () => {
      for (const call of pending.values()) call.reject(new Error("Browser DevTools closed"));
      pending.clear();
    });
    function send(method, params = {}, sessionId) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params, sessionId }));
      });
    }
    async function evaluate(expression, sessionId) {
      const response = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (response.exceptionDetails) {
        const detail = response.exceptionDetails.exception?.description?.split("\n", 1)[0] ?? response.exceptionDetails.text;
        throw new Error("Browser condition or action threw: " + detail);
      }
      return response.result.value;
    }
    async function waitFor(expression, sessionId) {
      for (let i = 0; i < 150; i++) {
      if (await evaluate(expression, sessionId)) return;
        await delay(100);
      }
      throw new Error("Timed out waiting for browser condition: " + expression);
    }
    async function key(key, windowsVirtualKeyCode) {
      const text = key === "Enter" ? "\r" : undefined;
      await send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown",
        key, code: key, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode, text, unmodifiedText: text });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode });
    }
    async function newTab() {
      const { targetId } = await send("Target.createTarget", { url: "about:blank", background: true });
      const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
      await send("Page.enable", {}, sessionId);
      return {
        send: (method, params) => send(method, params, sessionId),
        evaluate: expression => evaluate(expression, sessionId),
        waitFor: expression => waitFor(expression, sessionId),
        close: () => send("Target.closeTarget", { targetId }),
      };
    }
    await send("Page.enable");
    return { send, evaluate, waitFor, key, close, newTab, on: (name, handler) => events.set(":" + name, handler) };
  } catch (error) {
    await close();
    throw error;
  }
}
