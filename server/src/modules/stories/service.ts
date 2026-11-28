import { Prisma, type PrismaClient } from "@prisma/client";
import type { PublicStory, StoryPrivacy } from "@messaging/contracts";
import type { PrivateMedia, StoredMedia, UploadBody } from "../../infrastructure/private-upload.ts";
import type { Logger } from "../../infrastructure/log.ts";
import { lockActiveAccount } from "../auth/account-lock.ts";
import { HttpError } from "../auth/service.ts";
import { observeStoryExpirations, recordStoryExpiry, storyTime } from "./expiry.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const storyLifetimeMs = 24 * 60 * 60 * 1000;
const authorSelect = { id: true, username: true, displayName: true, avatarUrl: true } as const;

function visibleStories(viewerId: string): Prisma.StoryWhereInput {
  const recentParticipant = { leftAt: null, messages: { some: { deletedAt: null } } };
  const connection = { AND: [
    { members: { some: { ...recentParticipant, userId: viewerId } } },
    { members: { some: { ...recentParticipant, userId: { not: viewerId } } } },
  ] };
  const connected: Prisma.UserWhereInput = { OR: [
    { directFirst: { some: { userTwoId: viewerId, conversation: connection } } },
    { directSecond: { some: { userOneId: viewerId, conversation: connection } } },
  ] };
  return {
    owner: {
      deletedAt: null,
      blocks: { none: { blockedId: viewerId } },
      blockedBy: { none: { blockerId: viewerId } },
      OR: [
        { id: viewerId },
        { storyPrivacy: { is: { visibility: "everyone" } } },
        { storyPrivacy: { is: { visibility: "selected", audience: { some: { userId: viewerId } } } } },
        { AND: [connected, { OR: [
          { storyPrivacy: { is: null } },
          { storyPrivacy: { is: { visibility: "connections" } } },
          { storyPrivacy: { is: { visibility: "excluded", audience: { none: { userId: viewerId } } } } },
        ] }] },
      ],
    },
  };
}

function storyInclude(viewerId: string) {
  return { owner: { select: authorSelect }, views: { where: { viewerId }, select: { viewerId: true } } } as const;
}

type StoryRow = Prisma.StoryGetPayload<{ include: ReturnType<typeof storyInclude> }>;

function view(row: StoryRow): PublicStory {
  return {
    id: row.id, author: row.owner, type: row.kind, text: row.text, viewed: row.views.length > 0,
    createdAt: row.createdAt.toISOString(), expiresAt: row.expiresAt.toISOString(),
    media: row.contentType && row.sizeBytes !== null ? {
      contentType: row.contentType, sizeBytes: Number(row.sizeBytes), downloadPath: `/v1/stories/${row.id}/media`,
    } : null,
  };
}

function requireStoryId(id: string) {
  if (!uuid.test(id)) throw new HttpError(400, "invalid_story_id");
}

class ExpiredStory extends HttpError {
  readonly deadline: Date;

  constructor(deadline: Date, publishing = false) {
    super(publishing ? 409 : 404, publishing ? "story_expired" : "story_not_found");
    this.deadline = deadline;
  }
}

export function createStoryService(db: PrismaClient, media: PrivateMedia, log: Logger = () => {}) {
  async function isExpired(story: { expiresAt: Date }) {
    return story.expiresAt <= await observeStoryExpirations(db);
  }

  return {
    async publish(userId: string, clientId: string, text: string, upload?: UploadBody) {
      if (!uuid.test(clientId)) throw new HttpError(400, "invalid_story_client_id");
      const caption = text.trim();
      if ([...caption].length > 1000 || (!upload && !caption)) throw new HttpError(400, "invalid_story_text");
      const key = { userId_clientId: { userId, clientId } };
      const prior = await db.story.findUnique({ where: key, include: storyInclude(userId) });
      if (prior) {
        if (await isExpired(prior)) throw new HttpError(409, "story_expired");
        return { story: view(prior), created: false };
      }
      const publish = async (file?: StoredMedia) => {
        try {
          const result = await db.$transaction(async tx => {
            if (!await lockActiveAccount(tx, userId)) throw new HttpError(401, "unauthorized");
            const same = await tx.story.findUnique({ where: key, include: storyInclude(userId) });
            if (same) {
              if (same.expiresAt <= await storyTime(tx)) throw new ExpiredStory(same.expiresAt, true);
              return { story: view(same), created: false };
            }
            const createdAt = await storyTime(tx);
            const row = await tx.story.create({ data: {
              userId, clientId, text: caption, kind: file ? file.category === "image" ? "image" : "video" : "text",
              createdAt, expiresAt: new Date(createdAt.getTime() + storyLifetimeMs),
              storageKey: file?.storageKey, fileName: file?.fileName, contentType: file?.contentType,
              sizeBytes: file?.sizeBytes, sha256: file?.sha256,
            }, include: storyInclude(userId) });
            return { story: view(row), created: true };
          });
          if (file && !result.created) await media.discard(file.storageKey);
          return result;
        } catch (error) {
          if (file) {
            const retained = await db.story.findUnique({ where: { storageKey: file.storageKey }, select: { id: true } })
              .catch(() => undefined);
            if (retained === null) await media.discard(file.storageKey);
          }
          if (error instanceof ExpiredStory) await recordStoryExpiry(db, error.deadline);
          throw error;
        }
      };
      return upload ? media.withUpload(userId, upload, publish, ["image", "video"]) : publish();
    },

    async feed(viewerId: string, cursor?: string) {
      const where = visibleStories(viewerId);
      if (cursor !== undefined) {
        const match = /^(\d{13})_([\da-f-]{36})$/i.exec(cursor);
        if (!match || !uuid.test(match[2])) throw new HttpError(400, "invalid_cursor");
        const createdAt = new Date(Number(match[1]));
        where.OR = [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: match[2] } }];
      }
      where.expiresAt = { gt: await observeStoryExpirations(db) };
      const rows = await db.story.findMany({ where, include: storyInclude(viewerId),
        orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 51 });
      const page = rows.slice(0, 50);
      const last = page.at(-1);
      // Use the last scanned row for pagination even if a story expires during this read.
      const now = page.length ? await observeStoryExpirations(db) : null;
      return { stories: now !== null ? page.filter(row => row.expiresAt > now).map(view) : [],
        nextCursor: rows.length > 50 && last ? `${last.createdAt.getTime()}_${last.id}` : null };
    },

    async get(id: string, viewerId: string) {
      requireStoryId(id);
      const row = await db.story.findFirst({ where: { ...visibleStories(viewerId), id }, include: storyInclude(viewerId) });
      if (!row || await isExpired(row)) throw new HttpError(404, "story_not_found");
      return view(row);
    },

    async open(id: string, viewerId: string) {
      requireStoryId(id);
      const row = await db.story.findFirst({ where: { ...visibleStories(viewerId), id } });
      if (!row || !row.storageKey || !row.fileName || !row.contentType || row.sizeBytes === null || await isExpired(row)) {
        throw new HttpError(404, "story_media_not_found");
      }
      return media.describe({ storageKey: row.storageKey, fileName: row.fileName,
        contentType: row.contentType, sizeBytes: row.sizeBytes });
    },

    async markViewed(id: string, viewerId: string) {
      requireStoryId(id);
      try {
        await db.$transaction(async tx => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
          if (!await lockActiveAccount(tx, viewerId)) throw new HttpError(401, "unauthorized");
          const row = await tx.story.findFirst({ where: { ...visibleStories(viewerId), id },
            select: { userId: true, expiresAt: true } });
          if (!row) throw new HttpError(404, "story_not_found");
          if (row.expiresAt <= await storyTime(tx)) throw new ExpiredStory(row.expiresAt);
          if (viewerId === row.userId) return;
          // Use the SQLSTATE of the bounded write to distinguish contention from a removed story.
          await tx.$executeRaw`INSERT INTO story_views (story_id, viewer_id) VALUES (${id}::uuid, ${viewerId}::uuid)
            ON CONFLICT (story_id, viewer_id) DO NOTHING`;
          // The unique index can wait on another transaction. Roll back a view that crossed expiry.
          if (row.expiresAt <= await storyTime(tx)) throw new ExpiredStory(row.expiresAt);
        });
      } catch (error) {
        if (error instanceof ExpiredStory) await recordStoryExpiry(db, error.deadline);
        if (error instanceof Prisma.PrismaClientKnownRequestError) {
          const sqlState = error.code === "P2010" ? error.meta?.code : undefined;
          if (sqlState === "23503") throw new HttpError(404, "story_not_found");
          const reason = sqlState === "55P03" ? "postgres_lock_timeout" :
            error.code === "P2028" ? "prisma_transaction_timeout" : error.code === "P2034" ? "prisma_write_conflict" : null;
          if (reason) {
            log("story.view_retryable", { reason, prismaCode: error.code });
            throw new HttpError(503, "temporarily_unavailable");
          }
        }
        throw error;
      }
    },

    async viewers(id: string, userId: string, cursor?: string) {
      requireStoryId(id);
      if (cursor !== undefined && !uuid.test(cursor)) throw new HttpError(400, "invalid_cursor");
      const row = await db.story.findFirst({ where: { id, userId }, select: {
        expiresAt: true,
        views: { where: { viewer: { deletedAt: null }, viewerId: cursor ? { gt: cursor } : undefined },
          orderBy: { viewerId: "asc" }, take: 101, select: { viewer: { select: authorSelect }, viewedAt: true } },
      } });
      if (!row || await isExpired(row)) throw new HttpError(404, "story_not_found");
      const page = row.views.slice(0, 100);
      return { viewers: page.map(entry => ({ user: entry.viewer, viewedAt: entry.viewedAt.toISOString() })),
        nextCursor: row.views.length > 100 ? page[99].viewer.id : null };
    },

    async remove(id: string, userId: string) {
      requireStoryId(id);
      await db.$transaction(async tx => {
        const row = await tx.story.findFirst({ where: { id, userId }, select: { storageKey: true } });
        if (!row) throw new HttpError(404, "story_not_found");
        const removed = await tx.story.deleteMany({ where: { id, userId } });
        if (removed.count && row.storageKey) {
          await tx.pendingMediaDeletion.createMany({ data: { storageKey: row.storageKey }, skipDuplicates: true });
        }
      });
    },

    async privacy(userId: string): Promise<StoryPrivacy> {
      const row = await db.storyPrivacy.findUnique({ where: { userId }, include: { audience: {
        select: { userId: true }, orderBy: { userId: "asc" },
      } } });
      return { visibility: row?.visibility ?? "connections", userIds: row?.audience.map(member => member.userId) ?? [] };
    },

    async setPrivacy(userId: string, input: StoryPrivacy) {
      const userIds = [...new Set(input.userIds.map(id => id.toLowerCase()))].sort();
      if (userIds.length > 500 || userIds.some(id => !uuid.test(id) || id === userId) ||
          (userIds.length && (input.visibility === "connections" || input.visibility === "everyone"))) {
        throw new HttpError(400, "invalid_story_audience");
      }
      await db.$transaction(async tx => {
        if (!await lockActiveAccount(tx, userId)) throw new HttpError(401, "unauthorized");
        const found = await tx.user.count({ where: { id: { in: userIds }, deletedAt: null } });
        if (found !== userIds.length) throw new HttpError(400, "invalid_story_audience");
        await tx.storyPrivacy.upsert({ where: { userId },
          create: { userId, visibility: input.visibility }, update: { visibility: input.visibility } });
        await tx.storyAudience.deleteMany({ where: { ownerId: userId } });
        if (userIds.length) await tx.storyAudience.createMany({ data: userIds.map(id => ({ ownerId: userId, userId: id })) });
      });
      return { visibility: input.visibility, userIds };
    },
  };
}

export type StoryService = ReturnType<typeof createStoryService>;
