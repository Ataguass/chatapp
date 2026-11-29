import type { DirectCallRecord } from "@messaging/contracts";

export function callHistoryDetails(call: DirectCallRecord, userId: string) {
  const incoming = call.recipientId === userId;
  let status = call.endedAt ? "Ended" : call.acceptedAt ? "In progress" : "Ringing";
  const missed = incoming && !call.acceptedAt && call.endReason === "no_answer";
  if (missed) status = "Missed";
  else if (call.endReason === "no_answer") status = "No answer";
  else if (call.endReason === "declined") status = "Declined";
  else if (call.endReason === "offline") status = "Offline";
  else if (call.endReason === "disconnected" || call.endReason === "interrupted") status = "Interrupted";
  else if (call.endReason === "unavailable") status = "Unavailable";
  else if (call.endedAt && !call.acceptedAt) status = "Canceled";
  const elapsed = call.acceptedAt && call.endedAt ? Math.max(0, Math.floor((Date.parse(call.endedAt) - Date.parse(call.acceptedAt)) / 1000)) : null;
  const duration = elapsed === null || !Number.isFinite(elapsed) ? null : `${Math.floor(elapsed / 60)}m ${elapsed % 60}s`;
  return { status, direction: incoming ? "Incoming" : "Outgoing", missed, duration };
}
