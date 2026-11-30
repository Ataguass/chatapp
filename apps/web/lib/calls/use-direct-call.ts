"use client";

import { useEffect, useRef, useState } from "react";
import type { CallInvitation, CallKind, CallSignal, DirectCallInvitationView } from "@messaging/contracts";
import type { Socket } from "socket.io-client";
import { ApiError } from "../http-error";
import { CallDeviceError, captureMedia, stopMedia, switchCamera } from "./media";
import { createPeer } from "./peer";
import { accepted, callAction, callFeedback, iceConfiguration, invitation, invitations, reconnectWindow, ringing, signalAction, type CallPhase } from "./protocol";

import { createCallViewStore, type CallView } from "./view-store";

type Running = CallView & {
  lifetime: AbortController;
  peer?: ReturnType<typeof createPeer>;
  release?: () => void;
  deadline?: number;
  created?: boolean;
  accepted?: boolean;
  reporting?: boolean;
  negotiating?: boolean;
  switching?: boolean;
};

type Controls = {
  start: (id: string, kind: CallKind) => void;
  accept: () => void;
  end: () => void;
  resume: () => void;
  camera: () => void;
};

const unavailable = (error: unknown) => error instanceof ApiError && [401, 403, 404, 409].includes(error.status);
const retryIn = (error: unknown, fallback: number) => Math.max(fallback, error instanceof ApiError ? error.retryAfterMs ?? 0 : 0);
const quiet = () => undefined;

export function useDirectCall(socket: Socket | null, userId: string, notify: (message: string) => void) {
  const latestNotice = useRef(notify);
  latestNotice.current = notify;
  const controls = useRef<Controls>({ start: quiet, accept: quiet, end: quiet, resume: quiet, camera: quiet });
  const [controller] = useState(() => ({
    ...createCallViewStore(),
    start: (id: string, kind: CallKind) => controls.current.start(id, kind),
    accept: () => controls.current.accept(),
    end: () => controls.current.end(),
    resume: () => controls.current.resume(),
    camera: () => controls.current.camera(),
  }));

  useEffect(() => {
    if (!socket) return;
    const transport = socket;
    const lifetime = new AbortController();
    const key = "chatapp.call." + userId;
    let active: Running | undefined;
    let discovery: AbortController | undefined;
    let retryDiscovery: ReturnType<typeof setTimeout> | undefined;
    let check: ReturnType<typeof setTimeout> | undefined;
    let reconnectDeadline: ReturnType<typeof setTimeout> | undefined;
    let reportRetry: ReturnType<typeof setTimeout> | undefined;
    const terminalRetries = new Set<ReturnType<typeof setTimeout>>();
    const closedInvitations = new Map<string, number>();
    let verifying = false;
    let firstDiscovery = true;
    let discoverAgain = false;
    const history = controller.refreshHistory;
    const live = (call: Running) => active === call && !lifetime.signal.aborted && !call.lifetime.signal.aborted;

    function saved() {
      try { return sessionStorage.getItem(key); } catch { return null; }
    }
    function remember(id: string | null) {
      try { if (id) sessionStorage.setItem(key, id); else sessionStorage.removeItem(key); } catch { /* Optional reload recovery. */ }
    }
    function publish(call: Running) {
      if (!live(call)) return;
      const { callId, conversationId, callerId, kind, phase, local, remote, activeAt, issue, resumeRequired, outgoing } = call;
      const hasCamera = local?.getVideoTracks().some(track => track.readyState === "live") ?? false;
      controller.setView({ callId, conversationId, callerId, kind, phase, local, remote, activeAt, issue, resumeRequired, outgoing, hasCamera });
    }
    function dispose(call: Running) {
      call.lifetime.abort();
      call.release?.();
      call.peer?.close();
      stopMedia(call.local);
      clearTimeout(check);
      clearTimeout(reconnectDeadline);
      clearTimeout(reportRetry);
    }
    function finish(call: Running, message?: string, closeInvitation = true) {
      if (!live(call)) return;
      active = undefined;
      if (!call.outgoing && closeInvitation) closedInvitations.set(call.callId, Date.now() + 60_000);
      if (saved() === call.callId) remember(null);
      dispose(call);
      controller.setView(null);
      history();
      if (message) latestNotice.current(message);
    }
    function fresh(details: CallInvitation, phase: CallPhase) {
      const call: Running = { ...details, phase, outgoing: details.callerId === userId, hasCamera: false, lifetime: new AbortController() };
      active = call;
      publish(call);
      return call;
    }
    async function claim(call: Running) {
      if (call.release || !navigator.locks) return true;
      return new Promise<boolean>(resolve => {
        void navigator.locks.request(key, { ifAvailable: true }, lock => {
          if (!lock || !live(call)) { resolve(false); return; }
          return new Promise<void>(release => { call.release = release; resolve(true); });
        }).catch(() => resolve(false));
      });
    }
    function waitForRecovery(call: Running, deadline = Date.now() + reconnectWindow) {
      clearTimeout(reconnectDeadline);
      call.deadline = deadline;
      reconnectDeadline = setTimeout(() => finish(call, callFeedback("disconnected")), Math.max(0, deadline - Date.now()));
    }
    function connecting(call: Running, restart: boolean) {
      if (!live(call)) return;
      call.phase = "connecting";
      if (!call.deadline) waitForRecovery(call);
      publish(call);
      if (call.outgoing) call.peer?.offer(restart);
    }
    function reportConnected(call: Running, retry = true) {
      if (call.reporting) return;
      call.reporting = true;
      void callAction(call.callId, "connected", call.lifetime.signal).catch(error => {
        if (unavailable(error)) finish(call, callFeedback("call_unavailable"));
        else if (retry && live(call) && error instanceof ApiError && error.retryable) {
          clearTimeout(reportRetry);
          reportRetry = setTimeout(() => { if (live(call) && call.phase === "active") reportConnected(call, false); }, retryIn(error, 2000));
        }
      }).finally(() => { call.reporting = false; });
    }
    function mediaChanged(call: Running) {
      if (!live(call) || !call.peer) return;
      const { connection, remote } = call.peer;
      if (transport.connected && connection.connectionState === "connected" && remote.getAudioTracks().length && call.accepted) {
        const first = call.phase !== "active";
        call.phase = "active";
        call.activeAt ??= Date.now();
        call.remote = remote;
        clearTimeout(reconnectDeadline);
        call.deadline = undefined;
        if (first) reportConnected(call);
      } else if (call.phase === "active" && ["disconnected", "failed"].includes(connection.connectionState)) {
        call.phase = "reconnecting";
        waitForRecovery(call);
        void callAction(call.callId, "connecting").catch(quiet);
        void resumeBound(call);
      }
      publish(call);
    }
    async function prepare(call: Running) {
      const [config, { stream, cameraNotice }] = await Promise.all([
        iceConfiguration(),
        captureMedia(call.kind, call.lifetime.signal).then(result => {
          if (live(call)) call.local = result.stream;
          else stopMedia(result.stream);
          return result;
        }),
      ]);
      if (!live(call)) return false;
      call.issue = cameraNotice;
      const changed = () => mediaChanged(call);
      const attempt = createPeer({
        config, stream, kind: call.kind, changed,
        send: signal => {
          if (live(call) && transport.connected) transport.emit("call:signal", { callId: call.callId, signal });
        },
        failed: () => {
          if (!live(call) || !transport.connected || call.phase === "reconnecting") return;
          void terminate(call, callFeedback("connection_failed"));
        },
      });
      call.peer = attempt;
      for (const track of stream.getTracks()) track.onended = () => {
        if (!live(call)) return;
        if (track.kind === "audio") void terminate(call, "The microphone disconnected.");
        else { call.issue = "Camera disconnected. Audio is still available."; publish(call); }
      };
      publish(call);
      return true;
    }
    function armCheck(call: Running, delay = 3500) {
      clearTimeout(check);
      check = setTimeout(() => void verify(call), delay);
    }
    async function verify(call: Running) {
      if (!live(call)) return;
      if (verifying) { armCheck(call); return; }
      verifying = true;
      try {
        const current = await invitation(call.callId, AbortSignal.any([call.lifetime.signal, AbortSignal.timeout(4000)]));
        if (!live(call)) return;
        if (ringing(current.state)) {
          const expires = Date.parse(current.expiresAt ?? "");
          armCheck(call, Number.isFinite(expires) && expires > Date.now() ? Math.min(3500, expires - Date.now() + 80) : 600);
        } else if (accepted(current.state) && current.selectedDevice && (call.outgoing || call.accepted)) {
          if (call.phase === "ringing" && transport.connected) {
            call.accepted = true;
            await resumeBound(call);
          }
          if (call.phase === "reconnecting" && call.peer && !call.negotiating && transport.connected) await resumeBound(call);
          if (call.phase !== "active") armCheck(call);
        } else {
          const reason = current.state === "expired" || current.state === "missed" ? (call.outgoing ? "no_answer" : "missed") :
            accepted(current.state) ? "answered_elsewhere" : current.state;
          finish(call, callFeedback(reason, "This call is no longer available."));
        }
      } catch (error) {
        if (unavailable(error)) finish(call, callFeedback("call_unavailable"));
        else if (live(call)) armCheck(call, retryIn(error, 3500));
      } finally { verifying = false; }
    }
    async function discover() {
      if (lifetime.signal.aborted || !transport.connected || active) return;
      if (discovery) { discoverAgain = true; return; }
      const pending = new AbortController();
      discovery = pending;
      const signal = AbortSignal.any([lifetime.signal, pending.signal, AbortSignal.timeout(4500)]);
      try {
        const known = firstDiscovery ? saved() : null;
        if (known) {
          const current = await invitation(known, signal).catch(error => {
            if (unavailable(error)) return null;
            throw error;
          });
          if (signal.aborted || active) return;
          if (current?.selectedDevice && (accepted(current.state) || ringing(current.state) && current.callerId === userId)) {
            const call = fresh(current, "reconnecting");
            call.created = true;
            call.accepted = accepted(current.state);
            call.resumeRequired = true;
            const deadline = Date.parse((call.accepted ? current.reconnectUntil : current.expiresAt) ?? "");
            waitForRecovery(call, Number.isFinite(deadline) ? deadline : undefined);
            publish(call);
            armCheck(call);
            firstDiscovery = false;
            return;
          }
          remember(null);
        }
        firstDiscovery = false;
        const rows = await invitations(signal);
        if (signal.aborted || active || !transport.connected) return;
        const now = Date.now();
        for (const [id, deadline] of closedInvitations) if (deadline <= now) closedInvitations.delete(id);
        const row = rows.find(item => item.recipientId === userId && !closedInvitations.has(item.callId) &&
          ringing(item.state) && Date.parse(item.expiresAt ?? "") > now);
        if (row) armCheck(fresh(row, "incoming"));
      } catch (error) {
        if (!unavailable(error) && !lifetime.signal.aborted && !pending.signal.aborted) {
          clearTimeout(retryDiscovery);
          retryDiscovery = setTimeout(() => void discover(), retryIn(error, 2500));
        }
      } finally {
        if (discovery === pending) {
          discovery = undefined;
          if (discoverAgain) { discoverAgain = false; void discover(); }
        }
      }
    }
    async function resumeBound(call: Running) {
      if (!live(call) || !transport.connected || !call.peer || call.negotiating) return;
      call.negotiating = true;
      try {
        const current = await invitation(call.callId, AbortSignal.any([call.lifetime.signal, AbortSignal.timeout(4000)]));
        if (!live(call)) return;
        if (!current.selectedDevice || !accepted(current.state) && !ringing(current.state)) {
          finish(call, callFeedback("call_unavailable"));
          return;
        }
        await signalAction(transport, "resume", { callId: call.callId });
        if (!live(call)) return;
        call.resumeRequired = false;
        if (ringing(current.state)) {
          clearTimeout(reconnectDeadline);
          call.deadline = undefined;
          call.phase = "ringing";
          publish(call);
        } else {
          call.accepted = true;
          connecting(call, true);
          mediaChanged(call);
        }
        armCheck(call);
      } catch (error) {
        if (unavailable(error) || error instanceof Error && error.message === "call_unavailable") finish(call, callFeedback("call_unavailable"));
        else if (live(call)) { call.phase = "reconnecting"; publish(call); armCheck(call); }
      } finally { call.negotiating = false; }
    }
    async function settle(callId: string, action: "end" | "cancel" | "decline", retry = true) {
      if (lifetime.signal.aborted) return;
      try {
        await callAction(callId, action, lifetime.signal);
        if (!lifetime.signal.aborted) history();
      } catch (error) {
        if (lifetime.signal.aborted) return;
        if (action === "cancel" && error instanceof ApiError && error.status === 409) {
          await settle(callId, "end", retry);
        } else if (retry && error instanceof ApiError && error.retryable) {
          latestNotice.current("Confirming the call ended…");
          const timer = setTimeout(() => {
            terminalRetries.delete(timer);
            void settle(callId, action, false);
          }, retryIn(error, 2000));
          terminalRetries.add(timer);
        } else if (!unavailable(error)) latestNotice.current("Couldn't confirm that the call ended.");
        else history();
      }
    }
    async function terminate(call: Running, message?: string) {
      if (!live(call)) return;
      const action = call.accepted ? "end" : call.outgoing ? "cancel" : "decline";
      const needsRequest = call.created || !call.outgoing;
      finish(call, message);
      if (needsRequest) await settle(call.callId, action);
    }
    async function start(conversationId: string, kind: CallKind) {
      if (active || !transport.connected || lifetime.signal.aborted) return;
      const call = fresh({ callId: crypto.randomUUID(), conversationId, callerId: userId, kind }, "initiating");
      try {
        if (!await claim(call)) { finish(call, "A call is already open in another tab."); return; }
        if (!await prepare(call)) return;
        call.created = true;
        remember(call.callId);
        call.phase = "ringing";
        publish(call);
        await signalAction(transport, "start", { callId: call.callId, conversationId, kind });
        if (live(call)) armCheck(call);
      } catch (error) {
        if (!live(call)) return;
        if (call.created && error instanceof Error && error.message.includes("timed out")) armCheck(call, 0);
        else finish(call, error instanceof CallDeviceError ? error.message : callFeedback(error instanceof Error ? error.message : ""));
      }
    }
    async function accept() {
      const call = active;
      if (!call || call.phase !== "incoming" || !transport.connected) return;
      call.phase = "initiating";
      publish(call);
      try {
        if (!await claim(call)) { finish(call, "A call is already open in another tab."); return; }
        if (!await prepare(call)) return;
        call.accepted = true;
        remember(call.callId);
        connecting(call, false);
        await signalAction(transport, "accept", { callId: call.callId });
        if (live(call)) armCheck(call);
      } catch (error) {
        if (!live(call)) return;
        if (call.accepted && error instanceof Error && error.message.includes("timed out")) await resumeBound(call);
        else if (error instanceof CallDeviceError) {
          call.release?.(); call.release = undefined;
          call.phase = "incoming";
          call.issue = error.message;
          publish(call);
        } else finish(call, callFeedback(error instanceof Error ? error.message : ""));
      }
    }
    async function restore() {
      const call = active;
      if (!call?.resumeRequired || !transport.connected || call.peer || call.phase !== "reconnecting") return;
      call.phase = "initiating";
      publish(call);
      try {
        if (!await claim(call)) { finish(call, "The call is open in another tab."); return; }
        if (await prepare(call)) await resumeBound(call);
      } catch (error) { finish(call, error instanceof CallDeviceError ? error.message : callFeedback("disconnected")); }
    }
    async function changeCamera() {
      const call = active;
      if (!call?.peer || !call.local || call.switching) return;
      call.switching = true;
      try {
        const track = await switchCamera(call.peer.connection, call.local, call.lifetime.signal);
        if (track && live(call)) {
          call.issue = undefined;
          track.onended = () => { call.issue = "Camera disconnected. Audio is still available."; publish(call); };
          publish(call);
        }
      } catch (error) {
        if (live(call)) { call.issue = error instanceof CallDeviceError ? error.message : "Couldn't switch cameras."; publish(call); }
      } finally { call.switching = false; }
    }
    function onConnect() {
      history();
      if (!active) void discover();
      else if (active.phase === "reconnecting" && !active.resumeRequired) {
        if (active.peer) void resumeBound(active);
        else void verify(active);
      } else void verify(active);
    }
    function onDisconnect() {
      discovery?.abort();
      discovery = undefined;
      discoverAgain = false;
      const call = active;
      if (!call) return;
      if (!call.outgoing && call.phase === "incoming") { finish(call, undefined, false); return; }
      if (!(call.created || call.accepted)) return;
      call.phase = "reconnecting";
      if (call.accepted && !call.deadline) waitForRecovery(call);
      publish(call);
    }
    function onAccepted({ callId }: { callId: string }) {
      const call = active;
      if (!call?.outgoing || call.callId !== callId || call.phase !== "ringing") return;
      call.accepted = true;
      connecting(call, false);
    }
    function onResumed({ callId }: { callId: string }) {
      const call = active;
      if (!call?.peer || !call.accepted || call.callId !== callId) return;
      if (call.outgoing) connecting(call, true);
      else if (call.phase !== "active") connecting(call, false);
    }
    function onSignal({ callId, signal }: { callId: string; signal: CallSignal }) {
      if (active?.peer && active.callId === callId) active.peer.receive(signal);
    }
    function onEnded({ callId, reason }: { callId: string; reason: string }) {
      closedInvitations.set(callId, Date.now() + 60_000);
      const call = active;
      if (call?.callId === callId) finish(call, callFeedback(reason === "no_answer" && !call.outgoing ? "missed" : reason));
      else { history(); if (!active) void discover(); }
    }
    function onIncoming() { if (!active) void discover(); }
    function onVisible() {
      if (document.visibilityState !== "visible") return;
      if (active) void verify(active);
      else void discover();
    }
    controls.current = { start, accept, end: () => { if (active) void terminate(active); }, resume: restore, camera: changeCamera };
    transport.on("connect", onConnect).on("disconnect", onDisconnect)
      .on("call:incoming", onIncoming).on("call:accepted", onAccepted).on("call:resumed", onResumed)
      .on("call:signal", onSignal).on("call:ended", onEnded);
    document.addEventListener("visibilitychange", onVisible);
    if (transport.connected) onConnect();
    return () => {
      lifetime.abort();
      if (active) dispose(active);
      controller.setView(null);
      clearTimeout(retryDiscovery);
      terminalRetries.forEach(timer => clearTimeout(timer));
      document.removeEventListener("visibilitychange", onVisible);
      transport.off("connect", onConnect).off("disconnect", onDisconnect)
        .off("call:incoming", onIncoming).off("call:accepted", onAccepted).off("call:resumed", onResumed)
        .off("call:signal", onSignal).off("call:ended", onEnded);
      controls.current = { start: quiet, accept: quiet, end: quiet, resume: quiet, camera: quiet };
    };
  }, [controller, socket, userId]);

  return controller;
}

export type CallController = ReturnType<typeof useDirectCall>;
