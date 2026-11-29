"use client";

import { useEffect, useRef, useState } from "react";
import type { PublicAttachment } from "@messaging/contracts";
import { formatMediaSize, privateMediaUrl } from "../lib/media";
import { ChatDialog } from "./chat-dialog";
import { MediaAsset } from "./media-asset";
import { Icon } from "./ui";

export function MediaViewer({ attachments, selectedId, onSelect, onClose }: {
  attachments: PublicAttachment[];
  selectedId: string;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const index = attachments.findIndex(item => item.id === selectedId);
  const item = attachments[index];
  const [zoom, setZoom] = useState({ id: selectedId, value: 1 });
  const stage = useRef<HTMLDivElement>(null);
  useEffect(() => { stage.current?.scrollTo(0, 0); }, [selectedId]);
  const level = zoom.id === selectedId ? zoom.value : 1;
  const url = item ? privateMediaUrl(item.downloadPath) : null;
  const previous = attachments[index - 1];
  const next = index >= 0 ? attachments[index + 1] : undefined;
  function adjust(amount: number) {
    setZoom({ id: selectedId, value: Math.max(1, Math.min(3, level + amount)) });
  }
  return <ChatDialog title="Media viewer" presentation="viewer" onClose={onClose}>
    <div className="viewer-content" onKeyDown={event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.target instanceof HTMLVideoElement) return;
      if (event.key === "ArrowLeft" && previous) { event.preventDefault(); onSelect(previous.id); }
      if (event.key === "ArrowRight" && next) { event.preventDefault(); onSelect(next.id); }
      if (item?.category === "image" && (event.key === "+" || event.key === "=")) { event.preventDefault(); adjust(.25); }
      if (item?.category === "image" && event.key === "-") { event.preventDefault(); adjust(-.25); }
    }}>
      <div className="viewer-stage" ref={stage} tabIndex={0} aria-label="Media canvas">
        {item ? <div className="viewer-fit" style={{ width: `${100 * level}%`, height: `${100 * level}%` }}>
          <MediaAsset key={item.id} src={url} kind={item.category === "video" ? "video" : "image"} label={item.fileName} controls />
        </div> : <div className="media-placeholder"><p role="status">This attachment is no longer available.</p></div>}
      </div>
      <div className="viewer-controls">
        <button type="button" className="icon-button" aria-label="Previous media" disabled={!previous} onClick={() => onSelect(previous!.id)}><Icon name="back" /></button>
        <div className="viewer-filename" aria-live="polite">{item && <><strong>{item.fileName}</strong><span>{index + 1} of {attachments.length} · {formatMediaSize(item.sizeBytes)}</span></>}</div>
        <button type="button" className="icon-button" aria-label="Next media" disabled={!next} onClick={() => onSelect(next!.id)}><Icon name="chevron" /></button>
        {item?.category === "image" && <div className="viewer-zoom" role="group" aria-label="Zoom">
          <button className="icon-button" type="button" aria-label="Zoom out" disabled={level === 1} onClick={() => adjust(-.25)}>−</button>
          <output aria-label="Zoom level">{Math.round(level * 100)}%</output>
          <button className="icon-button" type="button" aria-label="Zoom in" disabled={level === 3} onClick={() => adjust(.25)}>+</button>
        </div>}
        {url && <a className="icon-button" download aria-label="Download media" title="Download" href={url}><Icon name="download" /></a>}
      </div>
    </div>
  </ChatDialog>;
}
