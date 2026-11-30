import assert from "node:assert/strict";
import { test } from "node:test";
import { applyReaction, createReceiptLabeler, receiptLabel } from "../../lib/conversation-signals.ts";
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

test("a shared receipt projection keeps direct and group receipt boundaries consistent across rows", () => {
  const message = (id: string, position: string) => ({ id, position } as PublicMessage);
  const reads = [
    { userId: "first", lastReadMessageId: "at-twelve", readAt: "time" },
    { userId: "second", lastReadMessageId: "at-fifteen", readAt: "time" },
    { userId: "removed", lastReadMessageId: "at-ninety", readAt: "time" },
  ];
  const deliveries = [
    { userId: "first", lastDeliveredMessageId: "at-twelve", lastDeliveredPosition: "12", deliveredAt: "time" },
    { userId: "second", lastDeliveredMessageId: "later", lastDeliveredPosition: "18", deliveredAt: "time" },
  ];
  const label = createReceiptLabeler(new Map([["at-fifteen", "15"], ["at-ninety", "90"]]), reads, deliveries, ["first", "second"], true);
  assert.deepEqual([label(message("earlier", "9")), label(message("after-first", "13")),
    label(message("after-read", "16")), label(message("later", "19"))], ["Read by 2", "Read by 1", "Delivered to 1", "Sent"]);
});
