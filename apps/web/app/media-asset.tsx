"use client";

import { useEffect, useState } from "react";
import { Icon } from "./ui";

export function useFilePreview(file?: File | null) {
  const [preview, setPreview] = useState<{ file: File; url: string } | null>(null);
  useEffect(() => {
    if (!file || !/^(image|video)\//.test(file.type)) { setPreview(null); return; }
    const url = URL.createObjectURL(file);
    setPreview({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return preview?.file === file ? preview?.url : undefined;
}

export function MediaAsset({ src, kind, label, controls = false, onReady }: {
  src: string | null;
  kind: "image" | "video";
  label: string;
  controls?: boolean;
  onReady?: () => void;
}) {
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  function loaded() { setStatus("ready"); onReady?.(); }
  return <div className="media-asset" data-status={status}>
    {src && status !== "failed" && (kind === "image"
      ? <img key={attempt} src={src} alt={label} decoding="async" onLoad={loaded} onError={() => setStatus("failed")} />
      : <video key={attempt} src={src} aria-label={label} controls={controls} preload="metadata" playsInline
        onLoadedMetadata={loaded} onError={() => setStatus("failed")} />)}
    {src && status === "loading" && <div className="media-placeholder" role="status">Loading media…</div>}
    {(!src || status === "failed") && <div className="media-placeholder media-failure">
      <Icon name={kind === "image" ? "image" : "video"} size={30} />
      <p role="status">This media is unavailable.</p>
      {src && <button className="quiet-button" type="button" onClick={() => {
        setStatus("loading"); setAttempt(value => value + 1);
      }}>Retry media</button>}
    </div>}
  </div>;
}

export function UploadProgress({ value }: { value: number | null }) {
  return <div className="upload-progress">
    <progress aria-label="Upload progress" max={100} value={value ?? undefined} />
    <span>{value === 100 ? "Processing…" : value === null ? "Uploading…" : `${value}% uploaded`}</span>
  </div>;
}
