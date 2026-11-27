import { Prisma } from "@prisma/client";
import { HttpError, type AuthContext } from "./service.ts";

export function lockedSession(context: AuthContext) {
  // Materialization keeps the account lock ahead of the session lock, including when reused in a larger statement.
  return Prisma.sql`WITH locked_account AS MATERIALIZED (
    SELECT id FROM users WHERE id = ${context.user.id}::uuid AND deleted_at IS NULL FOR KEY SHARE
  ), locked_session AS MATERIALIZED (
    SELECT session.id, LEAST(session.expires_at, session.access_expires_at) AS expires_at
    FROM locked_account account JOIN user_sessions session ON session.user_id = account.id
    WHERE session.id = ${context.sessionId}::uuid AND session.device_id = ${context.deviceId}::uuid
      AND session.access_token_hash = ${context.accessTokenHash}::char(64) AND session.revoked_at IS NULL
      AND session.expires_at > clock_timestamp() AND session.access_expires_at > clock_timestamp() FOR SHARE OF session
  )`;
}

export async function requireCurrentSession(tx: Prisma.TransactionClient, context: AuthContext) {
  const [session] = await tx.$queryRaw<{ expiresAt: Date }[]>`${lockedSession(context)}
    SELECT expires_at AS "expiresAt" FROM locked_session WHERE expires_at > clock_timestamp()`;
  if (!session || Math.min(session.expiresAt.getTime(), context.accessExpiresAt) <= Date.now()) throw new HttpError(401, "unauthorized");
}

export async function lockActiveAccount(tx: Prisma.TransactionClient, userId: string) {
  const rows = await tx.$queryRaw<Array<{ passwordHash: string | null }>>`
    SELECT password_hash AS "passwordHash" FROM users
    WHERE id = ${userId}::uuid AND deleted_at IS NULL FOR UPDATE`;
  return rows[0] ?? null;
}

export async function markAccountChanged(tx: Prisma.TransactionClient, userId: string) {
  // Advance the locked row version so a concurrent serializable deletion retries with a fresh snapshot.
  await tx.$executeRaw`UPDATE users SET password_hash = password_hash WHERE id = ${userId}::uuid`;
}

export function findActiveSession(tx: Prisma.TransactionClient, context: AuthContext) {
  const now = new Date();
  return tx.userSession.findFirst({ where: {
    id: context.sessionId, userId: context.user.id, deviceId: context.deviceId,
    revokedAt: null, accessExpiresAt: { gt: now }, expiresAt: { gt: now },
  }, select: { id: true } });
}
