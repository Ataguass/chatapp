import { randomUUID } from "node:crypto";
import type { CallPushKind, DirectCall, Prisma, PrismaClient } from "@prisma/client";
import type { Logger } from "../../infrastructure/log.ts";
import type { NotificationService, PushResult } from "../notifications/service.ts";

const missedLifetimeMs = 10 * 60_000;
type Job = { callId: string; pushTokenId: string; kind: CallPushKind; attempts: number; expiresAt: Date };

export function enqueueCallPush(tx: Prisma.TransactionClient, call: DirectCall, kind: CallPushKind) {
  const expires = kind === "incoming_call" ? call.expiresAt : call.endedAt && new Date(call.endedAt.getTime() + missedLifetimeMs);
  if (!expires) return;
  return tx.$executeRaw`INSERT INTO call_push_jobs (call_id, push_token_id, kind, expires_at)
    SELECT ${call.id}::uuid, token.id, ${kind}::call_push_kind, ${expires}
    FROM push_tokens token JOIN users recipient ON recipient.id = token.user_id
    JOIN conversation_members member ON member.user_id = recipient.id
    WHERE recipient.id = ${call.recipientId}::uuid AND recipient.deleted_at IS NULL AND recipient.push_enabled
      AND member.conversation_id = ${call.conversationId}::uuid AND member.left_at IS NULL AND NOT member.push_muted
      AND EXISTS (SELECT 1 FROM user_sessions session WHERE session.device_id = token.device_id
        AND session.revoked_at IS NULL AND session.expires_at > clock_timestamp())
    ON CONFLICT DO NOTHING`;
}

export function createCallPushWorker(db: PrismaClient, send: NotificationService["send"],
  online: (userId: string, deviceId: string) => boolean, log: Logger) {
  const stop = new AbortController();
  let running: Promise<void> | undefined;

  async function dispatch(job: Job, leaseId: string) {
    const where = { callId: job.callId, pushTokenId: job.pushTokenId, kind: job.kind, leaseId };
    const [target] = await db.$queryRaw<{ token: string; deviceId: string; recipientId: string; updatedAt: Date }[]>`
      SELECT token.token, token.device_id AS "deviceId", call.recipient_id AS "recipientId", token.updated_at AS "updatedAt"
      FROM call_push_jobs job JOIN direct_calls call ON call.id = job.call_id
      JOIN push_tokens token ON token.id = job.push_token_id AND token.user_id = call.recipient_id
      JOIN users recipient ON recipient.id = call.recipient_id AND recipient.deleted_at IS NULL AND recipient.push_enabled
      JOIN users caller ON caller.id = call.caller_id AND caller.deleted_at IS NULL
      JOIN conversation_members member ON member.conversation_id = call.conversation_id AND member.user_id = call.recipient_id
      JOIN conversation_members author ON author.conversation_id = call.conversation_id AND author.user_id = call.caller_id
      WHERE job.call_id = ${job.callId}::uuid AND job.push_token_id = ${job.pushTokenId}::uuid
        AND job.kind = ${job.kind}::call_push_kind AND job.lease_id = ${leaseId}::uuid
        AND job.expires_at > clock_timestamp() AND member.left_at IS NULL AND author.left_at IS NULL AND NOT member.push_muted
        AND ((job.kind = 'incoming_call' AND call.state = 'ringing' AND call.ended_at IS NULL AND call.expires_at > clock_timestamp()
            AND EXISTS (SELECT 1 FROM user_sessions session WHERE session.id = call.caller_session_id
              AND session.revoked_at IS NULL AND session.expires_at > clock_timestamp()))
          OR (job.kind = 'missed_call' AND call.state IN ('missed', 'expired')))
        AND NOT EXISTS (SELECT 1 FROM user_blocks block WHERE
          (block.blocker_id = call.caller_id AND block.blocked_id = call.recipient_id) OR
          (block.blocker_id = call.recipient_id AND block.blocked_id = call.caller_id))
        AND EXISTS (SELECT 1 FROM user_sessions session WHERE session.device_id = token.device_id
          AND session.revoked_at IS NULL AND session.expires_at > clock_timestamp())`;
    if (!target || (job.kind === "incoming_call" && online(target.recipientId, target.deviceId))) {
      await db.callPushJob.deleteMany({ where });
      return;
    }
    let result: PushResult;
    try { result = await send(target.token, { type: job.kind, callId: job.callId }, stop.signal, job.expiresAt.getTime()); }
    catch { result = { status: "retry", delayMs: 3_000 }; }
    if (result.status === "invalid") {
      await db.pushToken.deleteMany({ where: { id: job.pushTokenId, userId: target.recipientId, updatedAt: target.updatedAt } });
    }
    if (result.status === "retry" || result.status === "credential") {
      const delay = Math.max(result.delayMs, 3_000 * 2 ** Math.min(5, job.attempts - 1));
      const availableAt = new Date(Date.now() + delay + Math.floor(Math.random() * 1_000));
      if (availableAt < job.expiresAt) {
        await db.callPushJob.updateMany({ where, data: { availableAt, leaseId: null } });
        return;
      }
    }
    await db.callPushJob.deleteMany({ where });
  }

  function sweep() {
    if (running || stop.signal.aborted) return running;
    running = (async () => {
      await db.$executeRaw`DELETE FROM call_push_jobs job USING (
        SELECT call_id, push_token_id, kind FROM call_push_jobs WHERE expires_at <= clock_timestamp()
        ORDER BY expires_at LIMIT 32 FOR UPDATE SKIP LOCKED
      ) expired WHERE (job.call_id, job.push_token_id, job.kind) = (expired.call_id, expired.push_token_id, expired.kind)`;
      const leaseId = randomUUID();
      const jobs = await db.$queryRaw<Job[]>`WITH ready AS (
        SELECT call_id, push_token_id, kind FROM call_push_jobs WHERE available_at <= clock_timestamp()
          AND expires_at > clock_timestamp() ORDER BY available_at, call_id, push_token_id LIMIT 8 FOR UPDATE SKIP LOCKED
      ) UPDATE call_push_jobs job SET lease_id = ${leaseId}::uuid, available_at = clock_timestamp() + interval '25 seconds', attempts = attempts + 1
        FROM ready WHERE (job.call_id, job.push_token_id, job.kind) = (ready.call_id, ready.push_token_id, ready.kind)
        RETURNING job.call_id AS "callId", job.push_token_id AS "pushTokenId", job.kind, job.attempts, job.expires_at AS "expiresAt"`;
      const results = await Promise.allSettled(jobs.map(job => dispatch(job, leaseId)));
      if (results.some(result => result.status === "rejected")) log("call.push_job_failed");
    })().catch(() => log("call.push_worker_failed")).finally(() => { running = undefined; });
    return running;
  }

  const timer = setInterval(() => void sweep(), 1_000);
  timer.unref();
  return { sweep, async close() { clearInterval(timer); stop.abort(); await running; } };
}
