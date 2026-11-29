import type { CallKind, CallSignal } from "@messaging/contracts";

export function createPeer({ config, stream, kind, send, changed, failed }: {
  config: RTCConfiguration;
  stream: MediaStream;
  kind: CallKind;
  send: (signal: CallSignal) => void;
  changed: () => void;
  failed: () => void;
}) {
  const connection = new RTCPeerConnection(config);
  const remote = new MediaStream();
  const candidates: RTCIceCandidateInit[] = [];
  let processing = Promise.resolve();
  let closed = false;

  for (const track of stream.getTracks()) connection.addTrack(track, stream);
  if (kind === "video" && !stream.getVideoTracks().length) connection.addTransceiver("video", { direction: "recvonly" });
  connection.onconnectionstatechange = changed;
  connection.ontrack = ({ track }) => { remote.addTrack(track); changed(); };
  connection.onicecandidate = ({ candidate }) => {
    if (candidate?.candidate && !closed) send({ candidate: { ...candidate.toJSON(), candidate: candidate.candidate } });
  };

  function serial(operation: () => Promise<void>) {
    processing = processing.then(async () => { if (!closed) await operation(); }).catch(() => { if (!closed) failed(); });
  }
  async function add(candidate: RTCIceCandidateInit) {
    const fragment = candidate.usernameFragment;
    if (fragment && !connection.remoteDescription?.sdp.includes("a=ice-ufrag:" + fragment)) return;
    await connection.addIceCandidate(candidate);
  }
  async function description(value: RTCSessionDescriptionInit) {
    await connection.setLocalDescription(value);
    if (!closed && (value.type === "offer" || value.type === "answer") && value.sdp) send({ description: { type: value.type, sdp: value.sdp } });
  }

  return { connection, remote,
    offer(iceRestart = false) {
      serial(async () => {
        if (connection.signalingState === "have-local-offer") {
          if (!iceRestart) return;
          await connection.setLocalDescription({ type: "rollback" });
        }
        if (connection.signalingState === "stable") await description(await connection.createOffer({ iceRestart }));
      });
    },
    receive(value: CallSignal) {
      serial(async () => {
        if ("candidate" in value) {
          if (connection.remoteDescription) {
            const fragment = value.candidate.usernameFragment;
            if (!fragment || connection.remoteDescription.sdp.includes("a=ice-ufrag:" + fragment)) await add(value.candidate);
            else if (candidates.length < 128) candidates.push(value.candidate);
          } else if (candidates.length < 128) candidates.push(value.candidate);
          return;
        }
        if (value.description.type === "answer" && connection.signalingState !== "have-local-offer") return;
        if (connection.remoteDescription?.sdp === value.description.sdp) return;
        await connection.setRemoteDescription(value.description);
        for (const candidate of candidates.splice(0)) await add(candidate);
        if (value.description.type === "offer") await description(await connection.createAnswer());
      });
    },
    close() {
      closed = true;
      candidates.length = 0;
      connection.ontrack = connection.onicecandidate = connection.onconnectionstatechange = null;
      connection.close();
    },
  };
}
