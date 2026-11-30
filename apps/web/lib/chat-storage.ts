import type { MessageAttempt } from "./message-outbox.ts";
import type { AttachmentFingerprint } from "./media.ts";

export type RecordStorage = Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">;
export const draftLifetime = 7 * 86_400_000;
export const sendLifetime = 86_400_000;
export const queueLimit = 64;

export type Draft = { content: string; version: string; at: number };
type Stored = { at: number };
export type QueuedSend = Omit<MessageAttempt, "file"> & Stored & {
  draftVersion?: string;
  fileName?: string;
  fingerprint?: AttachmentFingerprint;
  status: "pending" | "sending" | "failed";
  attempts: number;
  retryAt: number | null;
  blocked?: boolean;
  permanent?: boolean;
  error?: string;
};
export type ChatSnapshot = { drafts: Record<string, Draft>; sends: Record<string, QueuedSend>; volatile: boolean };

export function createChatStore(storage: RecordStorage | null, userId: string, now = Date.now) {
  const prefix = `chatapp.chat.v1.${encodeURIComponent(userId)}.`;
  const overlay = new Map<string, string | null>();
  const files = new Map<string, File>();
  let volatile = !storage;

  function read(key: string) {
    if (overlay.has(key)) return overlay.get(key) ?? null;
    try { return storage?.getItem(key) ?? null; }
    catch { volatile = true; return null; }
  }

  function write(key: string, value: Stored | null) {
    const serialized = value && JSON.stringify(value);
    try {
      if (!storage) throw new Error("storage_unavailable");
      if (serialized !== null) storage.setItem(key, serialized);
      else storage.removeItem(key);
      overlay.delete(key);
    } catch {
      volatile = true;
      overlay.set(key, serialized);
    }
  }

  function keys() {
    const set = new Set(overlay.keys());
    try {
      for (let i = 0; storage && i < storage.length; i++) {
        const key = storage.key(i);
        if (key?.startsWith(prefix)) set.add(key);
      }
    } catch { volatile = true; }
    return set;
  }

  function record<T extends Stored>(key: string, lifetime: number): T | null {
    const raw = read(key);
    if (!raw) return null;
    try {
      const value = JSON.parse(raw) as T;
      if (value && Number.isSafeInteger(value.at) && now() - value.at < lifetime) return value;
    } catch { /* Discard corrupt entries. */ }
    write(key, null);
    return null;
  }

  function draftKey(id: string) { return prefix + "draft:" + id; }
  function contentKey(version: string) { return prefix + "text:" + version; }
  function queueKey(id: string) { return prefix + "send:" + id; }
  function queued(id: string) {
    const key = queueKey(id);
    const entry = record<QueuedSend>(key, sendLifetime);
    if (!entry) return null;
    if (entry.clientMessageId === id && typeof entry.conversationId === "string" &&
        typeof entry.content === "string" && (entry.fileName === undefined || typeof entry.fileName === "string") &&
        (entry.status === "pending" || entry.status === "sending" || entry.status === "failed") &&
        Number.isSafeInteger(entry.attempts) && entry.attempts >= 0 &&
        (entry.retryAt === null || Number.isSafeInteger(entry.retryAt))) return entry;
    write(key, null);
    files.delete(id);
    return null;
  }

  function snapshot(): ChatSnapshot {
    const drafts: Record<string, Draft> = Object.create(null);
    const sends: Record<string, QueuedSend> = Object.create(null);
    for (const key of keys()) {
      const [kind, id] = key.slice(prefix.length).split(":", 2);
      if (kind === "draft") {
        const pointer = record<Pick<Draft, "at" | "version">>(key, draftLifetime);
        const draft = pointer && typeof pointer.version === "string" ? record<Draft>(contentKey(pointer.version), draftLifetime) : null;
        if (draft && typeof draft.content === "string") drafts[id] = draft;
      }
      if (kind === "send") {
        const entry = queued(id);
        if (entry?.clientMessageId === id && typeof entry.conversationId === "string") sends[id] = entry;
        else files.delete(id);
      }
      if (kind === "text") record(key, draftLifetime);
    }
    for (const id of files.keys()) if (!sends[id]) files.delete(id);
    return { drafts: { ...drafts }, sends: { ...sends }, volatile };
  }

  function writeDraft(conversationId: string, content: string) {
    const key = draftKey(conversationId);
    const previous = record<Pick<Draft, "at" | "version">>(key, draftLifetime);
    const draft = content ? { content, version: crypto.randomUUID(), at: now() } : null;
    if (draft) write(contentKey(draft.version), draft);
    const pointer = draft && { at: draft.at, version: draft.version };
    write(key, pointer);
    if (previous) write(contentKey(previous.version), null);
    return draft;
  }

  function enqueue({ file, ...input }: MessageAttempt, draftVersion?: string, fingerprint?: AttachmentFingerprint) {
    const entries = Object.values(snapshot().sends);
    const duplicate = draftVersion && entries.find(entry => entry.conversationId === input.conversationId && entry.draftVersion === draftVersion);
    if (duplicate) return duplicate;
    if (entries.length >= queueLimit) return null;
    if (file) files.set(input.clientMessageId, file);
    const entry: QueuedSend = {
      ...input, fileName: file?.name, fingerprint, draftVersion, status: "pending", attempts: 0, retryAt: null,
      at: entries.reduce((latest, prior) => Math.max(latest, prior.at + 1), now()),
    };
    write(queueKey(input.clientMessageId), entry);
    return entry;
  }

  function remove(id: string) {
    files.delete(id);
    write(queueKey(id), null);
  }

  function confirm(id: string, conversationId?: string) {
    const entry = queued(id);
    if (!entry || (conversationId && entry.conversationId !== conversationId)) return;
    // Delete only the submitted content. Another tab may already have advanced the pointer.
    if (entry.draftVersion) write(contentKey(entry.draftVersion), null);
    remove(id);
  }

  return {
    snapshot, writeDraft, enqueue, queued, confirm, remove,
    ownsKey: (key: string | null) => key === null || key.startsWith(prefix),
    attachment: (id: string) => files.get(id),
    restoreAttachment(id: string, file: File) {
      if (!queued(id)?.fingerprint) return false;
      files.set(id, file);
      return true;
    },
    update(entry: QueuedSend) {
      if (queued(entry.clientMessageId)) write(queueKey(entry.clientMessageId), entry);
    },
    invalidate(conversationId: string) {
      writeDraft(conversationId, "");
      for (const entry of Object.values(snapshot().sends)) {
        if (entry.conversationId === conversationId) remove(entry.clientMessageId);
      }
    },
    clear() {
      files.clear();
      for (const key of keys()) write(key, null);
    },
  };
}
