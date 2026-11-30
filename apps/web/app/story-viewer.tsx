"use client";

import { useEffect, useRef, useState } from "react";
import type { PublicStory } from "@messaging/contracts";
import { privateMediaUrl } from "../lib/media";
import { MediaAsset } from "./media-asset";
import { Avatar, Icon } from "./ui";

const lifetime = 86_400_000;
const expiresFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function StoryViewer({ story, index, count, busy, interacting, entryFocus, onBack, onStep, onExpired }: {
  story: PublicStory;
  index: number;
  count: number;
  busy: boolean;
  interacting: boolean;
  entryFocus: number | null;
  onBack: () => void;
  onStep: (direction: number, manual: boolean) => void;
  onExpired: () => void;
}) {
  const [paused, setPaused] = useState(false);
  const [held, setHeld] = useState(false);
  const [reduce, setReduce] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const [hidden, setHidden] = useState(() => document.hidden);
  const [decoded, setDecoded] = useState(story.type === "text");
  const [elapsed, setElapsed] = useState(0);
  const backButton = useRef<HTMLButtonElement>(null);
  const previousButton = useRef<HTMLButtonElement>(null);
  const nextButton = useRef<HTMLButtonElement>(null);
  const focusedOnEntry = useRef(false);
  const advance = useRef(onStep);
  const expire = useRef(onExpired);
  advance.current = onStep;
  expire.current = onExpired;
  const duration = story.type === "text" ? 10_000 : 7000;
  const playing = !paused && !held && !reduce && !hidden && !busy && !interacting && decoded && story.type !== "video";
  const finished = elapsed >= duration;

  useEffect(() => {
    if (busy || focusedOnEntry.current || entryFocus === null) return;
    focusedOnEntry.current = true;
    const preferred = entryFocus > 0 ? [nextButton, previousButton, backButton]
      : entryFocus < 0 ? [previousButton, nextButton, backButton] : [backButton];
    preferred.find(button => button.current && !button.current.disabled)?.current?.focus({ preventScroll: true });
  }, [busy, entryFocus]);

  useEffect(() => {
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    const motion = () => setReduce(preference.matches);
    const visibility = () => setHidden(document.hidden);
    preference.addEventListener("change", motion);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      preference.removeEventListener("change", motion);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);

  useEffect(() => {
    const deadline = Date.parse(story.expiresAt);
    const check = () => { if (Date.now() >= deadline) expire.current(); };
    const timer = window.setTimeout(check, Math.max(0, deadline - Date.now()) + 50);
    document.addEventListener("visibilitychange", check);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", check); };
  }, [story.expiresAt]);

  useEffect(() => {
    if (!playing || finished) return;
    let previous = performance.now();
    const timer = window.setInterval(() => {
      const now = performance.now();
      const tick = now - previous;
      previous = now;
      setElapsed(value => Math.min(duration, value + tick));
    }, 160);
    return () => window.clearInterval(timer);
  }, [playing, duration, finished]);

  useEffect(() => {
    if (elapsed >= duration && index < count - 1) advance.current(1, false);
  }, [elapsed, duration, index, count]);

  function togglePlayback() {
    if (elapsed >= duration) { setElapsed(0); setPaused(false); }
    else setPaused(value => !value);
  }

  return <div className="story-viewer" onKeyDown={event => {
    if (event.target instanceof HTMLVideoElement || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "ArrowLeft" && index > 0) { event.preventDefault(); onStep(-1, true); }
    if (event.key === "ArrowRight" && index < count - 1) { event.preventDefault(); onStep(1, true); }
  }}>
    <div className="story-view-top">
      <button ref={backButton} type="button" className="quiet-button" disabled={busy} onClick={onBack}><Icon name="back" size={17} /> Back to stories</button>
      <span className="field-hint" aria-live="polite">{index + 1} of {count}</span>
    </div>
    <div className="story-viewer-card">
      <progress className="story-lifetime visually-hidden" aria-label="Time remaining when this story opened"
        max={lifetime} value={Math.max(0, Math.min(lifetime, Date.parse(story.expiresAt) - Date.now()))} />
      {story.type !== "video" && <progress className="story-playback" aria-hidden="true" max={duration} value={elapsed} />}
      <div className="profile-summary story-byline">
        <Avatar name={story.author.displayName} src={story.author.avatarUrl} />
        <div><h3>{story.author.displayName}</h3><p>Expires {expiresFormatter.format(new Date(story.expiresAt))}</p></div>
      </div>
      <div className={`story-stage story-stage-${story.type}`} onPointerDown={() => setHeld(true)} onPointerUp={() => setHeld(false)}
        onPointerCancel={() => setHeld(false)} onPointerLeave={() => setHeld(false)}>
        {story.media && <MediaAsset src={privateMediaUrl(story.media.downloadPath)} kind={story.type === "video" ? "video" : "image"}
          label={`${story.type === "video" ? "Video" : "Photo"} story from ${story.author.displayName}`} controls onReady={() => setDecoded(true)} />}
        {story.text && <p className="story-text">{story.text}</p>}
      </div>
    </div>
    <div className="story-view-controls">
      <button ref={previousButton} className="icon-button" type="button" aria-label="Previous story" disabled={busy || index <= 0} onClick={() => onStep(-1, true)}><Icon name="back" /></button>
      {!reduce && story.type !== "video" && <button className="icon-button" type="button" aria-label={paused || elapsed >= duration ? "Play story" : "Pause story"}
        onClick={togglePlayback}><Icon name={paused || elapsed >= duration ? "play" : "pause"} /></button>}
      <button ref={nextButton} className="icon-button" type="button" aria-label="Next story" disabled={busy || index >= count - 1} onClick={() => onStep(1, true)}><Icon name="chevron" /></button>
    </div>
  </div>;
}
