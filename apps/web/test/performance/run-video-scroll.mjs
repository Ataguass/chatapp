import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startLoopbackGateway } from "../support/loopback-gateway.mjs";

const origin = process.env.WEB_TEST_ORIGIN ?? "https://127.0.0.1:14303";
const backend = process.env.RC3_API_URL ?? "http://127.0.0.1:14480";
const renderer = process.env.WEB_CALL_RENDERER ?? "http://127.0.0.1:14312";
const instance = resolve(process.argv[2] ?? ".");
const benchmark = fileURLToPath(new URL("./video-scroll.mjs", import.meta.url));
const fixtureEnv = { ...process.env, WEB_TEST_ORIGIN: origin, RC3_API_URL: backend, MESSAGING_API_URL: backend,
  CHAT_WEB_ORIGIN: origin, FIREBASE_WEB_API_KEY: "", NEXT_TELEMETRY_DISABLED: "1" };
const keyFile = process.env.WEB_LOOPBACK_KEY_FILE;
const certFile = process.env.WEB_LOOPBACK_CERT_FILE;
if (!keyFile || !certFile) throw new Error("Set WEB_LOOPBACK_KEY_FILE and WEB_LOOPBACK_CERT_FILE to an ephemeral loopback test certificate");

let gateway;
const processes = new Set();
function run(args) {
  const processHandle = spawn(process.execPath, args, { cwd: instance, env: fixtureEnv, stdio: "inherit", windowsHide: true });
  processes.add(processHandle);
  processHandle.once("close", () => processes.delete(processHandle));
  return processHandle;
}
async function cleanup() {
  const openGateway = gateway;
  gateway = undefined;
  await openGateway?.close();
  await Promise.allSettled([...processes].map(async child => {
    if (!child.pid || child.exitCode !== null) return;
    if (process.platform !== "win32") { child.kill("SIGTERM"); return; }
    const stop = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    await once(stop, "exit");
  }));
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => void cleanup().finally(() => { process.exitCode = 1; }));
}

try {
  const [key, cert] = await Promise.all([readFile(keyFile), readFile(certFile)]);
  gateway = await startLoopbackGateway({ origin, backend, renderer, key, cert });
  const ready = await fetch(backend + "/health/ready", { signal: AbortSignal.timeout(5000) });
  if (ready.status !== 200) throw new Error("Disposable RC3 API is unready");
  const next = run(["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", new URL(renderer).port]);
  let readyToBenchmark = false;
  for (let attempt = 0; attempt < 45; attempt++) {
    if (next.exitCode !== null) break;
    readyToBenchmark = await fetch(renderer, { signal: AbortSignal.timeout(2500) }).then(async result => {
      await result.arrayBuffer();
      return result.ok;
    }).catch(() => false);
    if (readyToBenchmark) break;
    await delay(350);
  }
  if (!readyToBenchmark) throw new Error("Production frontend did not become ready");
  const [code] = await once(run([benchmark]), "exit");
  if (code !== 0) process.exitCode = code ?? 1;
} finally {
  await cleanup();
}
