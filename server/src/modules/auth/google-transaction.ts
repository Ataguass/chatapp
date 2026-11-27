import { Prisma, type PrismaClient } from "@prisma/client";
import { HttpError } from "./service.ts";

export type RecordGoogleExpiry = (expiresAt: Date) => void;
type TransactionOptions = { isolationLevel?: Prisma.TransactionIsolationLevel; timeout?: number };

export async function googleTransaction<T>(db: PrismaClient, invalid: "invalid_google_proof" | "invalid_google_grant",
  work: (tx: Prisma.TransactionClient, recordExpiry: RecordGoogleExpiry) => Promise<T>, options?: TransactionOptions) {
  let expiresAt: Date | undefined;
  try {
    return await db.$transaction(async tx => {
      // Release blocked statements before Prisma's default five-second transaction budget.
      await tx.$executeRaw`SET LOCAL lock_timeout = '4s'`;
      return work(tx, expiry => { expiresAt = expiry; });
    }, options);
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) ||
        !((error.code === "P2010" && error.meta?.code === "55P03") || error.code === "P2028")) throw error;
    if (expiresAt) {
      if (expiresAt <= new Date()) throw new HttpError(401, invalid);
      // This query runs after rollback, so it cannot authorize or consume a credential.
      const rows = await db.$queryRaw<{ expired: boolean }[]>`
        SELECT ${expiresAt}::timestamptz <= clock_timestamp() AS expired`.catch(() => []);
      if (rows[0]?.expired) throw new HttpError(401, invalid);
    }
    throw new HttpError(503, "auth_temporarily_unavailable");
  }
}
