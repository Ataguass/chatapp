import type { Prisma } from "@prisma/client";

export async function lockDirectPair(tx: Prisma.TransactionClient, one: string, two: string, exclusive = false) {
  const pair = [one.toLowerCase(), two.toLowerCase()].sort().join(":");
  if (exclusive) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${pair}, 7311))`;
  else await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${pair}, 7311))`;
}
