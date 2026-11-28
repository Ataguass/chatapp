import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { PrismaClient } from "@prisma/client";
import { createPrivateMedia } from "../../src/infrastructure/private-upload.ts";
import { createMediaCleanup } from "../../src/infrastructure/media-cleanup.ts";

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const limits = { image: 16, video: 16, audio: 16, document: 16 };
function upload(body = Readable.from([png]), contentLength?: string) {
  return { body, contentLength, contentType: "image/png", fileName: "test.png" };
}

test("uploads reserve a concurrency slot and quota until metadata commits, and respect disk reserve", async t => {
  const path = await mkdtemp(join(tmpdir(), "chatapp-upload-test-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  let disk = 1_000n;
  let usage = 0n;
  const media = createPrivateMedia(path, limits, undefined, { concurrent: 1, quotaBytes: 16, reserveBytes: 400,
    usageBytes: async () => usage, availableBytes: async () => disk });
  const entered = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const first = media.withUpload("owner", upload(), async file => {
    entered.resolve(file.storageKey);
    await release.promise;
    usage += file.sizeBytes;
  });
  const key = await entered.promise;
  assert.equal(media.isPending(key), true);
  await assert.rejects(media.withUpload("peer", upload(), async () => {}), { code: "media_upload_busy" });
  release.resolve();
  await first;
  assert.equal(media.isPending(key), false);
  await assert.rejects(media.withUpload("owner", upload(), async () => {}), { code: "media_quota_exceeded" });
  disk = 407n;
  await assert.rejects(media.withUpload("peer", upload(undefined, "8"), async () => {}), { code: "media_storage_unavailable" });
  assert.deepEqual(await readdir(path), [key]);
});

test("oversized, interrupted and mismatched uploads release capacity and leave no partial file", async t => {
  const path = await mkdtemp(join(tmpdir(), "chatapp-upload-test-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  const media = createPrivateMedia(path, limits, undefined, { concurrent: 1, quotaBytes: 64, reserveBytes: 0,
    usageBytes: async () => 0n, availableBytes: async () => 500n });
  await assert.rejects(media.withUpload("owner", upload(Readable.from([png, Buffer.alloc(9)])), async () => {}),
    { code: "attachment_too_large" });
  const interrupted = Readable.from((async function* () { yield png; throw new Error("Upload interrupted"); })());
  await assert.rejects(media.withUpload("owner", upload(interrupted), async () => {}), /Upload interrupted/);
  await assert.rejects(media.withUpload("owner", upload(undefined, "9"), async () => {}), { code: "invalid_content_length" });
  assert.deepEqual(await readdir(path), []);
  await media.withUpload("owner", upload(), async file => media.discard(file.storageKey));
  assert.deepEqual(await readdir(path), []);
});

test("reconciliation keeps live files and deletes only old unreferenced files and partials", async t => {
  const path = await mkdtemp(join(tmpdir(), "chatapp-reconcile-test-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  const keys = Object.fromEntries(["attachment", "story", "pending", "orphan", "fresh", "partial", "directory"].map(name => [name, randomUUID()]));
  const part = `.${keys.partial}.part`;
  for (const name of [keys.attachment, keys.story, keys.pending, keys.orphan, part]) {
    await writeFile(join(path, name), png);
    await utimes(join(path, name), new Date(0), new Date(0));
  }
  await writeFile(join(path, keys.fresh), png);
  await mkdir(join(path, keys.directory));
  const tx = { $queryRaw: async () => [] };
  const db = {
    $queryRaw: async () => [{ now: new Date() }],
    $transaction: (work: (client: typeof tx) => unknown) => work(tx),
    pendingMediaDeletion: { findMany: async () => [] },
    attachment: { findMany: async () => [{ storageKey: keys.attachment }] },
    story: { findMany: async () => [{ storageKey: keys.story }] },
  } as unknown as PrismaClient;
  const task = createMediaCleanup(db, path, name => assert.fail(name), { isPending: key => key === keys.pending });
  try { await task.sweep(); } finally { await task.close(); }
  assert.deepEqual((await readdir(path)).sort(), [keys.attachment, keys.story, keys.pending, keys.fresh, keys.directory].sort());
});
