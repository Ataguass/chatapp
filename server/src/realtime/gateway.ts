import type { Server as HttpServer, IncomingMessage } from "node:http";
import { Server, type Socket } from "socket.io";
import type { ConversationSummary, PublicMessage } from "@messaging/contracts";
import type { AuthService } from "../modules/auth/router.ts";
import { HttpError, type AuthContext, type createAuthService } from "../modules/auth/service.ts";
import type { MessageService } from "../modules/messages/service.ts";
import type { Logger } from "../infrastructure/log.ts";
import { socketAction, socketSource, type AbuseLimiter } from "../infrastructure/abuse-limits.ts";
import { isDependencyFailure } from "../infrastructure/dependency-failure.ts";
import type { PerformanceProfile } from "../infrastructure/performance.ts";
import type { PresenceService } from "../modules/users/presence.ts";
import type { CallLifecycle } from "../modules/calls/lifecycle.ts";
import { createCallSignaling } from "./calls.ts";

type SocketServices = { auth: AuthService & Pick<ReturnType<typeof createAuthService>, "checkSession">;
  messages: MessageService; presence?: PresenceService; callLifecycle?: CallLifecycle;
  abuse?: AbuseLimiter; trustedProxyIps?: readonly string[]; profile?: PerformanceProfile };
type Ack<T = unknown> = (result: { ok: true; data: T } | { ok: false; error: string }) => void;
type ClientSocket = Socket & {
  data: { userId?: string; sessionId?: string; deviceId?: string; context?: AuthContext;
    joinedConversations?: Set<string>; joins?: Map<string, { count: number }> };
};

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function allowedOrigin(origin: string | undefined, allowed: readonly string[]) {
  return !origin || allowed.includes(origin);
}

function errorCode(error: unknown) {
  return error instanceof HttpError ? error.code : isDependencyFailure(error) ? "temporarily_unavailable" : "internal_error";
}

function leaveConversationOnDenied(socket: ClientSocket, conversationId: string, code: string) {
  if (code !== "conversation_access_denied" && code !== "messaging_blocked") return;
  socket.data.joinedConversations?.delete(conversationId);
  void socket.leave(`conversation:${conversationId}`);
}

function acknowledge<T>(callback: unknown, result: { ok: true; data: T } | { ok: false; error: string }) {
  if (typeof callback === "function") (callback as Ack<T>)(result);
}

function conversationIdFrom(payload: unknown) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const conversationId = (payload as Record<string, unknown>).conversationId;
  return typeof conversationId === "string" && uuidPattern.test(conversationId) ? conversationId.toLowerCase() : null;
}

export function createRealtimeGateway(
  httpServer: HttpServer,
  services: SocketServices,
  allowedOrigins: readonly string[],
  log: Logger,
) {
  const engineConnections = new Map<string, number>();
  const recentDisconnects = new Map<string, number>();
  const io = new Server(httpServer, {
    maxHttpBufferSize: 24 * 1024,
    cors: allowedOrigins.length ? { origin: [...allowedOrigins], methods: ["GET", "POST"] } : undefined,
    allowRequest: (request: IncomingMessage, callback) => {
      if (!allowedOrigin(request.headers.origin, allowedOrigins)) return callback(null, false);
      if (!services.abuse) return callback(null, true);
      const source = socketSource(request, services.trustedProxyIps ?? []);
      void services.abuse("source", source, "socket_open").then(retry => {
        const allowed = !retry && (engineConnections.get(source) ?? 0) < 80;
        if (!allowed) log("socket.rate_limited");
        callback(allowed ? null : "rate_limited", allowed);
      }, () => callback("temporarily_unavailable", false));
    },
  });
  type RoomEvent = { event: string; payload: unknown; excludeSocket?: string; includeUser?: string };
  type RoomBatch = { events: RoomEvent[]; running: boolean; timer?: ReturnType<typeof setTimeout> };
  const batches = new Map<string, RoomBatch>();
  let outstanding = 0;
  let lastBacklogReport = 0;
  if (services.abuse) io.engine.on("connection", connection => {
    const source = socketSource(connection.request, services.trustedProxyIps ?? []);
    engineConnections.set(source, (engineConnections.get(source) ?? 0) + 1);
    connection.once("close", () => {
      const count = (engineConnections.get(source) ?? 1) - 1;
      if (count) engineConnections.set(source, count);
      else engineConnections.delete(source);
    });
  });

  function roomSockets(room: string) {
    return [...(io.sockets.adapter.rooms.get(room) ?? [])].flatMap(id => {
      const socket = io.sockets.sockets.get(id) as ClientSocket | undefined;
      return socket ? [socket] : [];
    });
  }

  function live(socket: ClientSocket) {
    return socket.connected && (socket.data.context?.accessExpiresAt ?? 0) > Date.now();
  }

  function emitUsers(userIds: string[], event: string, payload: unknown) {
    for (const socket of userSockets(userIds)) if (live(socket)) socket.emit(event, payload);
  }

  function userSockets(userIds: string[]) {
    return [...new Set(userIds.map(id => id.toLowerCase()))].flatMap(id => roomSockets(`user:${id}`));
  }

  async function joinConversation(socket: ClientSocket, conversationId: string) {
    const context = socket.data.context;
    if (!context || !live(socket)) throw new HttpError(401, "unauthorized");
    const room = `conversation:${conversationId}`;
    const joins = socket.data.joins!;
    const attempt = joins.get(conversationId) ?? { count: 0 };
    joins.set(conversationId, attempt);
    attempt.count++;
    try {
      return await services.messages.withAccess(conversationId, context.user.id, context, async () => {
        if (!live(socket) || socket.data.context !== context) throw new HttpError(401, "unauthorized");
        if (joins.get(conversationId) !== attempt) return false;
        // The single-instance memory adapter joins synchronously while permission is locked.
        void socket.join(room);
        socket.data.joinedConversations?.add(conversationId);
        return true;
      });
    } finally {
      if (--attempt.count === 0 && joins.get(conversationId) === attempt) joins.delete(conversationId);
    }
  }

  function subscribeUsers(userIds: string[], conversationId: string, created?: ConversationSummary) {
    conversationId = conversationId.toLowerCase();
    authorizeRecipients(conversationId, userSockets(userIds), socket => {
      void socket.join(`conversation:${conversationId}`);
      if (created) socket.emit("conversation:created", created);
    });
  }

  function evictConversation(conversationId: string, userId?: string) {
    conversationId = conversationId.toLowerCase();
    const room = `conversation:${conversationId}`;
    const sockets = userId ? roomSockets(`user:${userId.toLowerCase()}`) : [...io.sockets.sockets.values()] as ClientSocket[];
    for (const socket of sockets) {
      socket.data.joins?.delete(conversationId);
      socket.data.joinedConversations?.delete(conversationId);
      void socket.leave(room);
    }
  }

  function authorizeRecipients(conversationId: string, candidates: ClientSocket[], deliver: (socket: ClientSocket) => void) {
    const sockets = candidates.filter(live);
    const hashes = [...new Set(sockets.map(socket => socket.data.context!.accessTokenHash))];
    if (!hashes.length) return;
    void services.messages.withRecipients(conversationId, hashes, allowed => {
      for (const socket of sockets) {
        if (live(socket) && allowed.has(socket.data.context!.accessTokenHash)) deliver(socket);
      }
    }).catch(() => log("socket.delivery_failed"));
  }

  function publishGroupCall(conversationId: string, event: string, callId: string, userIds?: string[]) {
    if (!userIds) return publishConversation(conversationId, event, { conversationId, callId });
    authorizeRecipients(conversationId, userSockets(userIds), socket => socket.emit(event, { conversationId, callId }));
  }

  function scheduleBatch(conversationId: string, batch: RoomBatch) {
    if (batch.running || batch.timer) return;
    batch.timer = setTimeout(() => {
      batch.timer = undefined;
      void flushBatch(conversationId, batch);
    }, 18);
    batch.timer.unref();
  }

  async function flushBatch(conversationId: string, batch: RoomBatch) {
    batch.running = true;
    const events = batch.events.splice(0, 16);
    const room = `conversation:${conversationId}`;
    const explicit = events.flatMap(entry => entry.includeUser ? [entry.includeUser] : []);
    const sockets = [...new Set([...roomSockets(room), ...userSockets(explicit)])].filter(live);
    const hashes = [...new Set(sockets.map(socket => socket.data.context!.accessTokenHash))];
    try {
      if (hashes.length) await services.messages.withRecipients(conversationId, hashes, allowed => {
        const active = sockets.filter(socket => live(socket) && allowed.has(socket.data.context!.accessTokenHash));
        // Socket.IO encodes each event once for this set of currently authorized socket IDs.
        for (const entry of events) {
          const recipients = active.filter(socket => socket.id !== entry.excludeSocket &&
            (socket.rooms.has(room) || socket.data.userId === entry.includeUser)).map(socket => socket.id);
          if (recipients.length) io.to(recipients).emit(entry.event, entry.payload);
        }
      });
    } catch { log("socket.delivery_failed"); }
    finally {
      outstanding -= events.length;
      batch.running = false;
      if (batch.events.length) scheduleBatch(conversationId, batch);
      else batches.delete(conversationId);
    }
  }

  function publishConversation(conversationId: string, event: string, payload: unknown, excludeSocket?: string, includeUser?: string) {
    conversationId = conversationId.toLowerCase();
    includeUser = includeUser?.toLowerCase();
    if (!io.sockets.adapter.rooms.has(`conversation:${conversationId}`) && !includeUser) return;
    const batch = batches.get(conversationId) ?? { events: [], running: false };
    if (outstanding >= 1024 || batch.events.length >= 128) {
      // A congested live transport can catch up through the existing durable sync endpoint.
      const now = Date.now();
      if (now - lastBacklogReport >= 1_000) {
        lastBacklogReport = now;
        log("socket.delivery_backlog_full");
      }
      return;
    }
    outstanding++;
    batches.set(conversationId, batch);
    batch.events.push({ event, payload, excludeSocket, includeUser });
    scheduleBatch(conversationId, batch);
  }

  const calls = createCallSignaling(io, services.callLifecycle, raw => (raw as ClientSocket).data.context, (raw, conversationId, work) => {
    const socket = raw as ClientSocket;
    const context = socket.data.context!;
    return services.messages.withAccess(conversationId, context.user.id, context, async () => {
      if (!live(socket)) throw new HttpError(401, "unauthorized");
      work();
    });
  }, (conversationId, sockets, deliver) => {
    authorizeRecipients(conversationId, sockets as ClientSocket[], deliver);
  }, log);

  io.use(async (socket, next) => {
    const supplied = socket.handshake.auth?.token;
    if (typeof supplied !== "string" || !supplied || supplied.length > 128) {
      next(new Error("unauthorized"));
      return;
    }
    try {
      const context = await services.auth.authenticate(supplied);
      if (services.abuse && (io.sockets.adapter.rooms.get(`user:${context.user.id}`)?.size ?? 0) >= 12) {
        log("socket.rate_limited");
        return next(new Error("rate_limited"));
      }
      socket.data.userId = context.user.id;
      socket.data.sessionId = context.sessionId;
      socket.data.deviceId = context.deviceId;
      socket.data.context = context;
      next();
    } catch (error) {
      next(new Error(isDependencyFailure(error) ? "temporarily_unavailable" : "unauthorized"));
    }
  });

  io.on("connection", rawSocket => {
    const socket = rawSocket as ClientSocket;
    const userId = socket.data.userId;
    const sessionId = socket.data.sessionId;
    const deviceId = socket.data.deviceId;
    if (!userId || !sessionId || !deviceId) {
      socket.disconnect(true);
      return;
    }
    socket.data.joinedConversations = new Set();
    socket.data.joins = new Map();
    const previousDisconnect = recentDisconnects.get(deviceId);
    if (previousDisconnect && Date.now() - previousDisconnect < 300_000) log("socket.reconnected");
    recentDisconnects.delete(deviceId);
    void socket.join([`user:${userId}`, `session:${sessionId}`, `device:${userId}:${deviceId}`]);
    const publishPresence = async (online: boolean) => {
      const presence = services.presence;
      if (!presence) return;
      try {
        const lastSeenAt = await presence.touch(userId, deviceId);
        const peers = await presence.directPeers(userId);
        if (io.sockets.adapter.rooms.has(`user:${userId}`) !== online || !peers.length) return;
        io.to(peers.map(peer => `user:${peer.id}`)).emit("presence:update", { userId, online, lastSeenAt });
      } catch {
        log("presence.update_failed");
      }
    };
    if (io.sockets.adapter.rooms.get(`user:${userId}`)?.size === 1) void publishPresence(true);
    let expiry: ReturnType<typeof setTimeout>;
    function scheduleExpiry(context: AuthContext) {
      clearTimeout(expiry);
      expiry = setTimeout(() => {
        if (socket.data.context === context) socket.disconnect(true);
      }, Math.max(0, context.accessExpiresAt - Date.now()));
      expiry.unref();
    }
    function recheckSession() {
      const context = socket.data.context!;
      void services.auth.checkSession(context).catch(() => {
        if (socket.data.context === context) socket.disconnect(true);
      });
    }
    scheduleExpiry(socket.data.context!);
    recheckSession();
    const sessionCheck = setInterval(recheckSession, 60_000);
    sessionCheck.unref();
    let pendingBudgets = 0;
    socket.use((packet, next) => {
      if (packet[0] !== "session:authenticate" && !live(socket)) {
        acknowledge(packet.at(-1), { ok: false, error: "unauthorized" });
        socket.disconnect(true);
        return;
      }
      if (!services.abuse) return next();
      function limited() {
        log("socket.rate_limited");
        acknowledge(packet.at(-1), { ok: false, error: "rate_limited" });
      }
      if (pendingBudgets >= 8) return limited();
      pendingBudgets++;
      const started = services.profile && performance.now();
      void services.abuse("user", userId, socketAction(packet[0])).then(retry => {
        if (started !== undefined) services.profile!.record("socket.budget", performance.now() - started);
        if (retry) limited();
        else next();
      }, () => acknowledge(packet.at(-1), { ok: false, error: "temporarily_unavailable" }))
        .finally(() => { pendingBudgets--; });
    });
    calls.attach(socket, userId);
    socket.on("session:authenticate", async (token: unknown, callback: unknown) => {
      if (typeof token !== "string" || !token || token.length > 128) return acknowledge(callback, { ok: false, error: "unauthorized" });
      const previous = socket.data.context;
      try {
        const context = await services.auth.authenticate(token);
        if (!socket.connected || context.sessionId !== sessionId || socket.data.context !== previous) {
          return acknowledge(callback, { ok: false, error: "unauthorized" });
        }
        socket.data.context = context;
        scheduleExpiry(context);
        acknowledge(callback, { ok: true, data: null });
      } catch { acknowledge(callback, { ok: false, error: "unauthorized" }); }
    });
    log("socket.connected");

    socket.on("conversation:join", async (payload: unknown, callback?: unknown) => {
      const conversationId = conversationIdFrom(payload);
      if (!conversationId) {
        acknowledge(callback, { ok: false, error: "invalid_conversation_id" });
        return;
      }
      try {
        const joined = await joinConversation(socket, conversationId);
        acknowledge(callback, joined ? { ok: true, data: { conversationId } } : { ok: false, error: "conversation_access_denied" });
      } catch (error) {
        const code = errorCode(error);
        if (code === "conversation_access_denied" || code === "messaging_blocked") {
          socket.data.joinedConversations?.delete(conversationId);
          void socket.leave(`conversation:${conversationId}`);
        }
        acknowledge(callback, { ok: false, error: code });
      }
    });

    socket.on("conversation:leave", (payload: unknown, callback?: unknown) => {
      const conversationId = conversationIdFrom(payload);
      if (!conversationId) {
        acknowledge(callback, { ok: false, error: "invalid_conversation_id" });
        return;
      }
      socket.data.joins?.delete(conversationId);
      socket.data.joinedConversations?.delete(conversationId);
      void socket.leave(`conversation:${conversationId}`);
      acknowledge(callback, { ok: true, data: { conversationId } });
    });

    socket.on("message:send", async (payload: unknown, callback?: unknown) => {
      const started = services.profile && performance.now();
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        acknowledge(callback, { ok: false, error: "invalid_request" });
        return;
      }
      const input = payload as Record<string, unknown>;
      const conversationId = typeof input.conversationId === "string" ? input.conversationId.toLowerCase() : input.conversationId;
      const clientMessageId = input.clientMessageId;
      const content = input.content;
      const replyToMessageId = input.replyToMessageId;
      if (typeof conversationId !== "string" || !uuidPattern.test(conversationId) ||
          !socket.data.joinedConversations?.has(conversationId)) {
        acknowledge(callback, { ok: false, error: "conversation_access_denied" });
        return;
      }
      if (typeof clientMessageId !== "string" || typeof content !== "string" ||
          (replyToMessageId !== undefined && replyToMessageId !== null && typeof replyToMessageId !== "string")) {
        acknowledge(callback, { ok: false, error: "invalid_request" });
        return;
      }
      try {
        const result = await services.messages.send(conversationId, userId,
          { clientMessageId, content, replyToMessageId: replyToMessageId as string | null | undefined }, undefined, socket.data.context);
        if (result.created) {
          publishConversation(conversationId, "message:new", result.message satisfies PublicMessage, socket.id);
        }
        const data = { message: result.message, created: result.created };
        if (started !== undefined) services.profile!.record("socket.send_handler", performance.now() - started);
        socket.emit("message:ack", data);
        acknowledge(callback, { ok: true, data });
      } catch (error) {
        const code = errorCode(error);
        if (code === "conversation_access_denied" || code === "messaging_blocked") {
          socket.data.joinedConversations?.delete(conversationId);
          void socket.leave(`conversation:${conversationId}`);
        }
        acknowledge(callback, { ok: false, error: code });
      }
    });

    socket.on("message:edit", async (payload: unknown, callback?: unknown) => {
      const conversationId = conversationIdFrom(payload);
      const input = payload && typeof payload === "object" && !Array.isArray(payload)
        ? payload as Record<string, unknown> : {};
      if (!conversationId || typeof input.messageId !== "string" || typeof input.content !== "string" ||
          !uuidPattern.test(input.messageId) || !socket.data.joinedConversations?.has(conversationId)) {
        acknowledge(callback, { ok: false, error: "invalid_request" });
        return;
      }
      try {
        const message = await services.messages.edit(conversationId, userId, input.messageId, input.content, socket.data.context);
        publishConversation(conversationId, "message:updated", { message }, socket.id);
        acknowledge(callback, { ok: true, data: { message } });
      } catch (error) {
        const code = errorCode(error);
        leaveConversationOnDenied(socket, conversationId, code);
        acknowledge(callback, { ok: false, error: code });
      }
    });

    socket.on("message:delete", async (payload: unknown, callback?: unknown) => {
      const conversationId = conversationIdFrom(payload);
      const input = payload && typeof payload === "object" && !Array.isArray(payload)
        ? payload as Record<string, unknown> : {};
      if (!conversationId || typeof input.messageId !== "string" || !uuidPattern.test(input.messageId) ||
          !socket.data.joinedConversations?.has(conversationId)) {
        acknowledge(callback, { ok: false, error: "invalid_request" });
        return;
      }
      try {
        const result = await services.messages.remove(conversationId, userId, input.messageId, socket.data.context);
        if (result.changed) {
          const event = { conversationId, messageId: result.message.id, deletedAt: result.message.deletedAt! };
          publishConversation(conversationId, "message:deleted", event, socket.id);
        }
        acknowledge(callback, { ok: true, data: result });
      } catch (error) {
        const code = errorCode(error);
        leaveConversationOnDenied(socket, conversationId, code);
        acknowledge(callback, { ok: false, error: code });
      }
    });

    socket.on("message:reaction", async (payload: unknown, callback?: unknown) => {
      const conversationId = conversationIdFrom(payload);
      const input = payload && typeof payload === "object" && !Array.isArray(payload)
        ? payload as Record<string, unknown> : {};
      if (!conversationId || typeof input.messageId !== "string" || !uuidPattern.test(input.messageId) ||
          typeof input.emoji !== "string" || typeof input.active !== "boolean" ||
          !socket.data.joinedConversations?.has(conversationId)) {
        acknowledge(callback, { ok: false, error: "invalid_request" });
        return;
      }
      try {
        const result = await services.messages.setReaction(
          conversationId, userId, input.messageId, input.emoji, input.active, socket.data.context,
        );
        if (result.changed) {
          const { changed: _changed, ...event } = result;
          publishConversation(conversationId, "message:reaction", event, socket.id);
        }
        acknowledge(callback, { ok: true, data: result });
      } catch (error) {
        const code = errorCode(error);
        leaveConversationOnDenied(socket, conversationId, code);
        acknowledge(callback, { ok: false, error: code });
      }
    });

    socket.on("conversation:read", async (payload: unknown, callback?: unknown) => {
      const conversationId = conversationIdFrom(payload);
      const messageId = payload && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as Record<string, unknown>).messageId : null;
      if (!conversationId || typeof messageId !== "string" || !uuidPattern.test(messageId)) {
        acknowledge(callback, { ok: false, error: "invalid_request" });
        return;
      }
      if (!socket.data.joinedConversations?.has(conversationId)) {
        acknowledge(callback, { ok: false, error: "conversation_access_denied" });
        return;
      }
      try {
        const result = await services.messages.markRead(conversationId, userId, messageId, socket.data.context);
        if (result.advanced) {
          const { advanced: _advanced, ...event } = result;
          publishConversation(conversationId, "conversation:read", event, socket.id);
        }
        acknowledge(callback, { ok: true, data: result });
      } catch (error) {
        const code = errorCode(error);
        if (code === "conversation_access_denied" || code === "messaging_blocked") {
          socket.data.joinedConversations?.delete(conversationId);
          void socket.leave(`conversation:${conversationId}`);
        }
        acknowledge(callback, { ok: false, error: code });
      }
    });

    const typing = async (event: "typing:start" | "typing:stop", payload: unknown) => {
      const conversationId = conversationIdFrom(payload);
      if (!conversationId || !socket.data.joinedConversations?.has(conversationId)) return;
      try {
        await services.messages.withAccess(conversationId, userId, socket.data.context, async () => {
          if (live(socket)) publishConversation(conversationId, event, { conversationId, userId }, socket.id);
        });
      } catch {
        socket.data.joinedConversations?.delete(conversationId);
        void socket.leave(`conversation:${conversationId}`);
      }
    };
    socket.on("typing:start", (payload: unknown) => { void typing("typing:start", payload); });
    socket.on("typing:stop", (payload: unknown) => { void typing("typing:stop", payload); });

    socket.on("disconnect", reason => {
      recentDisconnects.set(deviceId, Date.now());
      if (recentDisconnects.size > 4096) recentDisconnects.delete(recentDisconnects.keys().next().value!);
      clearTimeout(expiry);
      clearInterval(sessionCheck);
      if (!io.sockets.adapter.rooms.has(`user:${userId}`)) void publishPresence(false);
      for (const conversationId of socket.data.joinedConversations ?? []) {
        publishConversation(conversationId, "typing:stop", { conversationId, userId }, socket.id);
      }
      log("socket.disconnected", { reason });
    });
  });

  return Object.assign(io, { endCallsBetween: calls.endBetween, publishCall: calls.changed,
    evictConversation, publishConversation, publishGroupCall, subscribeUsers, emitUsers });
}
