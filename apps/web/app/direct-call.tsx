"use client";

import { useEffect, useRef, useState } from "react";
import type { CallView } from "../lib/calls/use-direct-call";
import { Avatar, Icon } from "./ui";

const statuses: Record<CallView["phase"], string> = {
  incoming: "Incoming",
  initiating: "Waiting for device access",
  ringing: "Ringing",
  connecting: "Connecting",
  active: "Connected",
  reconnecting: "Reconnecting",
};

type OutputElement = HTMLMediaElement & { setSinkId?: (id: string) => Promise<void> };
type DevicePicker = MediaDevices & { selectAudioOutput?: () => Promise<MediaDeviceInfo> };
type VideoFullscreen = HTMLVideoElement & { webkitEnterFullscreen?: () => void };

function elapsedLabel(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  return Math.floor(minutes / 60) ? [Math.floor(minutes / 60), minutes % 60, seconds % 60].map(value => String(value).padStart(2, "0")).join(":")
    : String(minutes).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0");
}

function Duration({ from }: { from: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <time aria-label="Call duration">{elapsedLabel(now - from)}</time>;
}

export function CallPanel({ call, name, onAccept, onEnd, onResume, onCamera }: {
  call: CallView;
  name: string;
  onAccept: () => void;
  onEnd: () => void;
  onResume: () => void;
  onCamera: () => void;
}) {
  const player = useRef<OutputElement | null>(null);
  const local = useRef<HTMLVideoElement | null>(null);
  const stage = useRef<HTMLDivElement | null>(null);
  const [muted, setMuted] = useState(false);
  const [cameraOff, setCameraOff] = useState(false);
  const [playbackBlocked, setPlaybackBlocked] = useState(false);
  const [switchable, setSwitchable] = useState(false);
  const [canSelectOutput, setCanSelectOutput] = useState(false);
  const [canFullscreen, setCanFullscreen] = useState(false);
  const [controlError, setControlError] = useState("");
  const isVideo = call.kind === "video";
  const hasCamera = call.local?.getVideoTracks().some(track => track.readyState === "live");
  const incoming = call.phase === "incoming";
  const kind = isVideo ? "Video call" : "Voice call";

  useEffect(() => {
    const remote = player.current;
    if (!remote) return;
    remote.srcObject = call.remote ?? null;
    if (call.remote) void remote.play().then(() => setPlaybackBlocked(false), () => setPlaybackBlocked(true));
    return () => { remote.srcObject = null; };
  }, [call.remote]);

  useEffect(() => {
    const preview = local.current;
    if (!preview) return;
    preview.srcObject = call.local ?? null;
    return () => { preview.srcObject = null; };
  }, [call.local, hasCamera]);

  useEffect(() => {
    if (!call.local) return;
    let active = true;
    const devices = navigator.mediaDevices as DevicePicker | undefined;
    const update = () => {
      if (hasCamera) void devices?.enumerateDevices().then(list => {
        if (active) setSwitchable(list.filter(device => device.kind === "videoinput" && device.deviceId).length > 1);
      }).catch(() => undefined);
    };
    update();
    devices?.addEventListener("devicechange", update);
    setCanSelectOutput(typeof devices?.selectAudioOutput === "function" && typeof player.current?.setSinkId === "function");
    setCanFullscreen(Boolean(document.fullscreenEnabled && stage.current?.requestFullscreen ||
      (player.current as VideoFullscreen | null)?.webkitEnterFullscreen));
    return () => { active = false; devices?.removeEventListener("devicechange", update); };
  }, [call.local, hasCamera]);

  async function selectOutput() {
    try {
      const devices = navigator.mediaDevices as DevicePicker;
      const output = await devices.selectAudioOutput?.();
      if (output && player.current?.setSinkId) await player.current.setSinkId(output.deviceId);
      setControlError("");
    } catch (error) {
      if (!(error instanceof Error && error.name === "NotAllowedError")) setControlError("Couldn't change the audio output.");
    }
  }

  async function fullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (document.fullscreenEnabled && stage.current?.requestFullscreen) await stage.current.requestFullscreen();
      else (player.current as VideoFullscreen | null)?.webkitEnterFullscreen?.();
    } catch { setControlError("Full screen couldn't start."); }
  }

  function playAudio() {
    void player.current?.play().then(() => setPlaybackBlocked(false), () => setControlError("Audio playback is blocked by this browser."));
  }

  return <section className="call-panel" data-call-phase={call.phase} aria-label={kind}>
    <div className="call-identity">
      <Avatar name={name} size="lg" />
      <div className="call-heading"><strong>{name}</strong>
        <span>{kind}</span><span role="status" aria-live="polite">{statuses[call.phase]}</span>
      </div>
      {call.phase === "active" && call.activeAt && <Duration from={call.activeAt} />}
    </div>
    {isVideo ? <div className="call-video call-stage" hidden={!call.local && !call.remote} ref={stage}>
      <video ref={element => { player.current = element; }} autoPlay playsInline aria-label="Remote video" />
      {!call.remote && <div className="call-stage-wait">Waiting for remote video</div>}
      {hasCamera && <video ref={local} className="call-self" autoPlay playsInline muted aria-label="Your camera preview" />}
    </div> : <audio ref={element => { player.current = element; }} autoPlay aria-label="Call audio" />}
    {(call.issue || controlError) && <p className="call-warning" role="alert">{controlError || call.issue}</p>}
    <div className="call-controls" aria-label="Call controls">
      {incoming && <button className="primary-button" type="button" onClick={onAccept}><Icon name={isVideo ? "video" : "phone"} />Accept</button>}
      {call.resumeRequired && call.phase === "reconnecting" && <button className="primary-button" type="button" onClick={onResume}>Resume call</button>}
      {playbackBlocked && call.remote && <button className="quiet-button" type="button" onClick={playAudio}>Play call audio</button>}
      {call.local && <button className="quiet-button" type="button" aria-label="Mute microphone" aria-pressed={muted} onClick={() => {
        call.local?.getAudioTracks().forEach(track => { track.enabled = muted; });
        setMuted(!muted);
      }}>{muted ? "Unmute" : "Mute"}</button>}
      {isVideo && hasCamera && <button className="quiet-button" type="button" aria-label="Turn off camera" aria-pressed={cameraOff} onClick={() => {
        call.local?.getVideoTracks().forEach(track => { track.enabled = cameraOff; });
        setCameraOff(!cameraOff);
      }}>{cameraOff ? "Camera on" : "Camera off"}</button>}
      {isVideo && hasCamera && switchable && <button className="quiet-button" type="button" onClick={onCamera}>Switch camera</button>}
      {isVideo && call.local && canFullscreen && <button className="quiet-button" type="button" onClick={() => void fullscreen()}>Full screen</button>}
      {call.local && canSelectOutput && <button className="quiet-button" type="button" onClick={() => void selectOutput()}>Audio output</button>}
      <button className="danger-button" type="button" onClick={onEnd}>
        {incoming || !call.outgoing && call.phase === "initiating" ? "Decline" :
          call.phase === "ringing" || call.outgoing && call.phase === "initiating" && !call.resumeRequired ? "Cancel call" : "End call"}
      </button>
    </div>
  </section>;
}
