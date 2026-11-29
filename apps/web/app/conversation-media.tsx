"use client";

import { useState } from "react";
import type { PublicAttachment, PublicMessage } from "@messaging/contracts";
import { Icon, SkeletonList } from "./ui";

export function attachmentUrl(attachment: PublicAttachment) {
  return `/api/backend${attachment.downloadPath.replace(/^\/v1/, "")}`;
}

function SharedAttachment({ attachment }: { attachment: PublicAttachment }) {
  const [previewFailed, setPreviewFailed] = useState(false);
  const [status, setStatus] = useState<"idle" | "checking" | "available" | "unavailable" | "failed">("idle");
  const url = attachmentUrl(attachment);
  async function check() {
    setStatus("checking");
    try {
      const response = await fetch(url, { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(10_000) });
      setStatus(response.ok ? "available" : [401, 403, 404, 410].includes(response.status) ? "unavailable" : "failed");
    } catch { setStatus("failed"); }
  }
  return <li className="shared-attachment">
    {attachment.category === "image" && !previewFailed && <img className="shared-preview" src={url} alt="" loading="lazy"
      decoding="async" onError={() => setPreviewFailed(true)} />}
    <div className="shared-caption"><Icon name={attachment.category === "image" ? "image" : "paperclip"} size={16} />
      <span>{attachment.fileName}</span>
    </div>
    {previewFailed && <span className="field-hint">Preview unavailable</span>}
    {status === "available" ? <a className="quiet-button" href={url} target="_blank" rel="noreferrer">Open file</a>
      : <button type="button" className="quiet-button" disabled={status === "checking"} onClick={() => void check()}>
        {status === "checking" ? "Checking…" : status === "idle" ? "Check availability" : "Check again"}
      </button>}
    {status === "unavailable" && <span className="field-hint" role="status">This attachment is unavailable.</span>}
    {status === "failed" && <span className="field-hint" role="status">Couldn’t check this attachment. Try again.</span>}
  </li>;
}

export function ConversationMedia({ messages, loading, hasOlder, olderLoading, onLoadOlder }: {
  messages: PublicMessage[];
  loading: boolean;
  hasOlder: boolean;
  olderLoading: boolean;
  onLoadOlder: () => Promise<void>;
}) {
  const [kind, setKind] = useState<"images" | "files">("images");
  const attachments = messages.flatMap(message => !message.deletedAt && message.attachment ? [message.attachment] : []);
  const matches = attachments.filter(attachment => kind === "images" ? attachment.category === "image" : attachment.category !== "image").reverse();
  return <div className="dialog-content-stack">
    <div className="account-tabs" aria-label="Attachment type">
      <button type="button" aria-pressed={kind === "images"} onClick={() => setKind("images")}>Images</button>
      <button type="button" aria-pressed={kind === "files"} onClick={() => setKind("files")}>Files</button>
    </div>
    {loading && !matches.length ? <SkeletonList label="Loading message attachments…" /> :
      !matches.length && <p className="field-hint">{kind === "images" ? "No images in loaded messages." : "No files in loaded messages."}</p>}
    {!!matches.length && <ul className="shared-attachments" aria-label={kind === "images" ? "Shared images" : "Shared files"}>
      {matches.map(attachment => <SharedAttachment key={attachment.id} attachment={attachment} />)}
    </ul>}
    {hasOlder && <button type="button" className="quiet-button" disabled={olderLoading}
      onClick={() => void onLoadOlder()}>{olderLoading ? "Loading…" : "Load earlier messages"}</button>}
  </div>;
}
