import { PrismaClient } from "@prisma/client";
import { Redis } from "ioredis";
import { readdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "./log.ts";
import { createReadiness } from "./readiness.ts";
import type { settings } from "../config/settings.ts";
import type { PerformanceProfile } from "./performance.ts";

export function openServices(config: ReturnType<typeof settings>, log: Logger, profile?: PerformanceProfile) {
  const migrations = readdirSync(new URL("../../prisma/migrations/", import.meta.url), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => entry.name);
  if (!migrations.length) throw new Error("Missing release migration metadata");
  const db = new PrismaClient({ datasourceUrl: config.databaseUrl,
    log: profile ? [{ emit: "event", level: "query" }] : [] });
  if (profile) db.$on("query", event => profile.query(event.query, event.duration));
  const redis = new Redis(config.redisUrl, {
    connectTimeout: config.deadline, commandTimeout: config.deadline, enableOfflineQueue: false,
    maxRetriesPerRequest: 1, retryStrategy: attempt => Math.min(250 * attempt, 4000),
  });
  // Report availability transitions through readiness. Raw client errors can contain secrets.
  redis.on("error", () => {});
  const health = createReadiness({
    postgresql: async () => {
      const restorePending = await stat(join(config.mediaStoragePath, ".restore-in-progress")).then(() => true, error => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
      if (restorePending) throw new Error("Media restoration in progress");
      const rows = await db.$queryRaw<{ migration_name: string; finished_at: Date | null }[]>`
        SELECT migration_name, finished_at FROM public._prisma_migrations WHERE rolled_back_at IS NULL`;
      const applied = new Set(rows.filter(row => row.finished_at).map(row => row.migration_name));
      if (rows.some(row => !row.finished_at) || migrations.some(name => !applied.has(name))) {
        throw new Error("Database migrations are incomplete");
      }
      if (config.enforceRuntimeRole) {
        const [role] = await db.$queryRaw<{ safe: boolean }[]>`SELECT
          NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
          AND NOT has_schema_privilege(current_user, 'public', 'CREATE')
          AND NOT has_table_privilege(current_user, 'public._prisma_migrations', 'INSERT, UPDATE, DELETE, TRUNCATE') AS safe
          FROM pg_roles WHERE rolname = current_user`;
        if (!role?.safe) throw new Error("Database runtime role is privileged");
      }
      const [storyExpiry] = await db.$queryRaw<{ singleton: boolean }[]>`
        SELECT singleton FROM story_expiry_floor WHERE singleton`;
      if (!storyExpiry) throw new Error("Story expiry state is missing");
      await db.$queryRaw`SELECT messages.position, users.deleted_at, users.push_enabled, conversation_members.push_muted
        FROM users, messages, conversation_members, account_recovery_codes,
        pending_media_deletions, conversation_sync_state, conversation_message_changes,
        stories, story_privacy, story_views, conversation_delivery_cursors, message_push_jobs, direct_calls, message_deletions,
        moderation_reports, media_policies, google_identities, google_auth_events, google_auth_grants,
        call_push_jobs, group_calls, group_call_participants, group_call_invites, group_call_webhooks, group_call_push_jobs LIMIT 0`;
    },
    redis: async () => { if (await redis.ping() !== "PONG") throw new Error("Redis probe failed"); },
  }, config.deadline, (dependency, ok) => log(ok ? "dependency.ready" : "dependency.unavailable", { dependency }));
  return { ...health, db, redis, async close() { redis.disconnect(); await db.$disconnect(); } };
}
