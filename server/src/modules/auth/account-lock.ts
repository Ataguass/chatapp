import type { Prisma } from "@prisma/client";
import { HttpError, type AuthContext } from "./service.ts";

export async function requireCurrentSession(tx: Prisma.TransactionClient, context: AuthContext) {
  // Acquire locks in the same order as account-wide revocation, before any conversation locks.
  const accounts = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users
    WHERE id = ${context.user.id}::uuid AND deleted_at IS NULL FOR KEY SHARE`;
  const sessions = accounts.length && await tx.$queryRaw<{ id: string }[]>`SELECT id FROM user_sessions
    WHERE id = ${context.sessionId}::uuid AND user_id = ${context.user.id}::uuid
      AND device_id = ${context.deviceId}::uuid AND access_token_hash = ${context.accessTokenHash}
      AND revoked_at IS NULL AND expires_at > clock_timestamp() AND access_expires_at > clock_timestamp()
    FOR SHARE`;
  if (!sessions || !sessions.length || context.accessExpiresAt <= Date.now()) throw new HttpError(401, "unauthorized");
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
