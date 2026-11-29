"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Socket } from "socket.io-client";
import type { ConversationReadCursorEvent, ConversationReadCursorView, DeliveryCursor, DeliveryCursorEvent } from "@messaging/contracts";
import { api } from "./client-api";
import { comparePosition } from "./conversation-signals";

type Activity = { conversationId: string; userId: string };
type Signals = { id: string | null; reads: ConversationReadCursorView[]; deliveries: DeliveryCursor[]; typing: string[] };
const empty: Signals = { id: null, reads: [], deliveries: [], typing: [] };

export function useConversationSignals(id: string | null, userId: string, socket: Socket | null, online: boolean, revision: number) {
  const [signals, setSignals] = useState<Signals>(empty);
  const outgoing = useRef<{ lastStart: number; stop: ReturnType<typeof setTimeout> | undefined }>({ lastStart: 0, stop: undefined });

  const stopTyping = useCallback(() => {
    clearTimeout(outgoing.current.stop);
    if (id && outgoing.current.lastStart && socket?.connected) socket.emit("typing:stop", { conversationId: id });
    outgoing.current.lastStart = 0;
  }, [id, socket]);

  const sendTyping = useCallback((content: string) => {
    if (!content.trim()) { stopTyping(); return; }
    if (!id || !socket?.connected) return;
    const now = Date.now();
    if (now - outgoing.current.lastStart >= 1800) {
      socket.emit("typing:start", { conversationId: id });
      outgoing.current.lastStart = now;
    }
    clearTimeout(outgoing.current.stop);
    outgoing.current.stop = setTimeout(stopTyping, 2600);
  }, [id, socket, stopTyping]);

  useEffect(() => () => { stopTyping(); }, [stopTyping]);

  useEffect(() => {
    setSignals({ ...empty, id });
    if (!id) return;
    const controller = new AbortController();
    const { signal } = controller;
    const path = `conversations/${id}`;
    const expirations = new Map<string, ReturnType<typeof setTimeout>>();
    const set = (work: (current: Signals) => Signals) => {
      if (!signal.aborted) setSignals(current => current.id === id ? work(current) : current);
    };
    function read(event: ConversationReadCursorView) {
      set(current => {
        const existing = current.reads.find(row => row.userId === event.userId);
        if (existing?.readAt && (!event.readAt || event.readAt < existing.readAt)) return current;
        return { ...current, reads: [...current.reads.filter(row => row.userId !== event.userId), event] };
      });
    }
    function delivery(event: DeliveryCursor) {
      set(current => {
        const previous = current.deliveries.find(row => row.userId === event.userId);
        if (previous?.lastDeliveredPosition && (!event.lastDeliveredPosition ||
          comparePosition(event.lastDeliveredPosition, previous.lastDeliveredPosition) < 0)) return current;
        return { ...current, deliveries: [...current.deliveries.filter(row => row.userId !== event.userId), event] };
      });
    }
    function onRead(event: ConversationReadCursorEvent) { if (event.conversationId === id) read(event); }
    function onDelivery(event: DeliveryCursorEvent) { if (event.conversationId === id) delivery(event); }
    function onStop(event: Activity) {
      if (event.conversationId !== id) return;
      clearTimeout(expirations.get(event.userId));
      expirations.delete(event.userId);
      set(current => ({ ...current, typing: current.typing.filter(person => person !== event.userId) }));
    }
    function onStart(event: Activity) {
      if (event.conversationId !== id || event.userId === userId) return;
      clearTimeout(expirations.get(event.userId));
      expirations.set(event.userId, setTimeout(() => onStop(event), 4500));
      set(current => current.typing.includes(event.userId) ? current : { ...current, typing: [...current.typing, event.userId] });
    }
    socket?.on("typing:start", onStart).on("typing:stop", onStop)
      .on("conversation:read", onRead).on("conversation:delivered", onDelivery);
    if (online) {
      void api<ConversationReadCursorView[]>(path + "/read-cursors", { signal }).then(rows => rows.forEach(read)).catch(() => undefined);
      void api<DeliveryCursor[]>(path + "/delivery-cursors", { signal }).then(rows => rows.forEach(delivery)).catch(() => undefined);
    }
    return () => {
      controller.abort();
      for (const timeout of expirations.values()) clearTimeout(timeout);
      socket?.off("typing:start", onStart).off("typing:stop", onStop)
        .off("conversation:read", onRead).off("conversation:delivered", onDelivery);
    };
  }, [id, online, revision, socket, userId]);

  return { ...(signals.id === id ? signals : empty), sendTyping, stopTyping };
}
