import assert from "node:assert/strict";
import { test } from "node:test";
import type { DirectCallRecord } from "@messaging/contracts";
import { callHistoryDetails } from "../../lib/calls/history.ts";

const base: DirectCallRecord = {
  id: "call", conversationId: "chat", callerId: "caller", recipientId: "recipient", kind: "voice",
  startedAt: "2026-11-30T01:00:00Z", acceptedAt: null, endedAt: null, endReason: null,
};

test("call history distinguishes recipient missed calls, caller no-answer, declines and cancellation", () => {
  const endedAt = "2026-11-30T01:00:45Z";
  const missed = { ...base, endedAt, endReason: "no_answer" as const };
  assert.deepEqual(callHistoryDetails(missed, "recipient"), { status: "Missed", direction: "Incoming", missed: true, duration: null });
  assert.deepEqual(callHistoryDetails(missed, "caller"), { status: "No answer", direction: "Outgoing", missed: false, duration: null });
  assert.equal(callHistoryDetails({ ...base, endedAt, endReason: "declined" }, "recipient").status, "Declined");
  assert.equal(callHistoryDetails({ ...base, endedAt, endReason: "ended" }, "recipient").status, "Canceled");
});

test("call history derives a duration from server timestamps and preserves interruption reasons", () => {
  const row: DirectCallRecord = { ...base, acceptedAt: "2026-11-30T01:00:12Z", endedAt: "2026-11-30T01:01:18Z", endReason: "interrupted" };
  assert.deepEqual(callHistoryDetails(row, "recipient"), { status: "Interrupted", direction: "Incoming", missed: false, duration: "1m 6s" });
  assert.equal(callHistoryDetails(base, "recipient").duration, null);
});
