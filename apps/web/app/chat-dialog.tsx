"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";

export function ChatDialog({ title, onClose, children, presentation = "modal" }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  presentation?: "modal" | "details" | "viewer" | "story";
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!element.open) element.showModal();
    return () => {
      if (element.open) element.close();
      requestAnimationFrame(() => {
        const visibleDialog = [...document.querySelectorAll("dialog[open]")].at(-1);
        if (trigger?.isConnected && document.activeElement === document.body &&
          (!visibleDialog || visibleDialog.contains(trigger))) {
          trigger.focus({ preventScroll: true });
        }
      });
    };
  }, []);

  return <dialog ref={dialog} className={`chat-dialog${presentation === "modal" ? "" : ` chat-dialog-${presentation}`}`} aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <header className="chat-dialog-header">
      <h2 id={titleId}>{title}</h2>
      <button type="button" className="quiet-button" onClick={onClose}>Close</button>
    </header>
    {children}
  </dialog>;
}
