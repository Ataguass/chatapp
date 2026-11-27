import { randomUUID } from "node:crypto";
import type { GroupCall, GroupCallEndReason, GroupCallParticipant, Prisma, PrismaClient } from "@prisma/client";
import type { GroupCallAdmission, GroupCallInvitation, GroupCallParticipantView, GroupCallSummary } from "@messaging/contracts";
import { requireCurrentSession } from "../auth/account-lock.ts";
import { HttpError, type AuthContext } from "../auth/service.ts";
import { uuid } from "../calls/lifecycle.ts";
import type { GroupCallProvider, ProviderParticipant } from "./provider.ts";
import type { GroupCallLimits } from "./settings.ts";

const inviteMs = 45_000;
const syncMs = 3_000;
const retryMs = 5_000;
const provisionMs = 15_000;
type Tx = Prisma.TransactionClient;
type RoomEvent = { kind: "invitation" | "updated" | "participants"; call: GroupCall; users?: string[] };
type Enqueue = (tx: Tx, call: GroupCall, eligible: string[], expiresAt: Date) => PromiseLike<unknown>;

function timestamp(now: Date, seconds: number) { return new Date(now.getTime() + seconds * 1000); }
async function clock(tx: Tx) { return (await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`)[0].now; }
function id(raw: unknown, error: string) {
  if (typeof raw !== "string" || !uuid.test(raw)) throw new HttpError(400, error);
  return raw.toLowerCase();
}

export function summary(row: GroupCall): GroupCallSummary {
  if (!row.conversationId) throw new HttpError(404, "group_call_not_found");
  return { callId: row.id, conversationId: row.conversationId, creatorId: row.creatorId, kind: row.kind, state: row.state,
    createdAt: row.createdAt.toISOString(), startedAt: row.startedAt?.toISOString() ?? null, expiresAt: row.expiresAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null, endReason: row.endReason, maxParticipants: row.participantLimit };
}

function participant(row: GroupCallParticipant): GroupCallParticipantView {
  return { userId: row.userId, mediaIdentity: row.id, connection: row.connection, microphone: row.microphone, camera: row.camera,
    screenShare: row.screenShare, reconnectUntil: row.reconnectUntil?.toISOString() ?? null };
}

export function createGroupCallService(db: PrismaClient, provider: GroupCallProvider, limits: GroupCallLimits, publicUrl: string,
  publish: (event: RoomEvent) => void, log: (event: string) => void, enqueue?: Enqueue) {
  const provisioning = new Map<string, Promise<GroupCall>>();
  let reconcileWork: Promise<void> | undefined;
  let sweepWork: Promise<void> | undefined;

  function emit(event: RoomEvent) { if (event.call.conversationId) publish(event); }

  async function membership(tx: Tx, context: AuthContext, conversationId: string) {
    const [member] = await tx.$queryRaw<{ role: "owner" | "admin" | "member" }[]>`
      SELECT m.role FROM conversation_members m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.conversation_id = ${conversationId}::uuid AND m.user_id = ${context.user.id}::uuid
        AND m.left_at IS NULL AND c.type = 'group' FOR KEY SHARE OF c FOR SHARE OF m`;
    if (!member) throw new HttpError(404, "group_call_not_found");
    return member;
  }

  async function blocked(tx: Tx, call: GroupCall, viewer: string) {
    const peers = await tx.groupCallParticipant.findMany({ where: { groupCallId: call.id }, select: { userId: true } });
    const others = [call.creatorId, ...peers.map(peer => peer.userId)].filter(user => user !== viewer);
    if (!others.length) return false;
    return Boolean(await tx.userBlock.findFirst({ where: { OR: [{ blockerId: viewer, blockedId: { in: others } },
      { blockerId: { in: others }, blockedId: viewer }] }, select: { blockerId: true } }));
  }

  async function lockRow(tx: Tx, key: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM group_calls WHERE id = ${key}::uuid FOR UPDATE`;
    return rows.length ? tx.groupCall.findUnique({ where: { id: key } }) : null;
  }

  async function access<T>(context: AuthContext, rawId: string,
    action: (tx: Tx, call: GroupCall, now: Date, role: "owner" | "admin" | "member") => Promise<T>, admission = false) {
    const key = id(rawId, "invalid_group_call_id");
    const original = await db.groupCall.findUnique({ where: { id: key }, select: { conversationId: true } });
    const conversationId = original?.conversationId;
    if (!conversationId) throw new HttpError(404, "group_call_not_found");
    return db.$transaction(async tx => {
      await requireCurrentSession(tx, context);
      const { role } = await membership(tx, context, conversationId);
      if (admission) await tx.$executeRaw`SELECT pg_advisory_xact_lock(5315005)`;
      const call = await lockRow(tx, key);
      if (!call || call.conversationId !== conversationId) throw new HttpError(404, "group_call_not_found");
      const now = await clock(tx);
      if (now.getTime() >= context.accessExpiresAt) throw new HttpError(401, "unauthorized");
      if ((call.state !== "ended" || role === "member") && await blocked(tx, call, context.user.id)) {
        throw new HttpError(404, "group_call_not_found");
      }
      return action(tx, call, now, role);
    });
  }

  function unavailable(call: GroupCall, now: Date) {
    if (call.state !== "active" || call.expiresAt <= now) throw new HttpError(409, "group_call_unavailable");
  }

  async function retire(tx: Tx, call: GroupCall, now: Date, reason: GroupCallEndReason) {
    if (call.endedAt) return call;
    await tx.groupCallInvite.updateMany({ where: { groupCallId: call.id, state: "pending" },
      data: { state: reason === "expired" || reason === "idle" ? "expired" : "canceled" } });
    return tx.groupCall.update({ where: { id: call.id }, data: { state: "ended", endedAt: now, endReason: reason, nextSyncAt: now } });
  }

  async function erase(call: GroupCall) {
    if (provisioning.has(call.id) || call.providerDeletedAt) return;
    await provider.deleteRoom(call.roomName);
    const result = await db.$transaction(async tx => {
      await tx.groupCallInvite.updateMany({ where: { groupCallId: call.id, state: "pending" }, data: { state: "canceled" } });
      await tx.groupCallParticipant.updateMany({ where: { groupCallId: call.id, connection: { not: "left" } },
        data: { connection: "left", microphone: false, camera: false, screenShare: false, reconnectUntil: null } });
      return tx.groupCall.updateMany({ where: { id: call.id, state: "ended", providerDeletedAt: null }, data: { providerDeletedAt: new Date() } });
    });
    if (result.count) emit({ kind: "updated", call });
  }

  async function provision(call: GroupCall) {
    let work = provisioning.get(call.id);
    if (!work) {
      work = (async () => {
        try {
          await provider.createRoom(call.roomName, call.participantLimit, limits.idleSeconds, limits.reconnectSeconds);
          const result = await db.$transaction(async tx => {
            const current = await lockRow(tx, call.id);
            if (!current || current.state !== "provisioning" || !current.conversationId) throw new HttpError(409, "group_call_unavailable");
            const now = await clock(tx);
            if (current.expiresAt <= now) throw new HttpError(409, "group_call_unavailable");
            const active = await tx.groupCall.update({ where: { id: call.id }, data: { state: "active", startedAt: now,
              idleSince: now, nextSyncAt: new Date(now.getTime() + syncMs) } });
            const eligible = await tx.$queryRaw<{ id: string }[]>`SELECT m.user_id AS id FROM conversation_members m
              JOIN users u ON u.id = m.user_id AND u.deleted_at IS NULL
              WHERE m.conversation_id = ${current.conversationId}::uuid AND m.left_at IS NULL AND m.user_id <> ${call.creatorId}::uuid
              AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id = m.user_id AND b.blocked_id = ${call.creatorId}::uuid)
                OR (b.blocked_id = m.user_id AND b.blocker_id = ${call.creatorId}::uuid))`;
            const users = eligible.map(row => row.id);
            const expiresAt = new Date(Math.min(active.expiresAt.getTime(), now.getTime() + inviteMs));
            if (users.length) {
              await tx.groupCallInvite.createMany({ data: users.map(userId => ({ groupCallId: call.id, userId, expiresAt })) });
              await enqueue?.(tx, active, users, expiresAt);
            }
            return { active, users };
          });
          emit({ kind: "invitation", call: result.active, users: result.users });
          return result.active;
        } catch (error) {
          await db.groupCall.updateMany({ where: { id: call.id, state: "provisioning" }, data: { state: "ended",
            endedAt: new Date(), endReason: "provisioning_failed", nextSyncAt: new Date() } }).catch(() => log("group_call.provision_record_failed"));
          throw error;
        }
      })().finally(() => provisioning.delete(call.id));
      provisioning.set(call.id, work);
    }
    return work;
  }

  async function invitation(tx: Tx, call: GroupCall, userId: string, now: Date): Promise<GroupCallInvitation> {
    const row = await tx.groupCallInvite.findUnique({ where: { groupCallId_userId: { groupCallId: call.id, userId } } });
    const expired = row?.state === "pending" && row.expiresAt <= now;
    const state = row?.state === "pending" && (call.endedAt || expired) ? expired ? "expired" : "canceled" : row?.state ?? null;
    if (row && state !== row.state && state) await tx.groupCallInvite.update({ where: { groupCallId_userId: { groupCallId: call.id, userId } }, data: { state } });
    return { call: summary(call), state, expiresAt: row?.expiresAt.toISOString() ?? null };
  }

  async function admit(context: AuthContext, key: string, accept: boolean): Promise<GroupCallAdmission> {
    return access(context, key, async (tx, call, now, role) => {
      unavailable(call, now);
      const userId = context.user.id;
      if (accept) {
        const pending = await invitation(tx, call, userId, now);
        if (pending.state !== "pending" && pending.state !== "accepted") throw new HttpError(409, "group_call_invitation_unavailable");
      }
      const where = { groupCallId_userId: { groupCallId: call.id, userId } };
      const existing = await tx.groupCallParticipant.findUnique({ where });
      if (existing && (existing.deviceId !== context.deviceId || existing.sessionId !== context.sessionId)) {
        throw new HttpError(409, "group_call_device_selected");
      }
      if (existing && now.getTime() - existing.lastTokenAt.getTime() < limits.tokenIntervalSeconds * 1000) {
        throw new HttpError(429, "group_call_token_rate_limited");
      }
      if (!existing && await tx.groupCallParticipant.count({ where: { groupCallId: call.id } }) >= call.participantLimit) {
        throw new HttpError(409, "group_call_full");
      }
      const seconds = Math.floor(Math.min(limits.tokenSeconds * 1000, call.expiresAt.getTime() - now.getTime(),
        context.accessExpiresAt - now.getTime()) / 1000);
      if (seconds < 2) throw new HttpError(409, "group_call_unavailable");
      const restartSlot = existing?.connection === "left" ||
        (existing?.connection === "disconnected" && existing.reconnectUntil !== null && existing.reconnectUntil <= now);
      const slot = await tx.groupCallParticipant.upsert({ where,
        create: { groupCallId: call.id, userId, deviceId: context.deviceId, sessionId: context.sessionId, lastTokenAt: now },
        update: { lastTokenAt: now, ...(restartSlot ? { connection: "reserved", reconnectUntil: null } : {}) },
      });
      await tx.groupCallInvite.updateMany({ where: { groupCallId: call.id, userId, state: "pending", expiresAt: { gt: now } },
        data: { state: "accepted" } });
      const accessToken = await provider.token(call.roomName, slot.id, call.kind, role === "owner" || role === "admin", seconds);
      return { call: summary(call), url: publicUrl, accessToken, expiresAt: timestamp(now, seconds).toISOString() };
    }, true);
  }

  async function reconcileOne(snapshot: GroupCall) {
    if (provisioning.has(snapshot.id)) return;
    if (snapshot.endedAt) { await erase(snapshot); return; }
    if (snapshot.state === "provisioning") {
      if (Date.now() - snapshot.createdAt.getTime() < provisionMs) return;
      const ended = await db.$transaction(async tx => {
        const current = await lockRow(tx, snapshot.id);
        return current ? retire(tx, current, await clock(tx), "provisioning_failed") : null;
      });
      if (ended) await erase(ended);
      return;
    }
    if (snapshot.expiresAt <= new Date()) {
      const expired = await db.$transaction(async tx => {
        const call = await lockRow(tx, snapshot.id);
        const now = await clock(tx);
        return call && call.expiresAt <= now ? retire(tx, call, now, "expired") : null;
      });
      if (expired) { await erase(expired); return; }
    }
    const presence = await provider.participants(snapshot.roomName);
    const result = await db.$transaction(async tx => {
      const call = await lockRow(tx, snapshot.id);
      if (!call || call.endedAt) return { ended: call, changed: false };
      const now = await clock(tx);
      const sessions = await tx.$queryRaw<{ invalid: boolean }[]>`SELECT EXISTS (
        SELECT 1 FROM group_call_participants p
        LEFT JOIN user_sessions s ON s.id = p.session_id AND s.user_id = p.user_id AND s.device_id = p.device_id
        LEFT JOIN conversation_members m ON m.user_id = p.user_id AND m.conversation_id = ${call.conversationId}::uuid AND m.left_at IS NULL
        LEFT JOIN users u ON u.id = p.user_id AND u.deleted_at IS NULL WHERE p.group_call_id = ${call.id}::uuid
          AND (u.id IS NULL OR m.user_id IS NULL OR s.id IS NULL OR s.revoked_at IS NOT NULL OR s.expires_at <= ${now})
      ) AS invalid`;
      const reason = !call.conversationId ? "conversation_deleted" : sessions[0].invalid ? "revoked" : call.expiresAt <= now ? "expired" :
        !presence ? "room_lost" : call.idleSince && call.idleSince <= timestamp(now, -limits.idleSeconds) && !presence.length ? "idle" : undefined;
      if (reason) return { ended: await retire(tx, call, now, reason), changed: true };
      const current = new Map<string, ProviderParticipant>((presence ?? []).map(peer => [peer.identity, peer]));
      const slots = await tx.groupCallParticipant.findMany({ where: { groupCallId: call.id } });
      const known = new Set(slots.map(slot => slot.id));
      // An unknown identity means the provider room cannot be trusted with this call generation.
      if ([...current.keys()].some(identity => !known.has(identity))) return { ended: await retire(tx, call, now, "revoked"), changed: true };
      let changed = false;
      for (const slot of slots) {
        const closed = slot.connection === "left" || (slot.connection === "disconnected" && slot.reconnectUntil !== null && slot.reconnectUntil <= now);
        const peer = closed ? undefined : current.get(slot.id);
        const reconnectUntil = peer ? null : slot.connection === "connected" ? timestamp(now, limits.reconnectSeconds) : slot.reconnectUntil;
        const connection = closed ? "left" : peer ? "connected" : slot.connection === "connected" ? "disconnected" : slot.connection;
        const media = { microphone: peer?.microphone ?? false, camera: peer?.camera ?? false, screenShare: peer?.screenShare ?? false };
        if (closed && current.has(slot.id)) return { ended: await retire(tx, call, now, "revoked"), changed: true };
        if (connection !== slot.connection || media.microphone !== slot.microphone || media.camera !== slot.camera || media.screenShare !== slot.screenShare) {
          await tx.groupCallParticipant.update({ where: { id: slot.id }, data: { connection, reconnectUntil, ...media } });
          changed = true;
        }
      }
      await tx.groupCall.update({ where: { id: call.id }, data: { idleSince: current.size ? null : call.idleSince ?? now,
        nextSyncAt: new Date(now.getTime() + syncMs) } });
      return { ended: null, changed };
    });
    if (result.ended) await erase(result.ended);
    else if (result.changed) emit({ kind: "participants", call: snapshot });
  }

  function cleanupNow() {
    reconcileWork ??= (async () => {
      const rows = await db.groupCall.findMany({ where: { state: "ended", providerDeletedAt: null },
        orderBy: { nextSyncAt: "asc" }, take: 10 });
      for (const call of rows) {
        try { await erase(call); } catch { log("group_call.delete_failed"); }
      }
    })().catch(() => log("group_call.cleanup_failed")).finally(() => { reconcileWork = undefined; });
    return reconcileWork;
  }

  return {
    async start(context: AuthContext, input: { callId: unknown; conversationId: unknown; kind: unknown }) {
      const key = id(input.callId, "invalid_group_call_id");
      const conversationId = id(input.conversationId, "invalid_conversation_id");
      const kind = input.kind;
      if (kind !== "voice" && kind !== "video") throw new HttpError(400, "invalid_group_call_kind");
      const result = await db.$transaction(async tx => {
        await requireCurrentSession(tx, context);
        await membership(tx, context, conversationId);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(5315005)`;
        const now = await clock(tx);
        if (now.getTime() >= context.accessExpiresAt) throw new HttpError(401, "unauthorized");
        const existing = await tx.groupCall.findUnique({ where: { id: key } });
        if (existing) {
          if (existing.creatorId !== context.user.id || existing.conversationId !== conversationId || existing.kind !== kind) {
            throw new HttpError(409, "group_call_id_used");
          }
          return { call: existing, created: false };
        }
        if (await tx.groupCall.count({ where: { creatorId: context.user.id, createdAt: { gt: timestamp(now, -60) } } }) >= limits.startsPerMinute) {
          throw new HttpError(429, "group_call_start_rate_limited");
        }
        if (await tx.groupCall.findFirst({ where: { conversationId, endedAt: null }, select: { id: true } })) throw new HttpError(409, "group_call_already_active");
        if (await tx.groupCall.count({ where: { providerDeletedAt: null } }) >= limits.active) throw new HttpError(409, "group_call_capacity");
        const call = await tx.groupCall.create({ data: { id: key, conversationId, creatorId: context.user.id,
          roomName: "gc_" + randomUUID().replaceAll("-", ""), kind, participantLimit: limits.participants,
          createdAt: now, expiresAt: timestamp(now, limits.lifetimeSeconds), nextSyncAt: now } });
        return { call, created: true };
      });
      const call = result.call.state === "provisioning" ? await provision(result.call) : result.call;
      return { call: summary(call), created: result.created };
    },

    get(context: AuthContext, key: string) { return access(context, key, async (_tx, call) => summary(call)); },
    invitation(context: AuthContext, key: string) { return access(context, key, (tx, call, now) => invitation(tx, call, context.user.id, now)); },
    async incoming(context: AuthContext) {
      const rows = await db.groupCallInvite.findMany({ where: { userId: context.user.id, state: "pending", expiresAt: { gt: new Date() } },
        orderBy: { expiresAt: "asc" }, take: 20 });
      const result: GroupCallInvitation[] = [];
      for (const row of rows) {
        try {
          const value = await access(context, row.groupCallId, (tx, call, now) => invitation(tx, call, context.user.id, now));
          if (value.state === "pending" && value.call.state === "active") result.push(value);
        } catch (error) { if (!(error instanceof HttpError) || error.status !== 404) throw error; }
      }
      return result;
    },
    async history(context: AuthContext, rawConversation: unknown, rawCursor: unknown) {
      const conversationId = id(rawConversation, "invalid_conversation_id");
      const cursor = rawCursor === undefined ? null : id(rawCursor, "invalid_cursor");
      return db.$transaction(async tx => {
        await requireCurrentSession(tx, context);
        await membership(tx, context, conversationId);
        const anchor = cursor ? await tx.groupCall.findFirst({ where: { id: cursor, conversationId }, select: { id: true } }) : undefined;
        if (cursor && !anchor) throw new HttpError(400, "invalid_cursor");
        const rows = await tx.groupCall.findMany({ where: { conversationId, NOT: { creatorId: { in:
          (await tx.userBlock.findMany({ where: { OR: [{ blockerId: context.user.id }, { blockedId: context.user.id }] } }))
            .map(row => row.blockerId === context.user.id ? row.blockedId : row.blockerId),
        } } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], ...(anchor ? { cursor: anchor, skip: 1 } : {}), take: 21 });
        const page = rows.slice(0, 20);
        return { calls: page.map(summary), nextCursor: rows.length > 20 ? page[19].id : null };
      });
    },
    join: (context: AuthContext, key: string) => admit(context, key, false),
    accept: (context: AuthContext, key: string) => admit(context, key, true),
    decline(context: AuthContext, key: string) {
      return access(context, key, async (tx, call, now) => {
        const value = await invitation(tx, call, context.user.id, now);
        if (value.state === "declined") return value;
        if (value.state !== "pending") throw new HttpError(409, "group_call_invitation_unavailable");
        await tx.groupCallInvite.update({ where: { groupCallId_userId: { groupCallId: call.id, userId: context.user.id } },
          data: { state: "declined" } });
        return { ...value, state: "declined" as const };
      });
    },
    async leave(context: AuthContext, key: string) {
      const result = await access(context, key, async (tx, call) => {
        const slot = await tx.groupCallParticipant.findUnique({ where: { groupCallId_userId: { groupCallId: call.id, userId: context.user.id } } });
        if (!slot || call.endedAt) return { call, slot: null };
        if (slot.deviceId !== context.deviceId || slot.sessionId !== context.sessionId) throw new HttpError(403, "group_call_device_denied");
        await tx.groupCallParticipant.update({ where: { id: slot.id }, data: { connection: "left", microphone: false, camera: false,
          screenShare: false, reconnectUntil: null } });
        return { call, slot };
      });
      if (result.slot) await provider.removeParticipant(result.call.roomName, result.slot.id);
      emit({ kind: "participants", call: result.call });
      return summary(result.call);
    },
    participants(context: AuthContext, key: string) {
      return access(context, key, async (tx, call) => (await tx.groupCallParticipant.findMany({ where: { groupCallId: call.id },
        orderBy: { userId: "asc" } })).map(participant));
    },
    async end(context: AuthContext, key: string, cancel: boolean) {
      const call = await access(context, key, async (tx, call, now, role) => {
        if (context.user.id !== call.creatorId && role === "member") throw new HttpError(403, "group_call_role_denied");
        if (cancel && !call.endedAt && await tx.groupCallParticipant.count({ where: { groupCallId: call.id } })) {
          throw new HttpError(409, "group_call_unavailable");
        }
        return retire(tx, call, now, cancel ? "canceled" : "ended");
      });
      emit({ kind: "updated", call });
      void cleanupNow();
      return summary(call);
    },
    async webhook(body: string, authorization: string) {
      const event = await provider.webhook(body, authorization);
      if (!event.room.startsWith("gc_") || !["room_started", "room_finished", "participant_joined", "participant_left",
        "participant_connection_aborted", "track_published", "track_unpublished"].includes(event.kind)) return;
      await db.$transaction(async tx => {
        const now = await clock(tx);
        const fresh = await tx.groupCallWebhook.createMany({ data: { id: event.id, createdAt: now }, skipDuplicates: true });
        if (fresh.count) await tx.groupCall.updateMany({ where: { roomName: event.room, providerDeletedAt: null, nextSyncAt: { gt: now } },
          data: { nextSyncAt: now } });
      });
    },
    cleanupNow,
    sweep() {
      sweepWork ??= (async () => {
        await cleanupNow();
        const now = new Date();
        const rows = await db.groupCall.findMany({ where: { endedAt: null, nextSyncAt: { lte: now } }, orderBy: { nextSyncAt: "asc" }, take: 10 });
        for (const call of rows) {
          try { await reconcileOne(call); }
          catch {
            await db.groupCall.updateMany({ where: { id: call.id, endedAt: null }, data: { nextSyncAt: new Date(Date.now() + retryMs) } });
            log("group_call.reconcile_failed");
          }
        }
        await db.$executeRaw`DELETE FROM group_call_webhooks WHERE id IN (SELECT id FROM group_call_webhooks
          WHERE created_at < clock_timestamp() - interval '1 day' ORDER BY created_at LIMIT 64)`;
      })().catch(() => log("group_call.maintenance_failed")).finally(() => { sweepWork = undefined; });
      return sweepWork;
    },
    async close() { await Promise.allSettled([sweepWork, reconcileWork, ...provisioning.values()]); },
  };
}

export type GroupCallService = ReturnType<typeof createGroupCallService>;
