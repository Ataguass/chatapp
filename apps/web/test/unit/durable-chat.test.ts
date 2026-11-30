import assert from "node:assert/strict";
import { test } from "node:test";
import { createChatStore, draftLifetime, sendLifetime, type RecordStorage } from "../../lib/chat-storage.ts";
import { failureState, runnableSends } from "../../lib/durable-outbox.ts";
import { ApiError } from "../../lib/http-error.ts";

function memory(): RecordStorage {
  const records = new Map<string, string>();
  return {
    get length() { return records.size; },
    key: index => [...records.keys()][index] ?? null,
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => { records.set(key, value); },
    removeItem: key => { records.delete(key); },
  };
}

test("new workspaces restore account-scoped drafts and clear only the confirmed revision", () => {
  const storage = memory();
  const first = createChatStore(storage, "owner");
  first.writeDraft("chat-a", "original");
  first.writeDraft("chat-b", "independent");
  const second = createChatStore(storage, "owner");
  const version = second.snapshot().drafts["chat-a"].version;
  second.enqueue({ clientMessageId: "stable", conversationId: "chat-a", content: "original" }, version);
  assert.equal(first.snapshot().drafts["chat-a"].content, "original");
  first.writeDraft("chat-a", "edited in another tab");
  second.confirm("stable");
  assert.equal(first.snapshot().drafts["chat-a"].content, "edited in another tab");
  assert.equal(first.snapshot().drafts["chat-b"].content, "independent");
  assert.deepEqual(createChatStore(storage, "other").snapshot().drafts, {});
  second.clear();
  assert.deepEqual(first.snapshot().drafts, {});
});

test("a confirmed submission clears the same draft revision and preserves one logical queue item", () => {
  const storage = memory();
  const store = createChatStore(storage, "owner");
  const revision = store.writeDraft("chat", "send me")!.version;
  const first = store.enqueue({ clientMessageId: "stable", conversationId: "chat", content: "send me" }, revision);
  const second = store.enqueue({ clientMessageId: "duplicate", conversationId: "chat", content: "send me" }, revision);
  assert.equal(first?.clientMessageId, second?.clientMessageId);
  assert.equal(store.snapshot().drafts.chat.content, "send me");
  store.confirm("stable");
  assert.deepEqual(store.snapshot().drafts, {});
  assert.deepEqual(store.snapshot().sends, {});
});

test("file bytes stay in the originating tab and records expire with bounded retention", () => {
  let time = 100;
  const storage = memory();
  const store = createChatStore(storage, "owner", () => time);
  store.writeDraft("chat", "draft");
  store.enqueue({ clientMessageId: "stable", conversationId: "chat", content: "", file: new File(["sample"], "route.pdf") });
  const restarted = createChatStore(storage, "owner", () => time);
  assert.equal(restarted.snapshot().sends.stable.fileName, "route.pdf");
  assert.equal(restarted.attachment("stable"), undefined);
  assert.equal(store.attachment("stable")?.name, "route.pdf");
  time += sendLifetime + 1;
  assert.deepEqual(restarted.snapshot().sends, {});
  assert.equal(restarted.snapshot().drafts.chat.content, "draft");
  time += draftLifetime;
  assert.deepEqual(restarted.snapshot().drafts, {});
});

test("quota failure keeps editable data in memory and reports volatile storage", () => {
  const storage = memory();
  storage.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };
  const store = createChatStore(storage, "owner");
  store.writeDraft("chat", "keep me");
  store.enqueue({ clientMessageId: "stable", conversationId: "chat", content: "keep me" });
  assert.equal(store.snapshot().drafts.chat.content, "keep me");
  assert.equal(store.snapshot().sends.stable.status, "pending");
  assert.equal(store.snapshot().volatile, true);
  assert.deepEqual(createChatStore(storage, "different").snapshot().sends, {});
});

test("corrupt record shapes are discarded without touching valid drafts or another account", () => {
  const storage = memory();
  const store = createChatStore(storage, "owner", () => 500);
  const outsider = createChatStore(storage, "outsider", () => 500);
  store.writeDraft("chat", "keep this draft");
  store.enqueue({ clientMessageId: "valid", conversationId: "chat", content: "valid v1 record" });
  outsider.enqueue({ clientMessageId: "other", conversationId: "chat", content: "another account" });
  const corrupt = "chatapp.chat.v1.owner.send:corrupt";
  storage.setItem(corrupt, JSON.stringify({ clientMessageId: "corrupt", conversationId: "chat", at: 500,
    content: { unexpected: true }, attempts: 0, status: "pending", retryAt: null }));
  const broken = "chatapp.chat.v1.owner.send:broken";
  storage.setItem(broken, "{cannot parse");
  const snapshot = store.snapshot();
  assert.equal(snapshot.drafts.chat.content, "keep this draft");
  assert.deepEqual(Object.keys(snapshot.sends), ["valid"]);
  assert.equal(storage.getItem(corrupt), null);
  assert.equal(storage.getItem(broken), null);
  assert.equal(outsider.snapshot().sends.other.content, "another account");
});

test("only the head of each conversation runs and temporary failures back off", () => {
  let now = 1;
  const store = createChatStore(memory(), "owner", () => now++);
  const a = store.enqueue({ clientMessageId: "a", conversationId: "first", content: "first" })!;
  store.enqueue({ clientMessageId: "b", conversationId: "first", content: "second" });
  store.enqueue({ clientMessageId: "c", conversationId: "other", content: "independent" });
  assert.deepEqual(runnableSends(store.snapshot().sends).map(entry => entry.clientMessageId), ["a", "c"]);
  const temporary = failureState({ ...a, attempts: 1 }, new ApiError(429, "rate_limited", new Headers({ "Retry-After": "5" })), 100);
  assert.equal(temporary.retryAt, 5100);
  assert.equal(failureState({ ...a, attempts: 3 }, new ApiError(503, "unavailable"), 100).retryAt, null);
  assert.equal(failureState(a, new ApiError(403, "conversation_access_denied"), 100).blocked, true);
  assert.equal(failureState(a, new ApiError(401, "unauthorized"), 100).status, "pending");
});
