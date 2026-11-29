import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { startUpstream } from "./upstream.mjs";

const files = {
  integration: ["test/integration/bff.test.mjs", "test/integration/phase-four.test.mjs"],
  browser: ["test/browser/workspace.test.mjs", "test/browser/phase-four.test.mjs"],
  design: "test/browser/design.test.mjs",
  phase4: "test/browser/phase-four.test.mjs",
  media: "test/browser/phase-five.test.mjs",
  calls: "test/browser/phase-six.test.mjs",
};
// Run the media suite separately. Together the suites exceed RC3's local signup budget.
const suites = process.argv.length > 2 ? process.argv.slice(2) : ["integration", "browser", "design"];
if (suites.some(name => !Object.hasOwn(files, name))) throw new Error("Expected integration, browser, design, phase4, media or calls");
const backend = process.env.RC3_API_URL ?? "http://127.0.0.1:14480";
const port = Number(process.env.WEB_TEST_PORT ?? 14302);
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error("WEB_TEST_PORT must be a loopback test port");
const web = "http://127.0.0.1:" + port;
const portProbe = createServer();
await new Promise((resolve, reject) => portProbe.once("error", reject).listen(port, "127.0.0.1", resolve));
await new Promise(resolve => portProbe.close(resolve));
const ready = await fetch(backend + "/health/ready", { signal: AbortSignal.timeout(5000) });
if (ready.status !== 200) throw new Error("Disposable RC3 API is unready");
const upstream = await startUpstream(backend);
const env = { ...process.env, WEB_TEST_ORIGIN: web, WEB_TEST_UPSTREAM: upstream.origin, RC3_API_URL: backend,
  MESSAGING_API_URL: upstream.origin, NEXT_PUBLIC_SOCKET_URL: backend, CHAT_WEB_ORIGIN: "",
  FIREBASE_WEB_API_KEY: "", NEXT_TELEMETRY_DISABLED: "1" };
const next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(port)],
  { env, stdio: "inherit", windowsHide: true });
const nextExit = once(next, "close");
try {
  let reachable = false;
  for (let i = 0; i < 40; i++) {
    if (next.exitCode !== null) throw new Error("Local Next process stopped");
    const ok = await fetch(web + "/", { signal: AbortSignal.timeout(8000) }).then(async response => {
      await response.arrayBuffer();
      return response.ok;
    }).catch(() => false);
    if (ok) { reachable = true; break; }
    await delay(500);
  }
  if (!reachable) throw new Error("Local Next process did not become ready");
  for (const suite of suites) {
    const test = spawn(process.execPath, ["--test", "--test-concurrency=1", ...[files[suite]].flat()], { env, stdio: "inherit", windowsHide: true });
    const [code] = await once(test, "exit");
    if (code !== 0) process.exitCode = code ?? 1;
  }
} finally {
  if (process.platform === "win32" && next.exitCode === null) {
    const stop = spawn("taskkill.exe", ["/PID", String(next.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    await once(stop, "exit");
  } else next.kill("SIGTERM");
  upstream.close();
  await Promise.race([nextExit, delay(5000)]);
}
