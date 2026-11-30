import { createRequire } from "node:module";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const localRequire = createRequire(import.meta.url);
const testRequire = process.env.WEB_TEST_TOOL_DIR
  ? createRequire(resolve(process.env.WEB_TEST_TOOL_DIR, "package.json")) : localRequire;

export function testTool(name) {
  try { return testRequire.resolve(name); }
  catch { throw new Error(`Install the pinned Phase 7 test tools and set WEB_TEST_TOOL_DIR to their package directory. Missing ${name}.`); }
}

export async function launchEngine(engine, { fakeMedia = false } = {}) {
  const drivers = testRequire(testTool("playwright"));
  const target = engine === "edge" ? drivers.chromium : drivers[engine];
  if (!target) throw new Error(`Unknown browser engine: ${engine}`);
  const options = { headless: true };
  if (engine === "edge") options.channel = "msedge";
  if (fakeMedia && (engine === "edge" || engine === "chromium")) {
    options.args = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"];
  }
  if (fakeMedia && engine === "firefox") {
    options.firefoxUserPrefs = { "media.navigator.streams.fake": true, "media.navigator.permission.disabled": true };
  }
  return target.launch(options);
}

export async function capture(page, engine, screen) {
  const directory = process.env.WEB_PHASE7_SCREENSHOTS;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.screenshot({ path: join(directory, `${engine}-${screen}.png`), animations: "disabled", caret: "hide" });
}

export async function syntheticPhoto() {
  const path = process.env.WEB_PHASE7_TEST_IMAGE;
  if (path) return readFile(path);
  return Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=", "base64");
}

export async function openChat(page, title) {
  await page.locator(".conversation-row").filter({ has: page.getByText(title, { exact: true }) }).click();
  await page.locator(".chat-heading h2").filter({ hasText: title }).waitFor();
}

export async function signIn(page, credentials) {
  await page.locator(".auth-form input[autocomplete=username]").fill(credentials.username);
  await page.locator(".auth-form input[type=password]").fill(credentials.password);
  await page.locator(".auth-submit").click();
  await page.locator(".messenger").waitFor();
}
