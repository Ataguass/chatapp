import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { account, native, registerNative, web } from "../support/accounts.mjs";
import { capture, launchEngine, signIn } from "../support/playwright.mjs";

test("web registration, profile, password change, device revoke and recovery code reset on RC3", { timeout: 95_000 }, async t => {
  const browser = await launchEngine("chromium");
  t.after(() => browser.close());
  const options = { ignoreHTTPSErrors: web.startsWith("https://127.0.0.1:"), colorScheme: "light", reducedMotion: "reduce",
    viewport: { width: 1280, height: 900 } };
  const context = await browser.newContext(options);
  const page = await context.newPage();
  const accountLogin = account();
  const changedLogin = { ...accountLogin, password: "Rotated-" + randomUUID() };
  const recoveredLogin = { ...accountLogin, password: "Recovered-" + randomUUID() };
  const settings = () => page.getByRole("button", { name: "Open profile settings" }).click();
  async function logout() {
    await settings();
    await page.getByRole("button", { name: "Devices", exact: true }).click();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.locator(".auth-form").waitFor();
  }

  await page.goto(web);
  await page.getByRole("button", { name: "Create an account", exact: true }).click();
  const registration = page.locator(".auth-form");
  await registration.getByLabel("Display name", { exact: true }).fill("Sofia Patel");
  await registration.getByLabel("Username", { exact: true }).fill(accountLogin.username);
  await registration.getByLabel("Password", { exact: true }).fill(accountLogin.password);
  await registration.getByRole("button", { name: "Create account" }).click();
  await page.locator(".messenger").waitFor();

  await settings();
  const profileSave = page.getByRole("button", { name: "Save profile", exact: true });
  assert.equal(await profileSave.isDisabled(), true, "the saved profile has no changes to submit");
  await page.getByLabel("Display name", { exact: true }).fill("An unsaved name");
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  assert.equal(await page.getByLabel("Display name", { exact: true }).inputValue(), "Sofia Patel");
  assert.equal(await profileSave.isDisabled(), true);
  await page.getByLabel("Display name", { exact: true }).fill("Sofia Iyer");
  await page.getByLabel("Bio", { exact: true }).fill("Weekend hiking and photography.");
  await page.getByRole("button", { name: "Save profile" }).click();
  await page.getByText("Profile saved.", { exact: true }).waitFor();
  await capture(page, "phase8", "desktop-profile-light");
  await page.getByRole("button", { name: "Privacy", exact: true }).click();
  await page.getByRole("button", { name: "Change password", exact: true }).click();
  await page.getByLabel("Current password", { exact: true }).fill(accountLogin.password);
  await page.getByLabel("New password", { exact: true }).fill(changedLogin.password);
  await page.getByLabel("Confirm new password", { exact: true }).fill(changedLogin.password);
  await page.getByRole("button", { name: "Save new password" }).click();
  await page.locator(".auth-form").waitFor();
  await signIn(page, changedLogin);

  const secondContext = await browser.newContext(options);
  const second = await secondContext.newPage();
  await second.goto(web);
  await signIn(second, changedLogin);
  await settings();
  await page.getByRole("button", { name: "Devices", exact: true }).click();
  await page.getByRole("button", { name: "Sign out device", exact: true }).first().click();
  const confirmation = page.getByRole("dialog", { name: "Sign out this device?" });
  await confirmation.getByRole("button", { name: "Sign out device", exact: true }).click();
  await page.getByText("Device signed out.", { exact: true }).waitFor();
  await second.reload();
  await second.locator(".auth-form").waitFor();
  await secondContext.close();

  await page.getByRole("button", { name: "Privacy", exact: true }).click();
  await page.getByRole("button", { name: "Generate recovery codes", exact: true }).click();
  await page.getByLabel("Current password", { exact: true }).fill(changedLogin.password);
  await page.getByRole("button", { name: "Replace recovery codes", exact: true }).click();
  const firstCode = await page.getByRole("list", { name: "Recovery codes" }).locator("code").first().textContent();
  assert.ok(firstCode?.trim(), "RC3 issued a disposable recovery code");
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await logout();
  await page.getByRole("button", { name: "Forgot password?" }).click();
  const recovery = page.getByRole("dialog", { name: "Reset password" });
  await recovery.getByLabel("Username", { exact: true }).fill(accountLogin.username);
  await recovery.getByLabel("Recovery code", { exact: true }).fill(firstCode);
  await recovery.getByLabel("New password", { exact: true }).fill(recoveredLogin.password);
  await recovery.getByLabel("Confirm new password", { exact: true }).fill(recoveredLogin.password);
  await recovery.getByRole("button", { name: "Reset password", exact: true }).click();
  await page.getByText(/Password reset\. Sign in/).waitFor();
  await signIn(page, recoveredLogin);
  await settings();
  assert.equal(await page.getByLabel("Display name", { exact: true }).inputValue(), "Sofia Iyer");
  assert.equal(await page.getByRole("textbox", { name: "Bio", exact: true }).inputValue(), "Weekend hiking and photography.");
  await logout();
});

test("author deletes a displayed story and a fresh RC3 read rejects the old record", { timeout: 35_000 }, async t => {
  const login = account();
  const owner = await registerNative({ ...login, displayName: "Maya Chen" });
  const title = "The ridge is clear this morning.";
  const created = await native("stories", "POST", { clientId: randomUUID(), text: title }, owner.accessToken);
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const browser = await launchEngine("chromium");
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: web.startsWith("https://127.0.0.1:"),
    colorScheme: "dark", reducedMotion: "reduce", viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto(web);
  await signIn(page, login);
  await page.getByRole("button", { name: "Stories", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Stories" });
  await dialog.locator(".story-row").filter({ hasText: title }).click();
  await dialog.locator(".story-text").filter({ hasText: title }).waitFor();
  await capture(page, "phase8", "mobile-story-dark");
  await dialog.getByRole("button", { name: "Delete story", exact: true }).click();
  await dialog.getByRole("button", { name: "Remove story", exact: true }).click();
  await dialog.getByText("No active stories").waitFor();
  assert.equal((await native("stories/" + id, "GET", undefined, owner.accessToken)).status, 404);
});

test("direct message actions and voluntary group leave work through the web workspace", { timeout: 85_000 }, async t => {
  const ownerLogin = account(), peerLogin = account();
  const owner = await registerNative({ ...ownerLogin, displayName: "Maya Chen" });
  const peer = await registerNative({ ...peerLogin, displayName: "Rowan Ellis" });
  const browser = await launchEngine("chromium");
  t.after(() => browser.close());
  const options = { ignoreHTTPSErrors: web.startsWith("https://127.0.0.1:"), viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" };
  const context = await browser.newContext(options);
  const page = await context.newPage();
  await page.goto(web);
  await signIn(page, ownerLogin);
  await page.getByRole("button", { name: "Start a new chat" }).click();
  const people = page.getByRole("dialog", { name: "Find a person" });
  await people.getByRole("textbox", { name: "Search by username" }).fill(peerLogin.username);
  await people.getByRole("button", { name: /Rowan Ellis/ }).click();
  await page.locator(".chat-heading h2").filter({ hasText: "Rowan Ellis" }).waitFor();
  const conversationId = new URL(page.url()).hash.replace("#chat/", "");
  assert.match(conversationId, /^[a-f0-9-]{36}$/);
  const original = "Meet at the trail entrance.";
  const seeded = await native("conversations/" + conversationId + "/messages", "POST",
    { clientMessageId: randomUUID(), content: original }, peer.accessToken);
  assert.equal(seeded.status, 201);
  const row = page.locator(".message-line").filter({ has: page.getByText(original, { exact: true }) });
  await row.locator(".message-bubble").waitFor();
  assert.ok(await row.locator(".message-bubble").evaluate(bubble => bubble.classList.contains("with-inline-time")),
    "short messages place their timestamp beside the text");
  await row.getByText(original, { exact: true }).click({ button: "right" });
  let actions = page.getByRole("dialog", { name: "Message actions" });
  await actions.getByText(original, { exact: true }).waitFor({ timeout: 2000 });
  assert.ok((await actions.boundingBox()).width <= 380, "desktop actions use a compact panel");
  await actions.getByRole("button", { name: "Copy", exact: true }).waitFor();
  await actions.getByRole("button", { name: "Select", exact: true }).waitFor();
  await actions.getByRole("button", { name: "Thumbs up", exact: true }).click();
  await actions.getByRole("button", { name: "Reply", exact: true }).click();
  await page.locator(".composer-reply").getByText(original, { exact: true }).waitFor();
  await capture(page, "phase9", "desktop-reply");
  const reply = "I’ll bring the signed route map.";
  const composer = page.locator(".composer textarea");
  await composer.fill(reply);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const replyRow = page.locator(".message-line:not(.pending-line)").filter({ has: page.getByText(reply, { exact: true }) });
  await replyRow.locator("blockquote").getByText(original, { exact: true }).waitFor();
  const receipt = replyRow.getByRole("img", { name: /^(Sent|Delivered|Read)/ });
  assert.ok(await receipt.evaluate(mark => {
    const time = mark.parentElement?.querySelector("time")?.getBoundingClientRect();
    const bounds = mark.getBoundingClientRect();
    const bubble = mark.closest(".message-bubble")?.getBoundingClientRect();
    return /^✓{1,2}$/.test(mark.textContent ?? "") && bounds.width > 0 && bounds.height > 0 &&
      time && bubble && bounds.left >= time.right && bounds.right <= bubble.right &&
      bounds.top >= bubble.top && bounds.bottom <= bubble.bottom;
  }), "the accessible receipt has a rendered visual mark beside the timestamp");
  const initial = await native("conversations/" + conversationId + "/messages", "GET", undefined, owner.accessToken);
  assert.equal(initial.status, 200);
  const records = (await initial.json()).messages;
  assert.ok(records.find(message => message.content === original)?.reactions.some(reaction => reaction.count === 1));
  const sent = records.find(message => message.content === reply);
  assert.equal(sent.replyTo.id, records.find(message => message.content === original)?.id);
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileTrigger = replyRow.getByRole("button", { name: /Message actions/ });
  await mobileTrigger.press("Enter");
  actions = page.getByRole("dialog", { name: "Message actions" });
  await actions.getByText(reply, { exact: true }).waitFor();
  await page.waitForFunction(dialog => {
    const bounds = dialog.getBoundingClientRect();
    return bounds.width <= innerWidth && Math.abs(bounds.bottom - innerHeight) <= 2;
  }, await actions.elementHandle(), { timeout: 3000 });
  await page.keyboard.press("Escape");
  await actions.waitFor({ state: "hidden" });
  await page.waitForFunction(button => document.activeElement === button, await mobileTrigger.elementHandle(), { timeout: 3000 });
  await page.setViewportSize({ width: 1280, height: 900 });
  await mobileTrigger.click();
  await actions.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByText("Editing message", { exact: true }).waitFor();
  await capture(page, "phase9", "desktop-edit");
  await page.getByRole("button", { name: "Cancel edit", exact: true }).click();
  await replyRow.getByRole("button", { name: /Message actions/ }).click();
  await actions.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("dialog", { name: "Delete message?" }).getByRole("button", { name: "Delete for everyone", exact: true }).click();
  await page.locator(".message-line.mine").getByText("Message deleted", { exact: true }).waitFor();

  await page.getByLabel("More ways to start a chat", { exact: true }).click();
  await page.getByRole("button", { name: "New group", exact: true }).click();
  const createGroup = page.getByRole("dialog", { name: "Create a group" });
  await createGroup.getByLabel("Group name", { exact: true }).fill("Weekend route planning");
  await createGroup.getByRole("textbox", { name: "Search by username" }).fill(peerLogin.username);
  await createGroup.getByRole("button", { name: /Rowan Ellis/ }).click();
  await createGroup.getByRole("button", { name: "Create group" }).click();
  await page.locator(".chat-heading h2").filter({ hasText: "Weekend route planning" }).waitFor();
  const groupId = new URL(page.url()).hash.replace("#chat/", "");
  assert.match(groupId, /^[a-f0-9-]{36}$/);
  const profile = page.getByRole("button", { name: "Open conversation profile" });
  await profile.click();
  const ownerDetails = page.getByRole("dialog", { name: "Group details" });
  const mute = ownerDetails.getByRole("switch", { name: "Mute notifications for this chat" });
  await mute.click();
  await ownerDetails.getByText("Conversation muted.", { exact: true }).waitFor();
  assert.equal(await mute.isChecked(), true);
  await ownerDetails.getByRole("button", { name: "Close", exact: true }).click();
  await page.locator(".conversation-row").filter({ hasText: "Weekend route planning" })
    .getByRole("img", { name: "Notifications muted" }).waitFor({ timeout: 4000 });
  const guest = await (await browser.newContext(options)).newPage();
  await guest.goto(web + "/#chat/" + groupId);
  await signIn(guest, peerLogin);
  await guest.locator(".chat-heading h2").filter({ hasText: "Weekend route planning" }).waitFor();
  await guest.getByRole("button", { name: "Conversation details" }).click();
  const details = guest.getByRole("dialog", { name: "Group details" });
  await details.getByRole("button", { name: "Leave group", exact: true }).click();
  await details.getByRole("group", { name: "Leave this group?" }).getByRole("button", { name: "Confirm", exact: true }).click();
  await guest.locator(".conversation-title").filter({ hasText: "Weekend route planning" }).waitFor({ state: "hidden" });
  const history = await native("conversations/" + groupId + "/messages", "GET", undefined, peer.accessToken);
  assert.ok([403, 404].includes(history.status));
});

test("new messages move their inbox conversation to the top without switching chats", { timeout: 45_000 }, async t => {
  const login = account();
  const viewer = await registerNative({ ...login, displayName: "Inbox Viewer" });
  const sender = await registerNative({ ...account(), displayName: "Inbox Sender" });
  const create = async (path, body) => {
    const result = await native(path, "POST", body, sender.accessToken);
    assert.equal(result.status, 201);
    return result.json();
  };
  const send = (conversationId, content) => create("conversations/" + conversationId + "/messages",
    { clientMessageId: randomUUID(), content });
  const direct = await create("conversations/direct", { userId: viewer.user.id });
  await send(direct.id, "Earlier direct message");
  const group = await create("conversations/groups", { title: "Inbox Ordering Group", userIds: [viewer.user.id] });
  const earlierGroup = await send(group.id, "Earlier group message");

  const browser = await launchEngine("chromium");
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: web.startsWith("https://127.0.0.1:"),
    viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  await page.goto(web + "/#chat/" + direct.id);
  await signIn(page, login);
  await page.locator(".message-line").getByText("Earlier direct message", { exact: true }).waitFor();
  await page.locator(".conversation-title").getByText("Inbox Ordering Group", { exact: true }).click();
  await page.locator(".message-line").getByText("Earlier group message", { exact: true }).waitFor();
  const titles = page.locator(".conversation-title");
  const heading = page.locator(".chat-heading h2");
  assert.equal(await titles.first().textContent(), "Inbox Ordering Group");

  const newerDirect = await send(direct.id, "New direct message");
  const directRow = page.locator(".conversation-row").filter({ has: page.getByText("Inbox Sender", { exact: true }) });
  await directRow.getByText("New direct message", { exact: true }).waitFor();
  await directRow.locator(".unread-count").waitFor();
  assert.equal(await titles.first().textContent(), "Inbox Sender",
    "latest incoming message moves its chat to the top (RC3 direct " + newerDirect.createdAt + ", previous group " + earlierGroup.createdAt + ")");
  assert.equal(await heading.textContent(), "Inbox Ordering Group");
  await page.getByRole("button", { name: "Unread", exact: true }).click();
  assert.deepEqual(await titles.allTextContents(), ["Inbox Sender"]);
  await page.getByRole("button", { name: "All chats", exact: true }).click();

  const newerGroup = await send(group.id, "New group message");
  await page.locator(".message-line").getByText("New group message", { exact: true }).waitFor();
  assert.equal(await titles.first().textContent(), "Inbox Ordering Group",
    "a newer group message moves it back to the top (RC3 group " + newerGroup.createdAt + ", previous direct " + newerDirect.createdAt + ")");
});

test("the viewport shell exposes keyboard creation and remembers sidebar width", { timeout: 45_000 }, async t => {
  const login = account();
  await registerNative(login);
  const browser = await launchEngine("chromium");
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: web.startsWith("https://127.0.0.1:"),
    viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(web);
  await signIn(page, login);
  assert.deepEqual(await page.locator(".messenger").evaluate(element => {
    const box = element.getBoundingClientRect();
    return [box.width, box.height];
  }), [1440, 900]);

  const resize = page.getByRole("separator", { name: "Resize conversation list" });
  const width = Number(await resize.getAttribute("aria-valuenow"));
  await resize.focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(Number(await resize.getAttribute("aria-valuenow")), width + 16);
  await page.reload();
  await resize.waitFor();
  await page.waitForFunction(value => document.querySelector(".inbox-resize")?.getAttribute("aria-valuenow") === String(value), width + 16);

  const create = page.getByLabel("More ways to start a chat", { exact: true });
  assert.equal(await page.getByRole("button", { name: "New group", exact: true }).isVisible(), false);
  await create.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "New group");
  await page.keyboard.press("Enter");
  await page.getByRole("dialog", { name: "Create a group" }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog", { name: "Create a group" }).waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "More ways to start a chat");
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await resize.isVisible(), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
});
