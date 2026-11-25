import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { readConnection } from "../src/config/settings.ts";

const path = process.env.MEDIA_STORAGE_PATH;
const keyPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Media = { id: string; storageKey: string | null; sha256: string | null; sizeBytes: bigint | null };

async function verifyBatch(load: (after?: string) => Promise<Media[]>) {
  let after: string | undefined;
  let count = 0;
  for (;;) {
    const rows = await load(after);
    for (const row of rows) {
      if (!path || !row.storageKey || !keyPattern.test(row.storageKey) || row.sizeBytes === null || !row.sha256) {
        throw new Error("Invalid restored media metadata");
      }
      const file = join(path, row.storageKey);
      const info = await lstat(file, { bigint: true });
      if (!info.isFile() || info.size !== row.sizeBytes) throw new Error("Restored media file size mismatch");
      const digest = createHash("sha256");
      for await (const chunk of createReadStream(file)) digest.update(chunk);
      if (digest.digest("hex") !== row.sha256) throw new Error("Restored media hash mismatch");
      count++;
    }
    if (rows.length < 100) return count;
    after = rows[rows.length - 1].id;
  }
}

const db = new PrismaClient({ datasourceUrl: readConnection(process.env, "DATABASE_URL") });
try {
  const select = { id: true, storageKey: true, sha256: true, sizeBytes: true } as const;
  const attachments = await verifyBatch(after => db.attachment.findMany({
    where: after ? { id: { gt: after } } : {}, orderBy: { id: "asc" }, take: 100, select,
  }));
  const stories = await verifyBatch(after => db.story.findMany({
    where: { storageKey: { not: null }, ...(after ? { id: { gt: after } } : {}) }, orderBy: { id: "asc" }, take: 100, select,
  }));
  console.log(`Verified ${attachments + stories} restored media references`);
} catch {
  console.error("Restored media verification failed. The restore target remains unavailable.");
  process.exitCode = 1;
} finally { await db.$disconnect(); }
