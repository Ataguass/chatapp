import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startUpstream } from "./upstream.mjs";

const files = {
  integration: ["test/integration/bff.test.mjs", "test/integration/phase-four.test.mjs"],
  browser: ["test/browser/workspace.test.mjs", "test/browser/phase-four.test.mjs"],
  design: "test/browser/design.test.mjs",
  phase4: "test/browser/phase-four.test.mjs",
  media: "test/browser/phase-five.test.mjs",
  calls: "test/browser/phase-six.test.mjs",
  a11y: "test/browser/phase-seven-accessibility.test.mjs",
  compat: "test/browser/phase-seven-compatibility.test.mjs",
  history: "test/browser/phase-seven-history.test.mjs",
  release: ["test/browser/phase-eight-release.test.mjs", "test/browser/phase-nine-inbox.test.mjs"],
  inbox: "test/browser/phase-nine-inbox.test.mjs",
};
// Run the media suite separately. Together the suites exceed RC3's local signup budget.
const suites = process.argv.length > 2 ? process.argv.slice(2) : ["integration", "browser", "design"];
if (suites.some(name => !Object.hasOwn(files, name))) throw new Error("Expected one of " + Object.keys(files).join(", "));
const backend = process.env.RC3_API_URL ?? "http://127.0.0.1:14480";
const port = Number(process.env.WEB_TEST_PORT ?? 14302);
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error("WEB_TEST_PORT must be a loopback test port");
const mode = process.env.WEB_TEST_NEXT_MODE ?? "dev";
if (mode !== "dev" && mode !== "start") throw new Error("WEB_TEST_NEXT_MODE must be dev or start");
const production = mode === "start";
const appDirectory = production ? resolve(process.env.WEB_TEST_APP_DIR ?? ".") : process.cwd();
const web = (production ? "https" : "http") + "://127.0.0.1:" + port;
async function probe(requested) {
  const listener = createServer();
  await new Promise((resolve, reject) => listener.once("error", reject).listen(requested, "127.0.0.1", resolve));
  const { port: bound } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  return bound;
}
await probe(port);
const rendererPort = production ? await probe(0) : port;
const renderer = "http://127.0.0.1:" + rendererPort;
const ready = await fetch(backend + "/health/ready", { signal: AbortSignal.timeout(5000) });
if (ready.status !== 200) throw new Error("Disposable RC3 API is unready");
const keyFile = process.env.WEB_LOOPBACK_KEY_FILE;
const certFile = process.env.WEB_LOOPBACK_CERT_FILE;
if (production && (!keyFile || !certFile)) throw new Error("Production tests require a disposable loopback TLS certificate and key");
const tls = production ? { key: await readFile(keyFile), cert: await readFile(certFile) } : null;
const upstream = await startUpstream(backend);
const env = { ...process.env, WEB_TEST_ORIGIN: web, WEB_TEST_UPSTREAM: upstream.origin, RC3_API_URL: backend,
  MESSAGING_API_URL: upstream.origin, NEXT_PUBLIC_SOCKET_URL: production ? "" : backend,
  CHAT_WEB_ORIGIN: production ? web : "", ...(production ? { NODE_EXTRA_CA_CERTS: certFile } : {}),
  FIREBASE_WEB_API_KEY: "", NEXT_TELEMETRY_DISABLED: "1" };
let next, nextExit, gateway;
try {
  if (production) {
    const { startLoopbackGateway } = await import("./loopback-gateway.mjs");
    gateway = await startLoopbackGateway({ origin: web, backend, renderer, ...tls });
  }
  next = spawn(process.execPath, ["node_modules/next/dist/bin/next", mode, "--hostname", "127.0.0.1", "--port", String(rendererPort)],
    { cwd: appDirectory, env, stdio: "inherit", windowsHide: true });
  nextExit = once(next, "close");
  let reachable = false;
  for (let i = 0; i < 40; i++) {
    if (next.exitCode !== null) throw new Error("Local Next process stopped");
    const ok = await fetch(renderer + "/", { signal: AbortSignal.timeout(8000) }).then(async response => {
      await response.arrayBuffer();
      return response.ok;
    }).catch(() => false);
    if (ok) { reachable = true; break; }
    await delay(500);
  }
  if (!reachable) throw new Error("Local Next process did not become ready");
  for (const suite of suites) {
    upstream.resetFaults();
    const test = spawn(process.execPath, ["--test", "--test-concurrency=1", ...[files[suite]].flat()], { env, stdio: "inherit", windowsHide: true });
    const [code] = await once(test, "exit");
    if (code !== 0) process.exitCode = code ?? 1;
  }
} finally {
  if (next && process.platform === "win32" && next.exitCode === null) {
    const stop = spawn("taskkill.exe", ["/PID", String(next.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    await once(stop, "exit");
  } else if (next?.exitCode === null) next.kill("SIGTERM");
  await gateway?.close();
  upstream.close();
  if (nextExit) await Promise.race([nextExit, delay(5000)]);
}
