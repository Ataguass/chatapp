import type { PrismaClient } from "@prisma/client";
import type { DirectCallRecord } from "@messaging/contracts";
import { HttpError } from "../auth/service.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function view(row: Omit<DirectCallRecord, "startedAt" | "acceptedAt" | "endedAt"> &
  { startedAt: Date; acceptedAt: Date | null; endedAt: Date | null }): DirectCallRecord {
  const { id, conversationId, callerId, recipientId, kind, startedAt, acceptedAt, endedAt, endReason } = row;
  return { id, conversationId, callerId, recipientId, kind, startedAt: startedAt.toISOString(),
    acceptedAt: acceptedAt?.toISOString() ?? null, endedAt: endedAt?.toISOString() ?? null, endReason };
}

export function createCallHistory(db: PrismaClient) {
  let recovery: Promise<unknown> | undefined;
  function recover() {
    // The single API replica gates new direct calls on this one-time recovery.
    recovery ??= db.$executeRaw`UPDATE direct_calls SET state = 'failed', end_reason = 'interrupted',
      ended_at = GREATEST(clock_timestamp(), started_at, accepted_at)
      WHERE ended_at IS NULL AND (expires_at IS NULL OR accepted_at IS NOT NULL)`.catch(error => {
      recovery = undefined;
      throw error;
    });
    return recovery;
  }

  return {
    recover,

    async list(userId: string, cursor?: string) {
      let boundary: { OR: [{ startedAt: { lt: Date } }, { startedAt: Date; id: { lt: string } }] } | undefined;
      if (cursor !== undefined) {
        const match = /^(\d{13})_([\da-f-]{36})$/i.exec(cursor);
        if (!match || !uuid.test(match[2])) throw new HttpError(400, "invalid_cursor");
        const startedAt = new Date(Number(match[1]));
        boundary = { OR: [{ startedAt: { lt: startedAt } }, { startedAt, id: { lt: match[2] } }] };
      }
      await recover();
      const rows = await db.directCall.findMany({ where: {
        OR: [{ callerId: userId }, { recipientId: userId }], ...(boundary ? { AND: [boundary] } : {}),
      }, orderBy: [{ startedAt: "desc" }, { id: "desc" }], take: 51 });
      const page = rows.slice(0, 50);
      const last = page.at(-1);
      return { calls: page.map(view), nextCursor: rows.length > 50 && last ? `${last.startedAt.getTime()}_${last.id}` : null };
    },

    async get(id: string, userId: string) {
      if (!uuid.test(id)) throw new HttpError(400, "invalid_call_id");
      await recover();
      const row = await db.directCall.findFirst({ where: { id, OR: [{ callerId: userId }, { recipientId: userId }] } });
      if (!row) throw new HttpError(404, "call_not_found");
      return view(row);
    },
  };
}

export type CallHistory = ReturnType<typeof createCallHistory>;
