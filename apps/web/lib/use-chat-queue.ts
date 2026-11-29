"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PublicMessage } from "@messaging/contracts";
import { createChatStore, type QueuedSend } from "./chat-storage";
import { api } from "./client-api";
import { failureState, maximumAttempts, runnableSends } from "./durable-outbox";
import type { MessageAttempt } from "./message-outbox";
import { fingerprintFile, matchesAttachment } from "./media";
import { uploadMedia } from "./upload-media";

function availableStorage() {
  // Durable processing across tabs requires Web Locks. An older browser can still send in this tab.
  try { return navigator.locks ? window.localStorage : null; } catch { return null; }
}

export function useChatQueue(userId: string, enabled: boolean, canSend: (id: string) => boolean,
  onConfirmed: (message: PublicMessage) => void) {
  const store = useMemo(() => createChatStore(availableStorage(), userId), [userId]);
  const [snapshot, setSnapshot] = useState(() => store.snapshot());
  const [online, setOnline] = useState(() => navigator.onLine);
  const [busy, setBusy] = useState(false);
  const [upload, setUpload] = useState<{ id: string; percentage: number | null } | null>(null);
  const uploadRequest = useRef<{ id: string; controller: AbortController } | null>(null);
  const active = useRef<AbortController | null>(null);
  const flushing = useRef(false);
  const explicit = useRef(new Set<string>());
  const latest = useRef({ enabled, canSend, onConfirmed });
  latest.current = { enabled, canSend, onConfirmed };

  const sync = useCallback(() => setSnapshot(store.snapshot()), [store]);
  const locked = useCallback(<T,>(task: () => Promise<T>, signal?: AbortSignal) =>
    navigator.locks ? navigator.locks.request(`chatapp-outbox:${userId}`, { signal }, task) : task(), [userId]);

  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    const change = (event: StorageEvent) => { if (store.ownsKey(event.key)) sync(); };
    const connectivity = () => { setOnline(navigator.onLine); sync(); };
    window.addEventListener("storage", change);
    window.addEventListener("online", connectivity);
    window.addEventListener("offline", connectivity);
    window.addEventListener("focus", connectivity);
    return () => {
      controller.abort();
      window.removeEventListener("storage", change);
      window.removeEventListener("online", connectivity);
      window.removeEventListener("offline", connectivity);
      window.removeEventListener("focus", connectivity);
    };
  }, [store, sync]);

  const pump = useCallback(async () => {
    const lifetime = active.current?.signal;
    if (flushing.current || !lifetime || lifetime.aborted || !latest.current.enabled) return;
    flushing.current = true;
    setBusy(true);
    try {
      await locked(async () => {
        if (lifetime.aborted || !latest.current.enabled) return;
        const now = Date.now();
        const entry = runnableSends(store.snapshot().sends).find(item => {
          if (item.permanent || !latest.current.canSend(item.conversationId) || item.fileName && !store.attachment(item.clientMessageId)) return false;
          if (explicit.current.has(item.clientMessageId)) return true;
          if (!navigator.onLine) return false;
          return item.status === "sending" ||
            (item.retryAt !== null ? item.retryAt <= now : item.status === "pending" && item.attempts === 0);
        });
        if (!entry) return;
        const id = entry.clientMessageId;
        const manuallyStarted = explicit.current.delete(id);
        // A tab can exit after taking its final retry. Recovered text can still be retried manually.
        if (!manuallyStarted && entry.attempts >= maximumAttempts) {
          store.update({ ...entry, status: "failed", retryAt: null });
          return;
        }
        const sending: QueuedSend = {
          ...entry, status: "sending", attempts: manuallyStarted && entry.status === "failed" ? 1 : entry.attempts + 1,
          retryAt: null, error: undefined,
        };
        store.update(sending);
        sync();
        const file = store.attachment(id);
        const endpoint = `conversations/${entry.conversationId}/${file ? "attachments" : "messages"}`;
        const cancellation = new AbortController();
        const signal = AbortSignal.any([lifetime, cancellation.signal, AbortSignal.timeout(file ? 120_000 : 20_000)]);
        const headers = new Headers({ "X-Chatapp-Message-Account": userId });
        if (file) {
          uploadRequest.current = { id, controller: cancellation };
          setUpload({ id, percentage: null });
          headers.set("Content-Type", file.type);
          headers.set("X-File-Name", encodeURIComponent(file.name));
          headers.set("X-Client-Message-Id", id);
          if (entry.replyToMessageId) headers.set("X-Reply-To-Message-Id", entry.replyToMessageId);
        }
        try {
          const message = file ? await uploadMedia<PublicMessage>(endpoint, file, headers, signal,
            percentage => setUpload({ id, percentage })) : await api<PublicMessage>(endpoint, {
            method: "POST", headers, signal,
            body: JSON.stringify({ clientMessageId: id, content: entry.content, replyToMessageId: entry.replyToMessageId }),
          });
          if (message.senderId !== userId || message.clientMessageId !== id || message.conversationId !== entry.conversationId) {
            throw new Error("unexpected_send_confirmation");
          }
          store.confirm(id, entry.conversationId);
          if (!lifetime.aborted && latest.current.canSend(entry.conversationId)) latest.current.onConfirmed(message);
        } catch (error) {
          if (lifetime.aborted) return;
          store.update(cancellation.signal.aborted
            ? { ...sending, status: "failed", error: "upload_cancelled", retryAt: null }
            : failureState(sending, error, Date.now()));
        } finally {
          if (file) {
            uploadRequest.current = null;
            if (!lifetime.aborted) setUpload(null);
          }
        }
      }, lifetime);
    } catch {
      // An unmounted workspace can be waiting for a request owned by another tab.
    } finally {
      flushing.current = false;
      if (!lifetime.aborted) {
        setBusy(false);
        sync();
      }
    }
  }, [locked, store, sync, userId]);

  useEffect(() => {
    if (busy || !enabled) return;
    let next = Number.POSITIVE_INFINITY;
    for (const item of runnableSends(snapshot.sends)) {
      if (!canSend(item.conversationId) || item.permanent || item.fileName && !store.attachment(item.clientMessageId)) continue;
      if (explicit.current.has(item.clientMessageId)) next = 0;
      else if (online && (item.status === "sending" || item.status === "pending" && item.attempts === 0)) next = 0;
      else if (online && item.retryAt !== null) next = Math.min(next, item.retryAt);
    }
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => { void pump(); }, Math.min(2_147_483_647, Math.max(0, next - Date.now())));
    return () => window.clearTimeout(timer);
  }, [busy, canSend, enabled, online, pump, snapshot.sends, store]);

  const writeDraft = useCallback((id: string, content: string) => { store.writeDraft(id, content); sync(); }, [store, sync]);
  const enqueue = useCallback(async (attempt: MessageAttempt, draftVersion?: string) => {
    const signal = active.current?.signal;
    if (!signal || signal.aborted) return false;
    const fingerprint = attempt.file ? await fingerprintFile(attempt.file) : undefined;
    if (signal.aborted) return false;
    // Enqueue uses short, separate coordination so a long upload cannot block drafting another message.
    const append = () => store.enqueue(attempt, draftVersion, fingerprint);
    const entry = await (navigator.locks
      ? navigator.locks.request(`chatapp-enqueue:${userId}`, { signal }, append)
      : append());
    if (!entry) return false;
    explicit.current.add(entry.clientMessageId);
    sync();
    return true;
  }, [store, sync, userId]);
  const retry = useCallback((id: string) => { explicit.current.add(id); sync(); }, [sync]);
  const reselect = useCallback(async (id: string, file: File) => {
    const original = store.queued(id);
    if (!original?.fingerprint || !await matchesAttachment(file, original.fingerprint)) return false;
    const signal = active.current?.signal;
    if (!signal || signal.aborted) return false;
    return locked(async () => {
      const current = store.queued(id);
      if (!current || !store.restoreAttachment(id, file)) return false;
      // Wait for an explicit retry, including when the earlier page exited during a request.
      store.update({ ...current, status: "failed", retryAt: null });
      sync();
      return true;
    }, signal);
  }, [locked, store, sync]);
  const cancelUpload = useCallback((id: string) => {
    if (uploadRequest.current?.id === id) uploadRequest.current.controller.abort();
  }, []);
  const discard = useCallback((id: string) => {
    const signal = active.current?.signal;
    if (!signal || signal.aborted) return;
    void locked(async () => {
      explicit.current.delete(id);
      store.remove(id);
      sync();
    }, signal).catch(() => undefined);
  }, [locked, store, sync]);
  const confirm = useCallback((conversationId: string, messages: PublicMessage[]) => {
    let changed = false;
    for (const message of messages) {
      if (message.senderId !== userId || !store.queued(message.clientMessageId)) continue;
      store.confirm(message.clientMessageId, conversationId);
      explicit.current.delete(message.clientMessageId);
      changed = true;
    }
    if (changed) sync();
  }, [store, sync, userId]);
  const invalidate = useCallback((id: string) => { store.invalidate(id); sync(); }, [store, sync]);
  const clear = useCallback(() => { explicit.current.clear(); store.clear(); sync(); }, [store, sync]);

  return { ...snapshot, writeDraft, enqueue, retry, discard, confirm, invalidate, clear, upload, reselect, cancelUpload, attachment: store.attachment };
}
