import type { PrismaClient } from "@prisma/client";
import type { Logger } from "../../infrastructure/log.ts";

const batchSize = 100;

export function createGoogleAuthCleanup(db: PrismaClient, log: Logger) {
  let running: Promise<void> | undefined;
  function sweep() {
    if (running) return running;
    running = (async () => {
      await db.$transaction(async tx => {
        await tx.$executeRaw`
          WITH expired AS (
            SELECT grant_hash FROM google_auth_grants WHERE expires_at <= CURRENT_TIMESTAMP
            ORDER BY expires_at LIMIT ${batchSize} FOR UPDATE SKIP LOCKED
          )
          DELETE FROM google_auth_grants AS grants USING expired
          WHERE grants.grant_hash = expired.grant_hash`;
        await tx.$executeRaw`
          WITH expired AS (
            SELECT event_hash FROM google_auth_events WHERE expires_at <= CURRENT_TIMESTAMP
            ORDER BY expires_at LIMIT ${batchSize} FOR UPDATE SKIP LOCKED
          )
          DELETE FROM google_auth_events AS events USING expired
          WHERE events.event_hash = expired.event_hash`;
      }, { maxWait: 1_000, timeout: 5_000 });
    })().catch(() => log("auth.google_cleanup_failed")).finally(() => { running = undefined; });
    return running;
  }
  const timer = setInterval(() => void sweep(), 60_000);
  timer.unref();
  return { sweep, async close() { clearInterval(timer); await running; } };
}
