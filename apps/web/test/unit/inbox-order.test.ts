import assert from "node:assert/strict";
import { test } from "node:test";
import type { PublicMessage } from "@messaging/contracts";
import { orderInboxEntries } from "../../lib/inbox-order.ts";
import { mergeMessages } from "../../lib/message-history.ts";

const direct = { id: "direct", createdAt: "2026-12-03T09:25:15.000Z" };
const group = { id: "group", createdAt: "2026-12-03T09:25:19.000Z" };
const groupMessage = message(group.id, "1", "2026-12-03T09:25:37.306Z");

function message(conversationId: string, position: string, createdAt: string): PublicMessage {
  return {
    id: conversationId + "-" + position, conversationId, position, createdAt,
    senderId: "sender", type: "text", content: "Synthetic message", clientMessageId: position,
    attachment: null, reactions: [], deletedAt: null, editedAt: null, replyTo: null, replyToMessageId: null,
  };
}

const ids = (rows: ReturnType<typeof orderInboxEntries>) => rows.map(row => row.entry.id);

test("equal activity orders by conversation ID regardless of snapshot or delivery order", () => {
  const tied = message(direct.id, "1", groupMessage.createdAt);
  assert.deepEqual(ids(orderInboxEntries([group, direct], { group: [groupMessage], direct: [tied] })), ["direct", "group"]);
  assert.deepEqual(ids(orderInboxEntries([direct, group], { direct: [tied], group: [groupMessage] })), ["direct", "group"]);
});

test("a delayed lower position and a duplicate cannot replace the newest preview", () => {
  const newest = message(direct.id, "10", "2026-12-03T09:25:38.000Z");
  const delayed = message(direct.id, "9", "2026-12-03T09:25:39.000Z");
  const firstClient = mergeMessages([newest], [delayed, newest]);
  const secondClient = mergeMessages([delayed], [newest, newest]);
  assert.equal(firstClient.length, 2);
  for (const snapshot of [firstClient, secondClient, [newest]]) {
    const rows = orderInboxEntries([group, direct], { group: [groupMessage], direct: snapshot });
    assert.deepEqual(ids(rows), ["direct", "group"]);
    assert.equal(rows[0].latest?.id, newest.id);
  }
});

test("a higher position with a reversed timestamp wins its own preview only", () => {
  const earlier = message(direct.id, "1", "2026-12-03T09:25:37.310Z");
  const recordedBackwards = message(direct.id, "2", "2026-12-03T09:25:36.588Z");
  const rows = orderInboxEntries([direct, group], {
    direct: mergeMessages([earlier], [recordedBackwards]),
    group: [groupMessage],
  });
  assert.deepEqual(ids(rows), ["group", "direct"]);
  assert.equal(rows[1].latest?.id, recordedBackwards.id);
});

test("a refresh with no known messages falls back to the conversation creation date", () => {
  const result = orderInboxEntries([direct, group], {});
  assert.deepEqual(ids(result), ["group", "direct"]);
  assert.ok(result.every(row => row.latest === undefined));
});
