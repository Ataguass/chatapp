"use client";

import { useCallback, useEffect, useRef, useState } from "react";

const storageKey = "chatapp.inboxWidth";
const minimum = 300;
const maximum = 424;
const initial = 344;
const clamp = (value: number) => Math.round(Math.max(minimum, Math.min(maximum, value)));

export function useInboxWidth() {
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    try {
      const stored = localStorage.getItem(storageKey);
      const value = stored === null ? initial : Number(stored);
      if (Number.isFinite(value)) setWidth(clamp(value));
    } catch { /* Resizing remains available for this session. */ }
  }, []);
  const update = useCallback((value: number, persist: boolean) => {
    const next = clamp(value);
    setWidth(next);
    if (persist) {
      try { localStorage.setItem(storageKey, String(next)); } catch { /* Storage may be disabled. */ }
    }
  }, []);
  return [width, update] as const;
}

export function InboxResize({ width, onWidth }: { width: number; onWidth: (width: number, persist: boolean) => void }) {
  const drag = useRef<{ id: number; start: number; width: number } | null>(null);
  return <div className="inbox-resize" role="separator" aria-label="Resize conversation list" aria-controls="inbox-content"
    aria-orientation="vertical" aria-valuemin={minimum} aria-valuemax={maximum} aria-valuenow={width}
    tabIndex={0} onPointerDown={event => {
      if (event.button !== 0) return;
      event.currentTarget.focus();
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { id: event.pointerId, start: event.clientX, width };
    }} onPointerMove={event => {
      const start = drag.current;
      if (start?.id === event.pointerId) onWidth(start.width + event.clientX - start.start, false);
    }} onPointerUp={event => {
      const start = drag.current;
      if (start?.id !== event.pointerId) return;
      drag.current = null;
      onWidth(start.width + event.clientX - start.start, true);
    }} onLostPointerCapture={() => { drag.current = null; }} onKeyDown={event => {
      const next = event.key === "ArrowLeft" ? width - 16 : event.key === "ArrowRight" ? width + 16
        : event.key === "Home" ? minimum : event.key === "End" ? maximum : null;
      if (next === null) return;
      event.preventDefault();
      onWidth(next, true);
    }} />;
}
