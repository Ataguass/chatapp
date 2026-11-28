import type { Prisma, PrismaClient } from "@prisma/client";

// Use PostgreSQL time for every story operation and include all previously observed deadlines.
export async function storyTime(client: Prisma.TransactionClient) {
  const [{ now }] = await client.$queryRaw<{ now: Date }[]>`
    SELECT GREATEST(clock_timestamp(), expired_through) AS now
    FROM story_expiry_floor WHERE singleton`;
  return now;
}

export async function observeStoryExpirations(db: PrismaClient) {
  // The expires_at index finds the latest elapsed deadline. The singleton is updated
  // only when a new deadline passes, before a reader can report that story as expired.
  const [{ now }] = await db.$queryRaw<{ now: Date }[]>`
    WITH sample AS MATERIALIZED (
      SELECT GREATEST(clock_timestamp(), expired_through) AS now
      FROM story_expiry_floor WHERE singleton
    ), deadline AS (
      SELECT expires_at FROM stories WHERE expires_at <= (SELECT now FROM sample)
      ORDER BY expires_at DESC LIMIT 1
    ), advanced AS (
      UPDATE story_expiry_floor SET expired_through = deadline.expires_at FROM deadline
      WHERE singleton AND expired_through < deadline.expires_at
    )
    SELECT now FROM sample`;
  return now;
}

// Preserve the exact deadline observed by a transaction that had to roll back,
// even when the database clock falls before this separate write.
export async function recordStoryExpiry(db: PrismaClient, deadline: Date) {
  await db.$executeRaw`
    UPDATE story_expiry_floor SET expired_through = ${deadline}
    WHERE singleton AND expired_through < ${deadline}`;
}
