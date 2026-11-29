import type { CallIceConfiguration, CallKind, DirectCallInvitationView } from "@messaging/contracts";
import type { Socket } from "socket.io-client";
import { api } from "../client-api";

export const reconnectWindow = 20_000;
export type CallPhase = "initiating" | "incoming" | "ringing" | "connecting" | "active" | "reconnecting";
export type CallAction = "cancel" | "decline" | "end" | "connecting" | "connected";

export const ringing = (state: DirectCallInvitationView["state"]) => state === "initiated" || state === "ringing";
export const accepted = (state: DirectCallInvitationView["state"]) => state === "accepted" || state === "connecting" || state === "connected";

export function invitation(id: string, signal?: AbortSignal) {
  return api<DirectCallInvitationView>(`calls/${id}/invitation`, { signal });
}

export function invitations(signal: AbortSignal) {
  return api<DirectCallInvitationView[]>("calls/invitations", { signal });
}

export function callAction(id: string, action: CallAction, lifetime?: AbortSignal) {
  const timeout = AbortSignal.timeout(5000);
  const signal = lifetime ? AbortSignal.any([lifetime, timeout]) : timeout;
  return api<DirectCallInvitationView>(`calls/${id}/${action}`, { method: "POST", signal });
}

export async function signalAction(socket: Socket, action: "start" | "accept" | "resume", input: { callId: string; conversationId?: string; kind?: CallKind }) {
  const result = await socket.timeout(3500).emitWithAck(`call:${action}`, input);
  if (!result?.ok) throw new Error(result?.error ?? "call_unavailable");
}

export async function iceConfiguration(): Promise<RTCConfiguration> {
  const configured = await api<CallIceConfiguration>("calls/ice", { signal: AbortSignal.timeout(5000) });
  if (configured.iceServers.length) return { iceServers: configured.iceServers };
  const urls = process.env.NEXT_PUBLIC_STUN_URL;
  return { iceServers: urls?.startsWith("stun:") || urls?.startsWith("stuns:") ? [{ urls }] : [] };
}

const reasons: Record<string, string> = {
  call_busy: "Someone is already on a call.",
  call_rate_limited: "Wait a few seconds before calling again.",
  call_unavailable: "This call is no longer available.",
  conversation_closed: "Calls are unavailable in this chat.",
  messaging_blocked: "Calls are unavailable in this chat.",
  declined: "Call declined.",
  no_answer: "No answer.",
  disconnected: "The call ended because the connection was lost.",
  interrupted: "The call was interrupted by the service.",
  unavailable: "This call is no longer available.",
  answered_elsewhere: "This call was answered on another device.",
  ended: "Call ended.",
  missed: "Missed call.",
};

export const callFeedback = (reason: string, otherwise = "Couldn't connect the call. Try again.") => reasons[reason] ?? otherwise;
