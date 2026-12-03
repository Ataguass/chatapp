import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { account, backend, native, registerNative, web } from "../support/accounts.mjs";
import { capture, launchEngine, openChat, signIn, syntheticPhoto, testTool } from "../support/playwright.mjs";

const reportDirectory = process.env.WEB_PHASE7_REPORT_DIR;
const baseline = process.env.WEB_PHASE7_AUDIT_BASELINE === "1";
const engine = process.env.WEB_PHASE7_A11Y_ENGINE ?? "chromium";
const tags = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const viewportWidths = [320, 360, 390, 430, 768, 1024, 1280, 1440, 1920];

async function create(path, data, token) {
  const result = await native(path, "POST", data, token);
  assert.equal(result.status, 201, path);
  return result.json();
}

async function setTheme(page, variant) {
  await page.locator("select[aria-label='Color theme']").first().selectOption(variant);
  await page.waitForFunction(theme => theme === "system"
    ? !document.documentElement.dataset.theme
    : document.documentElement.dataset.theme === theme, variant);
}

async function captureScan(page, records, label) {
  await page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.allSettled(document.getAnimations().filter(item => item instanceof CSSTransition).map(item => item.finished));
  });
  if (!(await page.evaluate(() => Boolean(window.axe)))) await page.addScriptTag({ path: testTool("axe-core/axe.min.js") });
  const result = await page.evaluate(runOnly => window.axe.run({ runOnly }), tags);
  records.push({
    screen: label,
    passed: result.passes.length,
    violations: result.violations.map(({ id, impact, nodes }) => ({
      id, impact, targets: nodes.map(({ target }) => target),
    })),
    manualReview: result.incomplete.map(({ id, nodes }) => ({
      id, targets: nodes.map(({ target }) => target),
    })),
  });
  await capture(page, engine, label);
}

async function tabbableContained(page, dialog, expectedTabs) {
  const selector = await dialog.getAttribute("aria-labelledby");
  for (let i = 0; i < expectedTabs; i++) {
    await page.keyboard.press("Tab");
    assert.ok(await page.evaluate(id => document.activeElement === document.body
      || document.getElementById(id)?.closest("dialog").contains(document.activeElement), selector), "Dialog did not expose background controls to Tab");
  }
}

test("WCAG rule scans, keyboard operation and viewport regression on populated RC3 screens", { timeout: 160_000 }, async t => {
  const credentials = account();
  const owner = await registerNative({ ...credentials, displayName: "Maya Chen" });
  const peer = await registerNative({ ...account(), displayName: "Rowan Ellis" });
  const direct = await create("conversations/direct", { userId: peer.user.id }, owner.accessToken);
  const group = await create("conversations/groups", { title: "Weekend walking club", userIds: [peer.user.id] }, owner.accessToken);
  const note = "The reservoir trail is quieter before nine.";
  for (const chat of [direct, group]) {
    await create("conversations/" + chat.id + "/messages", { clientMessageId: randomUUID(), content: note }, peer.accessToken);
    await create("conversations/" + chat.id + "/messages", { clientMessageId: randomUUID(), content: "I'll bring the printed route and check the weather." }, owner.accessToken);
  }
  for (const text of ["Soft light at the footbridge", "A quiet morning on the north trail"]) {
    await create("stories", { clientId: randomUUID(), text }, owner.accessToken);
  }
  const photo = await syntheticPhoto();
  const upload = await fetch(backend + "/v1/conversations/" + direct.id + "/attachments", {
    method: "POST", headers: { Authorization: "Bearer " + peer.accessToken, "Content-Type": "image/png",
      "X-File-Name": "reservoir-photo.png", "X-Client-Message-Id": randomUUID() },
    body: photo,
  });
  assert.equal(upload.status, 201);
  const browser = await launchEngine(engine);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light", reducedMotion: "reduce",
    ignoreHTTPSErrors: web.startsWith("https://127.0.0.1:") });
  const page = await context.newPage();
  const scans = [], viewportResults = [];
  t.after(async () => {
    try {
      if (reportDirectory) {
        await mkdir(reportDirectory, { recursive: true });
        await writeFile(join(reportDirectory, "accessibility-" + engine + ".json"),
          JSON.stringify({ engine, version: browser.version(), baseline, scans, viewportResults }, null, 2) + "\n");
      }
    } finally { await browser.close(); }
  });

  await t.test("authentication labels, focus containment and recovery trigger", async () => {
    await page.goto(web + "/");
    await page.getByRole("heading", { name: "Sign in to Chatapp" }).waitFor();
    assert.ok(await page.getByLabel("Username", { exact: true }).isVisible());
    assert.ok(await page.getByLabel("Password", { exact: true }).isVisible());
    await captureScan(page, scans, "login-light");
    const createAccount = page.getByRole("button", { name: "Create an account" });
    await createAccount.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: "Create your account" }).waitFor();
    if (!baseline) assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("autocomplete")), "name");
    await setTheme(page, "dark");
    await captureScan(page, scans, "registration-dark");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const recovery = page.getByRole("button", { name: "Forgot password?" });
    await recovery.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Reset password" });
    await dialog.waitFor();
    await tabbableContained(page, dialog, 8);
    await captureScan(page, scans, "password-recovery-dark");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.textContent === "Forgot password?");
    await signIn(page, credentials);
    await page.locator(".conversation-title").filter({ hasText: "Rowan Ellis" }).waitFor();
  });

  await t.test("populated inbox, direct chat and attachment viewer scan across themes", async () => {
    await setTheme(page, "light");
    await captureScan(page, scans, "desktop-inbox-light");
    await openChat(page, "Rowan Ellis");
    await page.getByText(note, { exact: true }).waitFor();
    await captureScan(page, scans, "desktop-direct-light");
    await setTheme(page, "dark");
    await captureScan(page, scans, "desktop-direct-dark");
    const attachment = page.getByRole("button", { name: "View reservoir-photo.png" });
    await attachment.focus();
    await page.keyboard.press("Enter");
    const viewer = page.getByRole("dialog", { name: "Media viewer" });
    await viewer.waitFor();
    await viewer.getByRole("img", { name: "reservoir-photo.png" }).waitFor();
    await viewer.getByRole("button", { name: "Zoom in" }).focus();
    await page.keyboard.press("Enter");
    await viewer.getByText("125%", { exact: true }).waitFor();
    await captureScan(page, scans, "media-viewer-dark");
    await page.keyboard.press("Escape");
    await viewer.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "View reservoir-photo.png");
  });

  await t.test("group actions support arrow keys and a labeled confirmation with a safe focus target", async () => {
    await openChat(page, "Weekend walking club");
    await captureScan(page, scans, "desktop-group-dark");
    const open = page.getByRole("button", { name: "Conversation details" });
    await open.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Group details" });
    await dialog.waitFor();
    const disclosure = dialog.locator("summary[aria-label='Manage Rowan Ellis']");
    await disclosure.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("ArrowDown");
    await page.waitForFunction(() => document.activeElement?.textContent === "Make admin");
    await captureScan(page, scans, "group-member-actions-dark");
    await page.keyboard.press("Escape");
    assert.equal(await disclosure.evaluate(element => document.activeElement === element && !element.parentElement.open), true);
    await page.keyboard.press("Enter");
    await dialog.getByRole("button", { name: "Remove member" }).focus();
    await page.keyboard.press("Enter");
    await dialog.getByText("Remove Rowan Ellis from the group?").waitFor();
    if (!baseline) {
      await dialog.getByRole("group", { name: "Remove Rowan Ellis from the group?" }).waitFor();
      await page.waitForFunction(() => document.activeElement?.textContent === "Cancel");
    }
    await captureScan(page, scans, "group-confirmation-dark");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    if (!baseline) await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Manage Rowan Ellis");
    await captureScan(page, scans, "desktop-group-details-dark");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Conversation details");
  });

  await t.test("story navigation and profile settings remain keyboard operable", async () => {
    await page.getByRole("button", { name: "Stories" }).click();
    const storyDialog = page.getByRole("dialog", { name: "Stories" });
    await storyDialog.locator(".story-row").first().click();
    await storyDialog.locator(".story-viewer").waitFor();
    const next = storyDialog.getByRole("button", { name: "Next story" });
    await next.focus();
    await page.keyboard.press("Enter");
    await storyDialog.getByText("2 of 2", { exact: true }).waitFor();
    if (!baseline) await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Previous story");
    assert.equal(await storyDialog.getByRole("button", { name: "Pause story" }).count(), 0);
    await captureScan(page, scans, "stories-dark");
    await page.keyboard.press("Escape");
    await storyDialog.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "Open profile settings" }).click();
    await page.getByRole("heading", { name: "Settings" }).waitFor();
    await captureScan(page, scans, "profile-dark");
    await page.getByRole("button", { name: "Appearance" }).click();
    await page.getByRole("switch", { name: "Compact messages" }).waitFor();
    await setTheme(page, "light");
    await captureScan(page, scans, "settings-light");
    await page.emulateMedia({ forcedColors: "active" });
    assert.equal(await page.getByRole("switch", { name: "Compact messages" }).evaluate(element =>
      matchMedia("(forced-colors: active)").matches && getComputedStyle(element).appearance === "auto"), true);
    await capture(page, engine, "settings-forced-colors");
    await page.emulateMedia({ forcedColors: "none" });
  });

  await t.test("nine viewports, landscape, keyboard-height proxy and zoom reflow", async () => {
    await page.locator(".workspace-nav-link[href='#chats']").click();
    await openChat(page, "Rowan Ellis");
    await page.getByText(note, { exact: true }).waitFor();
    // At 200% desktop browser zoom, a 640×1100 window lays out in a 320×550 CSS px viewport.
    // Scaling the body with CSS zoom would instead double 100dvh inside the original viewport.
    const sizes = [...viewportWidths.map(width => [width, 900, 1]), [844, 390, 1], [390, 474, 1], [320, 550, 2]];
    for (const theme of ["dark", "light"]) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await setTheme(page, theme);
      for (const [width, height, zoom] of sizes) {
        await page.setViewportSize({ width, height });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const result = await page.evaluate(() => {
          const composer = document.querySelector(".composer textarea");
          const send = document.querySelector(".send-button");
          const transcript = document.querySelector(".message-scroll");
          const within = element => {
            const box = element.getBoundingClientRect();
            return box.width > 0 && box.height > 0 && box.left >= -1 && box.right <= innerWidth + 1 && box.bottom <= innerHeight + 1;
          };
          const filters = document.querySelector(".inbox-filters");
          const filtersFit = !filters?.clientWidth || filters.scrollWidth <= filters.clientWidth + 1 &&
            [...filters.querySelectorAll("button")].every(button => {
              const label = document.createRange();
              label.selectNodeContents(button);
              return label.getClientRects().length === 1;
            });
          return { documentFits: document.documentElement.scrollWidth <= innerWidth + 1, composerFits: within(composer), filtersFit,
            sendFits: within(send), transcriptFits: transcript.scrollWidth <= transcript.clientWidth + 1,
            sendWidth: Math.round(send.getBoundingClientRect().width), sendHeight: Math.round(send.getBoundingClientRect().height),
            sendBottom: Math.round(send.getBoundingClientRect().bottom), actualHeight: innerHeight };
        });
        viewportResults.push({ theme, width, height, equivalentDesktopZoom: zoom, ...result });
        if (!baseline) {
          assert.deepEqual([result.documentFits, result.composerFits, result.sendFits, result.transcriptFits, result.filtersFit], [true, true, true, true, true],
            theme + " " + width + "x" + height + " CSS px" + (zoom === 2 ? " for the 200% desktop zoom equivalent" : ""));
          assert.ok(result.sendWidth >= 44 && result.sendHeight >= 44, "Composer send target is at least 44 CSS px");
        }
      }
    }
    await page.setViewportSize({ width: 844, height: 390 });
    await capture(page, engine, "landscape-conversation-light");
    await page.setViewportSize({ width: 768, height: 900 });
    await capture(page, engine, "tablet-conversation-light");
    await setTheme(page, "dark");
    await capture(page, engine, "tablet-conversation-dark");
    await page.setViewportSize({ width: 390, height: 844 });
    await capture(page, engine, "mobile-conversation-dark");
    await page.getByRole("button", { name: "Back to chats" }).click();
    await capture(page, engine, "mobile-inbox-dark");
    await page.setViewportSize({ width: 768, height: 900 });
    await setTheme(page, "light");
    await openChat(page, "Rowan Ellis");
    await page.setViewportSize({ width: 390, height: 844 });
    await captureScan(page, scans, "mobile-conversation-light");
    await page.getByRole("button", { name: "Back to chats" }).click();
    await captureScan(page, scans, "mobile-inbox-light");
  });

  const findings = scans.flatMap(({ screen, violations }) => violations.map(({ id, targets }) => ({ screen, id, targets })));
  t.diagnostic(JSON.stringify({ browser: browser.version(), scanned: scans.length, findings, viewportCases: viewportResults.length }));
  if (!baseline) assert.deepEqual(findings, [], "Resolve automatically detected WCAG 2.2 AA violations in scanned states");
});
