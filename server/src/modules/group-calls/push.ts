import { randomUUID } from "node:crypto";
import type { GroupCall, Prisma, PrismaClient } from "@prisma/client";
import type { Logger } from "../../infrastructure/log.ts";
import type { NotificationService, PushResult } from "../notifications/service.ts";

export function enqueueGroupCallPush(tx: Prisma.TransactionClient, call: GroupCall, users: string[], expiresAt: Date) {
  return tx.$executeRaw`INSERT INTO group_call_push_jobs (group_call_id, push_token_id, expires_at)
    SELECT ${call.id}::uuid, token.id, ${expiresAt} FROM push_tokens token
      JOIN group_call_invites invite ON invite.group_call_id = ${call.id}::uuid AND invite.user_id = token.user_id
      JOIN users u ON u.id = token.user_id AND u.deleted_at IS NULL AND u.push_enabled
      JOIN conversation_members m ON m.user_id = token.user_id AND m.conversation_id = ${call.conversationId}::uuid
    WHERE token.user_id = ANY(${users}::uuid[]) AND m.left_at IS NULL AND NOT m.push_muted
      AND EXISTS (SELECT 1 FROM user_sessions s WHERE s.device_id = token.device_id AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp())
    ON CONFLICT DO NOTHING`;
}

type Job = { groupCallId: string; pushTokenId: string; attempts: number; expiresAt: Date };

export function createGroupCallPushWorker(db: PrismaClient, send: NotificationService["send"],
  online: (userId: string, deviceId: string) => boolean, log: Logger) {
  const stop = new AbortController();
  let running: Promise<void> | undefined;

  async function dispatch(job: Job, leaseId: string) {
    const where = { groupCallId: job.groupCallId, pushTokenId: job.pushTokenId, leaseId };
    const [target] = await db.$queryRaw<{ token: string; deviceId: string; userId: string; updatedAt: Date }[]>`
      SELECT token.token, token.device_id AS "deviceId", token.user_id AS "userId", token.updated_at AS "updatedAt"
      FROM group_call_push_jobs job JOIN group_calls g ON g.id = job.group_call_id
      JOIN push_tokens token ON token.id = job.push_token_id
      JOIN group_call_invites invite ON invite.group_call_id = g.id AND invite.user_id = token.user_id
      JOIN users u ON u.id = token.user_id AND u.deleted_at IS NULL AND u.push_enabled
      JOIN conversation_members m ON m.user_id = token.user_id AND m.conversation_id = g.conversation_id
      WHERE (job.group_call_id, job.push_token_id, job.lease_id) = (${job.groupCallId}::uuid, ${job.pushTokenId}::uuid, ${leaseId}::uuid)
        AND job.expires_at > clock_timestamp() AND g.state = 'active' AND g.expires_at > clock_timestamp()
        AND invite.state = 'pending' AND invite.expires_at > clock_timestamp() AND m.left_at IS NULL AND NOT m.push_muted
        AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id = token.user_id AND b.blocked_id = g.creator_id)
          OR (b.blocker_id = g.creator_id AND b.blocked_id = token.user_id))
        AND EXISTS (SELECT 1 FROM user_sessions s WHERE s.device_id = token.device_id AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp())`;
    if (!target || online(target.userId, target.deviceId)) { await db.groupCallPushJob.deleteMany({ where }); return; }
    let result: PushResult;
    try { result = await send(target.token, { type: "group_call_incoming", callId: job.groupCallId }, stop.signal, job.expiresAt.getTime()); }
    catch { result = { status: "retry", delayMs: 3000 }; }
    if (result.status === "invalid") await db.pushToken.deleteMany({ where: { id: job.pushTokenId, userId: target.userId, updatedAt: target.updatedAt } });
    if (result.status === "retry" || result.status === "credential") {
      const availableAt = new Date(Date.now() + Math.max(result.delayMs, 3000 * 2 ** Math.min(job.attempts - 1, 5)) + Math.floor(Math.random() * 1000));
      if (availableAt < job.expiresAt) { await db.groupCallPushJob.updateMany({ where, data: { leaseId: null, availableAt } }); return; }
    }
    await db.groupCallPushJob.deleteMany({ where });
  }

  function sweep() {
    if (stop.signal.aborted || running) return running;
    running = (async () => {
      await db.$executeRaw`DELETE FROM group_call_push_jobs j USING (SELECT group_call_id, push_token_id FROM group_call_push_jobs
        WHERE expires_at <= clock_timestamp() ORDER BY expires_at LIMIT 32 FOR UPDATE SKIP LOCKED) expired
        WHERE (j.group_call_id, j.push_token_id) = (expired.group_call_id, expired.push_token_id)`;
      const leaseId = randomUUID();
      const jobs = await db.$queryRaw<Job[]>`WITH due AS (SELECT group_call_id, push_token_id FROM group_call_push_jobs
        WHERE available_at <= clock_timestamp() AND expires_at > clock_timestamp() ORDER BY available_at, group_call_id, push_token_id
        LIMIT 8 FOR UPDATE SKIP LOCKED)
        UPDATE group_call_push_jobs j SET lease_id = ${leaseId}::uuid, available_at = clock_timestamp() + interval '25 seconds', attempts = attempts + 1
        FROM due WHERE (j.group_call_id, j.push_token_id) = (due.group_call_id, due.push_token_id)
        RETURNING j.group_call_id AS "groupCallId", j.push_token_id AS "pushTokenId", j.expires_at AS "expiresAt", j.attempts`;
      if ((await Promise.allSettled(jobs.map(job => dispatch(job, leaseId)))).some(result => result.status === "rejected")) log("group_call.push_job_failed");
    })().catch(() => log("group_call.push_worker_failed")).finally(() => { running = undefined; });
    return running;
  }

  const timer = setInterval(() => void sweep(), 1000);
  timer.unref();
  return { sweep, async close() { clearInterval(timer); stop.abort(); await running; } };
}
