import type { PrismaClient } from "@prisma/client";
import type { Logger } from "../../infrastructure/log.ts";

export function createSessionCleanup(db: PrismaClient, log: Logger) {
  let running: Promise<void> | undefined;
  function sweep() {
    running ??= (async () => {
      const sessions = await db.$executeRaw`WITH expired AS (
        SELECT id FROM user_sessions WHERE expires_at <= CURRENT_TIMESTAMP
        ORDER BY expires_at, id LIMIT 100 FOR UPDATE SKIP LOCKED
      ) DELETE FROM user_sessions USING expired WHERE user_sessions.id = expired.id`;
      const devices = await db.$executeRaw`WITH unused AS (
        SELECT device.id FROM user_devices device WHERE device.last_seen_at <= CURRENT_TIMESTAMP - interval '30 days'
          AND NOT EXISTS (SELECT 1 FROM user_sessions session WHERE session.device_id = device.id)
        ORDER BY device.last_seen_at, device.id LIMIT 100 FOR UPDATE OF device SKIP LOCKED
      ) DELETE FROM user_devices device USING unused WHERE device.id = unused.id`;
      if (sessions || devices) log("sessions.cleanup", { count: sessions + devices });
    })().catch(() => log("sessions.cleanup_failed")).finally(() => { running = undefined; });
    return running;
  }
  const interval = setInterval(() => void sweep(), 60_000);
  interval.unref();
  return { sweep, async close() { clearInterval(interval); await running; } };
}
