import type { Prisma } from "@prisma/client";
import type { AuthContext } from "./service.ts";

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
