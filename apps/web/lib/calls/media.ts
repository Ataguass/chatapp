import type { CallKind } from "@messaging/contracts";

export class CallDeviceError extends Error {}

function deviceError(error: unknown, device: "Microphone" | "Camera") {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return new CallDeviceError(`${device} access was denied. Check this site's permissions and try again.`);
  if (name === "NotFoundError" || name === "OverconstrainedError") return new CallDeviceError(`No ${device.toLowerCase()} is available.`);
  return new CallDeviceError(`${device} couldn't start. Check your device and try again.`);
}

export function stopMedia(stream?: MediaStream) {
  for (const track of stream?.getTracks() ?? []) {
    track.onended = null;
    track.stop();
  }
}

export async function captureMedia(kind: CallKind, signal: AbortSignal) {
  if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === "undefined") {
    throw new CallDeviceError("Calls need a secure browser connection with access to media devices.");
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(error => { throw deviceError(error, "Microphone"); });
  let cameraNotice: string | undefined;
  try {
    signal.throwIfAborted();
    if (kind === "video") {
      const camera = await navigator.mediaDevices.getUserMedia({ video: true }).catch(error => {
        cameraNotice = deviceError(error, "Camera").message;
        return null;
      });
      for (const track of camera?.getVideoTracks() ?? []) stream.addTrack(track);
    }
    signal.throwIfAborted();
    return { stream, cameraNotice };
  } catch (error) { stopMedia(stream); throw error; }
}

export async function switchCamera(connection: RTCPeerConnection, stream: MediaStream, signal: AbortSignal) {
  const prior = stream.getVideoTracks()[0];
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === "videoinput" && device.deviceId);
  if (!prior || devices.length < 2) return;
  const sender = connection.getSenders().find(item => item.track === prior);
  if (!sender) return;
  const current = devices.findIndex(device => device.deviceId === prior.getSettings().deviceId);
  const next = devices[(current + 1) % devices.length];
  signal.throwIfAborted();
  const replacement = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: next.deviceId } } })
    .catch(error => { throw deviceError(error, "Camera"); });
  const track = replacement.getVideoTracks()[0];
  try {
    signal.throwIfAborted();
    track.enabled = prior.enabled;
    await sender.replaceTrack(track);
    signal.throwIfAborted();
    stream.removeTrack(prior);
    stream.addTrack(track);
    prior.onended = null;
    prior.stop();
    return track;
  } catch (error) { stopMedia(replacement); throw error; }
}
