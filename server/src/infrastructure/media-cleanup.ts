import type { Dir } from "node:fs";
import { lstat, opendir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { PrismaClient } from "@prisma/client";
import { observeStoryExpirations } from "../modules/stories/expiry.ts";
import type { Logger } from "./log.ts";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function createMediaCleanup(db: PrismaClient, storagePath: string, log: Logger,
  orphans?: { isPending: (key: string) => boolean; minAgeMs?: number }) {
  let running: Promise<void> | undefined;
  let directory: Dir | undefined;

  async function reconcileOrphans() {
    if (!orphans) return;
    try {
      directory ??= await opendir(storagePath);
      const cutoff = Date.now() - (orphans.minAgeMs ?? 60 * 60_000);
      const candidates: { path: string; key: string; partial: boolean }[] = [];
      for (let count = 0; count < 100; count++) {
        const entry = await directory.read();
        if (!entry) {
          await directory.close();
          directory = undefined;
          break;
        }
        const partial = entry.name.startsWith(".") && entry.name.endsWith(".part");
        const key = partial ? entry.name.slice(1, -5) : entry.name;
        if (!entry.isFile() || !uuid.test(key) || orphans.isPending(key)) continue;
        const path = join(storagePath, entry.name);
        const file = await lstat(path).catch(error => {
          if (error?.code === "ENOENT") return null;
          throw error;
        });
        if (file?.isFile() && file.mtimeMs < cutoff) candidates.push({ path, key, partial });
      }
      const keys = candidates.filter(item => !item.partial).map(item => item.key);
      const [attachments, stories] = keys.length ? await Promise.all([
        db.attachment.findMany({ where: { storageKey: { in: keys } }, select: { storageKey: true } }),
        db.story.findMany({ where: { storageKey: { in: keys } }, select: { storageKey: true } }),
      ]) : [[], []];
      const retained = new Set([...attachments, ...stories].map(row => row.storageKey));
      for (const { path, key, partial } of candidates) {
        if (!orphans.isPending(key) && (partial || !retained.has(key))) await rm(path, { force: true });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") log("media.reconcile_failed");
    }
  }
  function sweep() {
    if (running) return running;
    running = (async () => {
      const storyCutoff = await observeStoryExpirations(db);
      await db.$transaction(async tx => {
        const expired = await tx.$queryRaw<{ id: string; storageKey: string | null }[]>
          `SELECT id, storage_key AS "storageKey" FROM stories
            WHERE expires_at <= ${storyCutoff}
            ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED`;
        if (!expired.length) return;
        await tx.story.deleteMany({ where: { id: { in: expired.map(row => row.id) } } });
        const files = expired.flatMap(row => row.storageKey ? [{ storageKey: row.storageKey }] : []);
        if (files.length) await tx.pendingMediaDeletion.createMany({ data: files, skipDuplicates: true });
      });
      const rows = await db.pendingMediaDeletion.findMany({ where: { nextAttemptAt: { lte: new Date() } },
        orderBy: { nextAttemptAt: "asc" }, take: 25 });
      for (const row of rows) {
        if (!uuid.test(row.storageKey)) {
          log("media.cleanup_invalid_key");
          await db.pendingMediaDeletion.deleteMany({ where: { storageKey: row.storageKey } });
          continue;
        }
        try {
          await rm(join(storagePath, row.storageKey), { force: true });
          await db.pendingMediaDeletion.deleteMany({ where: { storageKey: row.storageKey } });
        } catch {
          log("media.cleanup_retry");
          await db.pendingMediaDeletion.updateMany({ where: { storageKey: row.storageKey },
            data: { nextAttemptAt: new Date(Date.now() + 5 * 60_000) } });
        }
      }
      await reconcileOrphans();
    })().catch(() => log("media.cleanup_failed")).finally(() => { running = undefined; });
    return running;
  }
  const timer = setInterval(() => void sweep(), 30_000);
  timer.unref();
  return { sweep, async close() { clearInterval(timer); await running; await directory?.close(); } };
}
