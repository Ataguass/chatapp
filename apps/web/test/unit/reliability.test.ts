import assert from "node:assert/strict";
import { test } from "node:test";
import type { PublicMessage } from "@messaging/contracts";
import { ApiError, readJson } from "../../lib/http-error.ts";
import { createSingleFlight } from "../../lib/single-flight.ts";
import { createMessageAttempt, sendAttempt } from "../../lib/message-outbox.ts";
import { syncTimeline } from "../../lib/timeline-sync.ts";
import { mergeMessages } from "../../lib/message-history.ts";

test("JSON errors preserve 503 status, retry timing and request id", async () => {
  await assert.rejects(readJson(new Response('{"error":"temporarily_unavailable"}', {
    status: 503, headers: { "Retry-After": "3", "X-Request-Id": "request-1" },
  })), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 503);
    assert.equal(error.retryAfterMs, 3000);
    assert.equal(error.requestId, "request-1");
    return true;
  });
});

test("simultaneous uses of the same rotating credential share one upstream request", async () => {
  const rotate = createSingleFlight<string, string>();
  const deferred = Promise.withResolvers<string>();
  let requests = 0;
  const request = () => { requests++; return deferred.promise; };
  const first = rotate("one", request);
  const second = rotate("one", request);
  deferred.resolve("replacement");
  assert.deepEqual(await Promise.all([first, second]), ["replacement", "replacement"]);
  assert.equal(requests, 1);
  assert.equal(await rotate("one", async () => "fresh-attempt"), "fresh-attempt");
});

test("an uncertain response leaves a failed attempt with the same client id for explicit retry", async () => {
  const original = createMessageAttempt({ conversationId: "chat", content: "Hello", replyToMessageId: "reply" });
  const ids: string[] = [];
  const sender = async (input: typeof original) => {
    ids.push(input.clientMessageId);
    if (ids.length === 1) throw new ApiError(503, "service_unavailable");
    return { id: "stored" } as PublicMessage;
  };
  const states: string[] = [];
  await assert.rejects(sendAttempt(original, sender, state => states.push(state.status)), /service_unavailable/);
  assert.equal((await sendAttempt(original, sender, state => states.push(state.status))).id, "stored");
  assert.deepEqual(ids, [original.clientMessageId, original.clientMessageId]);
  assert.deepEqual(states, ["pending", "failed", "pending", "sent"]);
});

test("a rejected cursor gets a fresh baseline before replaying missed events", async () => {
  const requested: string[] = [];
  const cursors: string[] = [];
  const message = { id: "missed" } as PublicMessage;
  await syncTimeline({
    conversationId: "chat", cursor: "99", signal: new AbortController().signal,
    request: async <T>(path: string) => {
      requested.push(path);
      if (path.endsWith("after=99")) throw new ApiError(400, "invalid_cursor");
      if (path.endsWith("/sync")) return { cursor: "4" } as T;
      if (path.includes("/messages")) return { messages: [], nextCursor: null } as T;
      return { messages: [message], removedMessageIds: [], cursor: "5", hasMore: false } as T;
    },
    onPage: () => undefined, onChanges: changes => { cursors.push(changes.cursor); },
  });
  assert.equal(requested.length, 4);
  assert.deepEqual(cursors, ["5"]);
});

test("an older history page cannot reintroduce a deleted message or quoted content", () => {
  const deletedAt = "2026-11-28T10:00:00.000Z";
  const first = { id: "one", position: "9", content: "old", deletedAt: null } as PublicMessage;
  const second = { id: "two", position: "10", content: "reply", deletedAt: null,
    replyTo: { id: "one", senderId: "one", deletedAt: null, content: "old" } } as PublicMessage;
  const result = mergeMessages([], [second, first], new Map([["one", deletedAt]]));
  assert.deepEqual(result.map(message => message.id), ["one", "two"]);
  assert.equal(result[0].content, "");
  assert.equal(result[1].replyTo?.deletedAt, deletedAt);
  assert.equal(result[1].replyTo?.content, "");
});
