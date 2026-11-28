import type { MessagePage, MessageSyncPage } from "@messaging/contracts";
import { ApiError } from "./http-error.ts";

type Options = {
  conversationId: string;
  cursor: string | undefined;
  signal: AbortSignal;
  request: <T>(path: string, init: RequestInit) => Promise<T>;
  onPage: (page: MessagePage) => void;
  onChanges: (page: MessageSyncPage) => void;
};

export async function syncTimeline({ conversationId, cursor, signal, request, onPage, onChanges }: Options) {
  const path = `conversations/${conversationId}`;
  let reset = false;
  while (!signal.aborted) {
    if (cursor === undefined) {
      const baseline = await request<MessageSyncPage>(path + "/sync", { signal });
      const page = await request<MessagePage>(path + "/messages?limit=50", { signal });
      if (signal.aborted) return;
      cursor = baseline.cursor;
      onPage(page);
    }
    let changes: MessageSyncPage;
    try {
      changes = await request<MessageSyncPage>(path + "/sync?after=" + encodeURIComponent(cursor), { signal });
    } catch (error) {
      if (!reset && error instanceof ApiError && error.status === 400 && error.message === "invalid_cursor") {
        cursor = undefined;
        reset = true;
        continue;
      }
      throw error;
    }
    if (signal.aborted) return;
    if (changes.hasMore && changes.cursor === cursor) throw new Error("invalid_sync_cursor");
    onChanges(changes);
    if (!changes.hasMore) return;
    cursor = changes.cursor;
  }
}
