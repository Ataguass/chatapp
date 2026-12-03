import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { account, native, registerNative, web } from "../support/accounts.mjs";
import { launchEngine, signIn } from "../support/playwright.mjs";

test("two clients converge on the same tied inbox order after refresh and reconnect", { timeout: 55_000 }, async t => {
  const credentials = account();
  const viewer = await registerNative({ ...credentials, displayName: "Ordering Viewer" });
  const sender = await registerNative({ ...account(), displayName: "Ordering Sender" });
  async function create(path, body) {
    const response = await native(path, "POST", body, sender.accessToken);
    assert.equal(response.status, 201, path);
    return response.json();
  }
  const direct = await create("conversations/direct", { userId: viewer.user.id });
  const group = await create("conversations/groups", { title: "Ordering Trail Club", userIds: [viewer.user.id] });
  const threads = [
    { id: direct.id, title: "Ordering Sender", text: "Direct tie fixture" },
    { id: group.id, title: "Ordering Trail Club", text: "Group tie fixture" },
  ];
  for (const thread of threads) {
    await create("conversations/" + thread.id + "/messages", { clientMessageId: randomUUID(), content: thread.text });
  }
  const expected = threads.toSorted((a, b) => a.id < b.id ? -1 : 1).map(thread => thread.title);
  const browser = await launchEngine("chromium");
  t.after(() => browser.close());
  const contexts = await Promise.all(threads.map(() => browser.newContext({
    ignoreHTTPSErrors: web.startsWith("https://127.0.0.1:"), viewport: { width: 1280, height: 850 },
  })));
  const pages = await Promise.all(contexts.map(context => context.newPage()));
  const route = /\/api\/backend\/conversations\/[^/]+\/messages\?limit=50$/;
  const indexOf = new Map(threads.toSorted((a, b) => a.id < b.id ? -1 : 1).map((thread, index) => [thread.id, index]));
  for (const [index, page] of pages.entries()) {
    // Keep the real HTTP and Socket.IO paths while giving each client a different list order.
    await page.route(/\/api\/backend\/conversations\/page\?limit=100$/, async request => {
      const response = await request.fetch().catch(() => null);
      if (!response) return request.abort();
      if (!response.ok()) return request.fulfill({ response });
      const body = await response.json();
      const conversations = body.conversations.toSorted((a, b) => (indexOf.get(a.id) - indexOf.get(b.id)) * (index === 0 ? -1 : 1));
      await request.fulfill({ status: response.status(), headers: { "cache-control": "no-store" }, json: { ...body, conversations } });
    });
    // Make the latest messages tie without changing any database timestamps.
    await page.route(route, async request => {
      const response = await request.fetch().catch(() => null);
      if (!response) return request.abort();
      if (!response.ok()) return request.fulfill({ response });
      const body = await response.json();
      const messages = body.messages.map(message => ({ ...message, createdAt: "2026-12-03T09:25:37.306Z" }));
      await request.fulfill({ status: response.status(), headers: { "cache-control": "no-store" }, json: { ...body, messages } });
    });
  }
  async function visit(page, thread) {
    await page.locator(".conversation-title").getByText(thread.title, { exact: true }).click();
    await page.locator(".message-bubble p").getByText(thread.text, { exact: true }).waitFor();
  }
  async function checkOrder(page) {
    await page.waitForFunction(names =>
      [...document.querySelectorAll(".conversation-title")].map(row => row.textContent).join("|") === names.join("|"), expected);
    assert.deepEqual(await page.locator(".conversation-title").allTextContents(), expected);
  }
  await Promise.all(pages.map(async (page, index) => {
    const [first, second] = index === 0 ? threads : threads.toReversed();
    await page.goto(web + "/#chat/" + first.id);
    await signIn(page, credentials);
    await page.locator(".message-bubble p").getByText(first.text, { exact: true }).waitFor();
    await visit(page, second);
    await checkOrder(page);

    await page.reload();
    await page.locator(".message-bubble p").getByText(second.text, { exact: true }).waitFor();
    await visit(page, first);
    await checkOrder(page);

    const context = contexts[index];
    await context.setOffline(true);
    await page.locator(".chat-connection").getByText("Offline", { exact: true }).waitFor();
    await context.setOffline(false);
    await page.locator(".chat-connection .is-online").waitFor();
    await checkOrder(page);
  }));
});
