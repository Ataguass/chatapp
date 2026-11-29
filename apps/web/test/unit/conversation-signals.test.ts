import assert from "node:assert/strict";
import { test } from "node:test";
import { applyReaction, receiptLabel } from "../../lib/conversation-signals.ts";
import type { PublicMessage } from "@messaging/contracts";

test("live reaction counts replace snapshots and other actors cannot change my pressed state", () => {
  const existing = [{ emoji: "👍", count: 1, reactedByMe: true }];
  assert.deepEqual(applyReaction(existing, { emoji: "👍", count: 3, active: true, userId: "friend" }, "me"),
    [{ emoji: "👍", count: 3, reactedByMe: true }]);
  assert.deepEqual(applyReaction(existing, { emoji: "👍", count: 0, active: false, userId: "me" }, "me"), []);
});

test("read status follows known cursor positions and falls back to delivery when read rank is unknown", () => {
  const message = { id: "sent", position: "10" } as PublicMessage;
  const delivery = [{ userId: "peer", lastDeliveredMessageId: "current", lastDeliveredPosition: "12", deliveredAt: "time" }];
  const reads = [{ userId: "peer", lastReadMessageId: "unknown", readAt: "time" }];
  assert.equal(receiptLabel(message, new Map(), reads, delivery, ["peer"], false), "Delivered");
  assert.equal(receiptLabel(message, new Map([["unknown", "11"]]), reads, delivery, ["peer"], false), "Read");
  assert.equal(receiptLabel(message, new Map([["unknown", "9"]]), reads, delivery, ["peer"], true), "Delivered to 1");
  assert.equal(receiptLabel(message, new Map(), reads, delivery, ["other"], false), "Sent");
});
