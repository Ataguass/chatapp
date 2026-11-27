import type { Server, Socket } from "socket.io";
import type { CallInvitation, CallSignal } from "@messaging/contracts";
import { HttpError, type AuthContext } from "../modules/auth/service.ts";
import type { DirectCall } from "@prisma/client";
import type { CallAction, CallLifecycle } from "../modules/calls/lifecycle.ts";
import { isDependencyFailure } from "../infrastructure/dependency-failure.ts";
import type { Logger } from "../infrastructure/log.ts";

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function signalFrom(value: unknown): CallSignal | null {
  const signal = fields(value);
  if (Object.keys(signal).length !== 1) return null;
  if (signal.description) {
    const { type, sdp } = fields(signal.description);
    if ((type === "offer" || type === "answer") && typeof sdp === "string" && sdp.length <= 20_000) {
      return { description: { type, sdp } };
    }
    return null;
  }
  const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = fields(signal.candidate);
  if (typeof candidate !== "string" || candidate.length > 4096 ||
      (sdpMid != null && (typeof sdpMid !== "string" || sdpMid.length > 128)) ||
      (sdpMLineIndex != null && (typeof sdpMLineIndex !== "number" || !Number.isInteger(sdpMLineIndex) || sdpMLineIndex < 0)) ||
      (usernameFragment != null && (typeof usernameFragment !== "string" || usernameFragment.length > 256))) return null;
  return { candidate: { candidate, sdpMid, sdpMLineIndex, usernameFragment } };
}

function ack(callback: unknown, error?: string) {
  if (typeof callback === "function") callback(error ? { ok: false, error } : { ok: true });
}

export function createCallSignaling(io: Server, lifecycle: CallLifecycle | undefined,
  contextFor: (socket: Socket) => AuthContext | undefined,
  authorize: (socket: Socket, conversationId: string, work: () => void) => Promise<void>,
  deliver: (conversationId: string, sockets: Socket[], work: (socket: Socket) => void) => void,
  log: Logger) {
  const bindings = new Map<string, { caller?: Socket; recipient?: Socket; call: DirectCall }>();
  const bound = new Map<string, string>();
  const rings = new Set<string>();
  const detaching = new Map<string, Promise<void>>();

  const sideKey = (id: string, userId: string) => id + ":" + userId;

  function sockets(userId: string) {
    return [...(io.sockets.adapter.rooms.get('user:' + userId) ?? [])]
      .flatMap(id => io.sockets.sockets.get(id) ?? []);
  }

  function bind(socket: Socket, call: DirectCall, context: AuthContext) {
    if (call.endedAt || !socket.connected) return;
    const binding = bindings.get(call.id) ?? { call };
    const side = context.user.id === call.callerId ? "caller" : "recipient";
    const old = binding[side];
    if (old) bound.delete(old.id);
    binding[side] = socket;
    binding.call = call;
    bindings.set(call.id, binding);
    bound.set(socket.id, call.id);
  }

  function changed(call: DirectCall, previous?: DirectCall) {
    const binding = bindings.get(call.id);
    if (binding) binding.call = call;
    if (!previous && call.state === "ringing") {
      rings.add(call.id);
      const invitation: CallInvitation = { callId: call.id, conversationId: call.conversationId,
        callerId: call.callerId, kind: call.kind };
      deliver(call.conversationId, sockets(call.recipientId), socket => {
        if (rings.has(call.id)) socket.emit("call:incoming", invitation);
      });
    }
    if (call.acceptedAt || call.endedAt) rings.delete(call.id);
    if (call.acceptedAt && !previous?.acceptedAt) {
      if (binding?.caller) {
        const caller = binding.caller;
        const context = contextFor(caller);
        if (lifecycle && context) void lifecycle.act(call.id, context, "resume").catch(() => log("call.resume_failed"));
        deliver(call.conversationId, [caller], socket => {
          if (!binding.call.endedAt) socket.emit("call:accepted", { callId: call.id });
        });
      }
      deliver(call.conversationId, sockets(call.recipientId), socket => {
        if (contextFor(socket)?.deviceId !== call.recipientDeviceId) {
          socket.emit("call:ended", { callId: call.id, reason: "answered_elsewhere" });
        }
      });
    }
    if (call.endedAt && previous && !previous.endedAt) {
      const participants = new Set([binding?.caller, binding?.recipient, ...sockets(call.recipientId)]);
      for (const socket of participants) {
        if (socket?.connected) socket.emit("call:ended", { callId: call.id, reason: call.endReason ?? "unavailable" });
      }
      if (binding?.caller) bound.delete(binding.caller.id);
      if (binding?.recipient) bound.delete(binding.recipient.id);
      bindings.delete(call.id);
    }
  }

  function report(error: unknown, callback: unknown) {
    ack(callback, error instanceof HttpError ? error.code : isDependencyFailure(error) ? "temporarily_unavailable" : "call_failed");
  }

  function attach(socket: Socket, userId: string) {
    if (!lifecycle) return;
    let lastStart = 0, lastId: unknown;
    socket.on("call:start", async (payload: unknown, callback: unknown) => {
      const { callId, conversationId, kind } = fields(payload);
      const context = contextFor(socket);
      if (!context) return ack(callback, "unauthorized");
      if (callId !== lastId && Date.now() - lastStart < 3000) return ack(callback, "call_rate_limited");
      lastStart = Date.now();
      lastId = callId;
      try {
        const { call } = await lifecycle.start(context, { callId, conversationId, kind });
        if (call.state === "busy") return ack(callback, "call_busy");
        if (call.endedAt) return ack(callback, "call_unavailable");
        bind(socket, call, context);
        ack(callback);
      } catch (error) { report(error, callback); }
    });

    const change = async (payload: unknown, callback: unknown, action: CallAction) => {
      const { callId } = fields(payload);
      const context = contextFor(socket);
      if (!context) return ack(callback, "unauthorized");
      if (typeof callId !== "string") return ack(callback, "invalid_call_id");
      try {
        const call = await lifecycle.act(callId, context, action);
        if (action === "accept" || action === "resume") {
          bind(socket, call, context);
          const pending = detaching.get(sideKey(call.id, userId));
          if (pending || action === "accept") {
            await pending;
            await lifecycle.act(callId, context, "resume");
          }
        }
        if (action === "resume") {
          const binding = bindings.get(call.id);
          const peer = userId === call.callerId ? binding?.recipient : binding?.caller;
          if (peer) deliver(call.conversationId, [peer], target => target.emit("call:resumed", { callId: call.id }));
        }
        ack(callback);
      } catch (error) { report(error, callback); }
    };
    socket.on("call:accept", (payload, callback) => void change(payload, callback, "accept"));
    socket.on("call:resume", (payload, callback) => void change(payload, callback, "resume"));
    socket.on("call:end", async (payload: unknown) => {
      const { callId } = fields(payload);
      const context = contextFor(socket);
      if (typeof callId !== "string" || !context) return;
      try {
        const call = await lifecycle.get(callId, context);
        const action = call.recipientId === userId && !call.acceptedAt ? "decline" : "end";
        await lifecycle.act(callId, context, action);
      } catch { /* Legacy call:end has no acknowledgement. */ }
    });

    socket.on("call:signal", (payload: unknown) => {
      const { callId, signal } = fields(payload);
      if (typeof callId !== "string") return;
      const binding = bindings.get(callId);
      if (!binding?.call.acceptedAt || binding.call.endedAt) return;
      const caller = binding.caller === socket;
      if (!caller && binding.recipient !== socket) return;
      const peer = caller ? binding.recipient : binding.caller;
      const data = signalFrom(signal);
      if (!peer || !data || ("description" in data && data.description.type !== (caller ? "offer" : "answer"))) return;
      void authorize(socket, binding.call.conversationId, () => {
        deliver(binding.call.conversationId, [peer], target => {
          if (bindings.get(callId) === binding && !binding.call.endedAt) target.emit("call:signal", { callId, signal: data });
        });
      }).catch(() => log("call.signal_denied"));
    });

    socket.on("disconnect", () => {
      const id = bound.get(socket.id), context = contextFor(socket);
      if (!id || !context) return;
      bound.delete(socket.id);
      const binding = bindings.get(id);
      if (!binding) return;
      if (binding.caller === socket) binding.caller = undefined;
      if (binding.recipient === socket) binding.recipient = undefined;
      if (!binding.caller && !binding.recipient) bindings.delete(id);
      const key = sideKey(id, userId);
      const work = lifecycle.disconnect(id, context).catch(() => log("call.disconnect_write_failed"))
        .finally(() => { if (detaching.get(key) === work) detaching.delete(key); });
      detaching.set(key, work);
    });
  }

  return { attach, changed,
    endBetween(one: string, two: string) { void lifecycle?.endBetween(one, two).catch(() => log("call.end_write_failed")); },
  };
}
