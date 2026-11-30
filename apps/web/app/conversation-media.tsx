"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { PublicAttachment, PublicMessage } from "@messaging/contracts";
import { formatMediaSize, privateMediaUrl } from "../lib/media";
import { Icon, SkeletonList } from "./ui";

function SharedAttachment({ attachment, onOpen }: { attachment: PublicAttachment; onOpen: (id: string) => void }) {
  const [previewFailed, setPreviewFailed] = useState(false);
  const [status, setStatus] = useState<"idle" | "checking" | "available" | "unavailable" | "failed">("idle");
  const request = useRef<AbortController | null>(null);
  const url = privateMediaUrl(attachment.downloadPath);
  const visual = attachment.category === "image" || attachment.category === "video";
  useEffect(() => () => { request.current?.abort(); }, [url]);
  async function check() {
    if (!url) return;
    request.current?.abort();
    const pending = new AbortController();
    request.current = pending;
    setStatus("checking");
    try {
      const signal = AbortSignal.any([pending.signal, AbortSignal.timeout(10_000)]);
      const response = await fetch(url, { method: "HEAD", cache: "no-store", signal });
      if (!pending.signal.aborted) setStatus(response.ok ? "available" : [401, 403, 404, 410].includes(response.status) ? "unavailable" : "failed");
    } catch { if (!pending.signal.aborted) setStatus("failed"); }
    finally { if (request.current === pending) request.current = null; }
  }
  return <li className="shared-attachment">
    {visual && url && <button className="shared-tile" type="button" aria-label={`View ${attachment.fileName}`} onClick={() => onOpen(attachment.id)}>
      {attachment.category === "image" && !previewFailed ? <img className="shared-preview" src={url} alt="" loading="lazy" fetchPriority="low"
        decoding="async" onError={() => setPreviewFailed(true)} /> : <Icon name={attachment.category === "video" ? "play" : "image"} size={24} />}
    </button>}
    <div className="shared-caption"><Icon name={attachment.category === "image" ? "image" : "paperclip"} size={16} />
      <span>{attachment.fileName}<small>{formatMediaSize(attachment.sizeBytes)}</small></span>
    </div>
    {previewFailed && <span className="field-hint">Preview unavailable</span>}
    {!url && <span className="field-hint" role="status">This attachment is unavailable.</span>}
    {!visual && url && (status === "available" ? <div className="shared-file-actions">
      <a className="quiet-button" href={url} target="_blank" rel="noreferrer">Open file</a>
      <a className="icon-button" title="Download file" aria-label={`Download ${attachment.fileName}`} href={url} download><Icon name="download" size={17} /></a>
    </div> : <button type="button" className="quiet-button" disabled={status === "checking"} onClick={() => void check()}>
        {status === "checking" ? "Checking…" : status === "idle" ? "Check availability" : "Check again"}
      </button>)}
    {status === "unavailable" && <span className="field-hint" role="status">This attachment is unavailable.</span>}
    {status === "failed" && <span className="field-hint" role="status">Couldn’t check this attachment. Try again.</span>}
  </li>;
}

export function ConversationMedia({ messages, loading, hasOlder, olderLoading, onLoadOlder, onOpen }: {
  messages: PublicMessage[];
  loading: boolean;
  hasOlder: boolean;
  olderLoading: boolean;
  onLoadOlder: () => Promise<void>;
  onOpen: (id: string) => void;
}) {
  const [kind, setKind] = useState<"images" | "videos" | "files">("images");
  const attachments = useMemo(() => {
    const groups: Record<typeof kind, PublicAttachment[]> = { images: [], videos: [], files: [] };
    for (let index = messages.length - 1; index >= 0; index--) {
      const { attachment, deletedAt } = messages[index];
      if (attachment && !deletedAt) {
        const group = attachment.category === "image" ? "images" : attachment.category === "video" ? "videos" : "files";
        groups[group].push(attachment);
      }
    }
    return groups;
  }, [messages]);
  const matches = attachments[kind];
  return <div className="dialog-content-stack">
    <div className="account-tabs" aria-label="Attachment type">
      <button type="button" aria-pressed={kind === "images"} onClick={() => setKind("images")}>Images</button>
      <button type="button" aria-pressed={kind === "videos"} onClick={() => setKind("videos")}>Videos</button>
      <button type="button" aria-pressed={kind === "files"} onClick={() => setKind("files")}>Files</button>
    </div>
    {loading && !matches.length ? <SkeletonList label="Loading message attachments…" /> :
      !matches.length && <p className="field-hint">No {kind} in loaded messages.</p>}
    {!!matches.length && <ul className={`shared-attachments${kind !== "files" ? " shared-gallery" : ""}`} aria-label={`Shared ${kind}`}>
      {matches.map(attachment => <SharedAttachment key={attachment.id} attachment={attachment} onOpen={onOpen} />)}
    </ul>}
    {hasOlder && <button type="button" className="quiet-button" disabled={olderLoading}
      onClick={() => void onLoadOlder()}>{olderLoading ? "Loading…" : "Load earlier messages"}</button>}
  </div>;
}
