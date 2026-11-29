import type { QueuedSend } from "./chat-storage.ts";
import { ApiError } from "./http-error.ts";

export const maximumAttempts = 3;

export function runnableSends(sends: Record<string, QueuedSend>) {
  const lanes = new Set<string>();
  return Object.values(sends).sort((a, b) => a.at - b.at || a.clientMessageId.localeCompare(b.clientMessageId))
    .filter(entry => {
      if (lanes.has(entry.conversationId)) return false;
      lanes.add(entry.conversationId);
      return true;
    });
}

export function failureState(entry: QueuedSend, error: unknown, now: number): QueuedSend {
  const code = error instanceof ApiError ? error.message : "send_failed";
  if (error instanceof ApiError && (error.status === 401 || code === "account_changed")) {
    return { ...entry, status: "pending", retryAt: now + 2500, error: code };
  }
  const blocked = error instanceof ApiError && (error.status === 403 || ["conversation_not_found", "conversation_closed"].includes(code));
  const permanent = error instanceof ApiError && !error.retryable;
  const canRetry = !permanent && entry.attempts < maximumAttempts;
  const delay = error instanceof ApiError ? error.retryAfterMs ?? 0 : 0;
  return { ...entry, status: "failed", blocked, permanent, error: code,
    retryAt: canRetry ? now + Math.max(delay, 2500 * 2 ** Math.max(0, entry.attempts - 1)) : null };
}
