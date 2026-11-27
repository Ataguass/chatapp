import type { DirectCall, Prisma, PrismaClient } from "@prisma/client";
import type { CallKind, DirectCallInvitationView } from "@messaging/contracts";
import { HttpError, type AuthContext } from "../auth/service.ts";
import type { MessageService } from "../messages/service.ts";

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ringMs = 45_000;
const reconnectMs = 20_000;
const beforeAccept = (call: DirectCall) => call.state === "ringing" || call.state === "initiated";
export type CallAction = "accept" | "decline" | "cancel" | "end" | "resume" | "connecting" | "connected";
export type CallChanged = (call: DirectCall, previous?: DirectCall) => void;

export function callInvitation(call: DirectCall, context: AuthContext): DirectCallInvitationView {
  const caller = context.user.id === call.callerId;
  const reconnectUntil = caller ? call.callerReconnectUntil : call.recipientReconnectUntil;
  return { callId: call.id, conversationId: call.conversationId, callerId: call.callerId, recipientId: call.recipientId,
    kind: call.kind, state: call.state, expiresAt: call.expiresAt?.toISOString() ?? null,
    reconnectUntil: reconnectUntil?.toISOString() ?? null,
    selectedDevice: context.deviceId === (caller ? call.callerDeviceId : call.recipientDeviceId) };
}

async function clock(tx: Prisma.TransactionClient) {
  const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  return now;
}

function terminal(call: DirectCall, now: Date, accepting = false): Prisma.DirectCallUpdateInput | undefined {
  if (call.endedAt) return;
  if (beforeAccept(call) && call.expiresAt && call.expiresAt <= now) {
    return { state: accepting || call.state === "initiated" ? "expired" : "missed", endedAt: now, endReason: "no_answer" };
  }
  if ((call.callerReconnectUntil && call.callerReconnectUntil <= now) ||
      (call.recipientReconnectUntil && call.recipientReconnectUntil <= now)) {
    return { state: "failed", endedAt: now, endReason: "disconnected" };
  }
}

type QueueCall = (tx: Prisma.TransactionClient, call: DirectCall, kind: "incoming_call" | "missed_call") => PromiseLike<unknown> | undefined;

export function createCallLifecycle(db: PrismaClient, messages: Pick<MessageService, "withAccess">,
  changed: CallChanged, enqueue?: QueueCall, recover?: () => Promise<unknown>) {
  async function update(tx: Prisma.TransactionClient, call: DirectCall, data: Prisma.DirectCallUpdateInput) {
    const current = await tx.directCall.update({ where: { id: call.id }, data });
    if (!call.endedAt && (current.state === "missed" || current.state === "expired")) await enqueue?.(tx, current, "missed_call");
    return current;
  }

  async function endState(tx: Prisma.TransactionClient, call: DirectCall, now: Date, accepting = false) {
    if (call.endedAt) return;
    const sessions = [call.callerSessionId, call.recipientSessionId].filter((id): id is string => id !== null);
    if (sessions.length && await tx.userSession.count({ where: { id: { in: sessions }, revokedAt: null, expiresAt: { gt: now } } }) !== sessions.length) {
      return { state: "failed", endedAt: now, endReason: "unavailable" } as const;
    }
    return terminal(call, now, accepting);
  }

  async function lock(tx: Prisma.TransactionClient, id: string) {
    const ids = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM direct_calls WHERE id = ${id}::uuid FOR UPDATE`;
    return ids.length ? tx.directCall.findUnique({ where: { id } }) : null;
  }

  async function access<T>(id: string, context: AuthContext,
    work: (tx: Prisma.TransactionClient, call: DirectCall, now: Date) => Promise<T>) {
    if (!uuid.test(id)) throw new HttpError(400, "invalid_call_id");
    id = id.toLowerCase();
    await recover?.();
    const userId = context.user.id;
    const initial = await db.directCall.findFirst({ where: { id, OR: [{ callerId: userId }, { recipientId: userId }] },
      select: { conversationId: true } });
    if (!initial) throw new HttpError(404, "call_not_found");
    return messages.withAccess(initial.conversationId, userId, context, async (tx, pair) => {
      const current = pair && await lock(tx, id);
      if (!current || (current.callerId !== userId && current.recipientId !== userId)) throw new HttpError(404, "call_not_found");
      return work(tx, current, await clock(tx));
    });
  }

  async function get(id: string, context: AuthContext) {
    const result = await access(id, context, async (tx, previous, now) => {
      const data = await endState(tx, previous, now);
      return { call: data ? await update(tx, previous, data) : previous, previous };
    });
    if (result.call !== result.previous) changed(result.call, result.previous);
    return result.call;
  }

  return {
    async start(context: AuthContext, input: { callId: unknown; conversationId: unknown; kind: unknown }) {
      const { callId, conversationId, kind } = input;
      if (typeof callId !== "string" || !uuid.test(callId) || typeof conversationId !== "string" ||
          !uuid.test(conversationId) || (kind !== "voice" && kind !== "video")) throw new HttpError(400, "invalid_call");
      const id = callId.toLowerCase(), conversation = conversationId.toLowerCase(), callerId = context.user.id;
      await recover?.();
      const result = await messages.withAccess(conversation, callerId, context, async (tx, pair) => {
        if (!pair) throw new HttpError(400, "direct_calls_only");
        const recipientId = pair.userOneId === callerId ? pair.userTwoId : pair.userOneId;
        const users = [callerId, recipientId].sort();
        for (const user of users) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${user}, 9301))`;
        const peer = await tx.$queryRaw<{ id: string }[]>`SELECT peer.id FROM users peer JOIN conversation_members membership
          ON membership.user_id = peer.id WHERE peer.id = ${recipientId}::uuid AND peer.deleted_at IS NULL
          AND membership.conversation_id = ${conversation}::uuid AND membership.left_at IS NULL FOR KEY SHARE OF peer FOR SHARE OF membership`;
        if (!peer.length) {
          throw new HttpError(403, "conversation_closed");
        }
        const existing = await tx.directCall.findUnique({ where: { id } });
        if (existing) {
          if (existing.callerId !== callerId || existing.conversationId !== conversation || existing.kind !== kind ||
              existing.callerDeviceId !== context.deviceId) throw new HttpError(409, "call_id_used");
          return { call: existing, created: false };
        }
        const now = await clock(tx);
        const busy = await tx.directCall.findFirst({ where: { endedAt: null,
          OR: [{ callerId: { in: users } }, { recipientId: { in: users } }],
          AND: [{ OR: [{ acceptedAt: { not: null } }, { expiresAt: null }, { expiresAt: { gt: now } }] }],
        }, select: { id: true } });
        const inserted = await tx.directCall.createMany({ data: {
          id, conversationId: conversation, callerId, recipientId, callerDeviceId: context.deviceId, callerSessionId: context.sessionId,
          kind: kind as CallKind, startedAt: now, state: busy ? "busy" : "initiated",
          expiresAt: new Date(now.getTime() + ringMs), ...(busy ? { endedAt: now, endReason: "unavailable" } : {}),
        }, skipDuplicates: true });
        if (!inserted.count) throw new HttpError(409, "call_id_used");
        const call = busy ? await tx.directCall.findUniqueOrThrow({ where: { id } }) :
          await tx.directCall.update({ where: { id }, data: { state: "ringing" } });
        if (!busy) await enqueue?.(tx, call, "incoming_call");
        return { call, created: true };
      });
      if (result.created) changed(result.call);
      return result;
    },

    get,

    async incoming(context: AuthContext) {
      await recover?.();
      const rows = await db.directCall.findMany({ where: { recipientId: context.user.id, state: "ringing", endedAt: null },
        select: { id: true }, orderBy: { startedAt: "desc" }, take: 8 });
      const calls = [];
      for (const { id } of rows) {
        try {
          const call = await get(id, context);
          if (call.state === "ringing") calls.push(callInvitation(call, context));
        } catch (error) {
          if (!(error instanceof HttpError) || (error.status !== 403 && error.status !== 404)) throw error;
        }
      }
      return calls;
    },

    async act(id: string, context: AuthContext, action: CallAction) {
      const result = await access(id, context, async (tx, previous, now) => {
        const caller = previous.callerId === context.user.id;
        const owns = context.deviceId === (caller ? previous.callerDeviceId : previous.recipientDeviceId);
        if ((action === "accept" || action === "decline") && caller) throw new HttpError(403, "call_role_denied");
        if (action === "cancel" && (!caller || !owns)) throw new HttpError(403, "call_role_denied");
        let data = await endState(tx, previous, now, action === "accept");
        if (data) return { call: await update(tx, previous, data), previous, unavailable: action !== "end" };
        if (previous.endedAt) {
          const terminalRetry = action === "end" || (action === "cancel" && previous.state === "canceled") ||
            (action === "decline" && previous.state === "declined");
          return { call: previous, previous, unavailable: !terminalRetry };
        }
        if (action === "accept" && !beforeAccept(previous)) {
          return { call: previous, previous, unavailable: !owns };
        }
        if (action === "accept") data = { state: "accepted", acceptedAt: now, recipientDeviceId: context.deviceId,
          recipientSessionId: context.sessionId, callerReconnectUntil: new Date(now.getTime() + reconnectMs),
          recipientReconnectUntil: new Date(now.getTime() + reconnectMs) };
        else if (action === "decline" && beforeAccept(previous)) data = { state: "declined", endReason: "declined", endedAt: now };
        else if (action === "cancel" && beforeAccept(previous)) data = { state: "canceled", endReason: "ended", endedAt: now };
        else if (action === "end" && owns) data = { state: beforeAccept(previous) ? "canceled" : "ended", endReason: "ended", endedAt: now };
        else if (action === "resume" && owns) data = caller ? { callerReconnectUntil: null, callerSessionId: context.sessionId } :
          { recipientReconnectUntil: null, recipientSessionId: context.sessionId };
        else if ((action === "connecting" || action === "connected") && owns && !beforeAccept(previous)) {
          const connected = action === "connected";
          const otherConnected = caller ? previous.recipientMediaConnected : previous.callerMediaConnected;
          data = { state: connected && otherConnected ? "connected" : "connecting",
            ...(caller ? { callerMediaConnected: connected } : { recipientMediaConnected: connected }) };
        }
        const call = data ? await update(tx, previous, data) : previous;
        return { call, previous, unavailable: !data };
      });
      if (result.call !== result.previous) changed(result.call, result.previous);
      if (result.unavailable && action !== "end") throw new HttpError(409, "call_unavailable");
      if (result.unavailable) throw new HttpError(403, "call_role_denied");
      return result.call;
    },

    async disconnect(id: string, context: AuthContext) {
      await db.$transaction(async tx => {
        const call = await lock(tx, id);
        if (!call || call.endedAt) return;
        const caller = context.user.id === call.callerId && context.deviceId === call.callerDeviceId;
        if (!caller && (context.user.id !== call.recipientId || context.deviceId !== call.recipientDeviceId)) return;
        if (beforeAccept(call)) return;
        const deadline = (caller ? call.callerReconnectUntil : call.recipientReconnectUntil) ?? new Date((await clock(tx)).getTime() + reconnectMs);
        await update(tx, call, caller ? { callerReconnectUntil: deadline } : { recipientReconnectUntil: deadline });
      });
    },

    async sweep() {
      const rows = await db.$transaction(async tx => {
        const now = await clock(tx);
        const ids = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM direct_calls WHERE ended_at IS NULL AND (
          (state IN ('initiated', 'ringing') AND expires_at <= ${now}) OR
          caller_reconnect_until <= ${now} OR recipient_reconnect_until <= ${now} OR EXISTS (
            SELECT 1 FROM (VALUES (caller_session_id), (recipient_session_id)) AS selected(id) WHERE selected.id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM user_sessions session WHERE session.id = selected.id AND session.revoked_at IS NULL AND session.expires_at > ${now})
          )
        ) ORDER BY started_at, id LIMIT 32 FOR UPDATE SKIP LOCKED`;
        const changes: { call: DirectCall; previous: DirectCall }[] = [];
        for (const { id } of ids) {
          const previous = await tx.directCall.findUniqueOrThrow({ where: { id } });
          const data = await endState(tx, previous, now);
          if (data) changes.push({ call: await update(tx, previous, data), previous });
        }
        return changes;
      });
      for (const { call, previous } of rows) changed(call, previous);
    },

    async endBetween(one: string, two: string) {
      const rows = await db.$transaction(async tx => {
        const candidates = await tx.directCall.findMany({ where: { endedAt: null, OR: [
          { callerId: one, recipientId: two }, { callerId: two, recipientId: one },
        ] }, select: { id: true } });
        const changes: { call: DirectCall; previous: DirectCall }[] = [];
        for (const { id } of candidates) {
          const previous = await lock(tx, id);
          if (!previous || previous.endedAt) continue;
          changes.push({ previous, call: await update(tx, previous, { state: "failed", endReason: "unavailable", endedAt: await clock(tx) }) });
        }
        return changes;
      });
      for (const { call, previous } of rows) changed(call, previous);
    },
  };
}

export type CallLifecycle = ReturnType<typeof createCallLifecycle>;
