import { Prisma, PrismaClient } from "@prisma/client";
import type {
  ConversationReadCursorEvent,
  ConversationReadCursorView,
  DeliveryCursorEvent,
  MessageReactionEvent,
  MessageReactionSummary,
  MessageSyncPage,
  PublicMessage,
} from "@messaging/contracts";
import { HttpError, type AuthContext } from "../auth/service.ts";
import { lockedSession } from "../auth/account-lock.ts";
import { lockDirectPair } from "../conversations/access-lock.ts";
import type { PerformanceProfile } from "../../infrastructure/performance.ts";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maxMessageLength = 4000;
const replySelect = { id: true, senderId: true, content: true, deletedAt: true } as const;
const messageInclude = { replyTo: { select: replySelect }, attachment: { select: {
  id: true, fileName: true, contentType: true, category: true, sizeBytes: true,
} } } satisfies Prisma.MessageInclude;

function pageLimit(rawLimit: string | undefined) {
  if (rawLimit === undefined) return 50;
  if (!/^\d{1,3}$/.test(rawLimit)) throw new HttpError(400, "invalid_limit");
  const limit = Number(rawLimit);
  if (limit < 1 || limit > 100) throw new HttpError(400, "invalid_limit");
  return limit;
}

function validateContent(content: string) {
  if (!content.trim() || [...content].length > maxMessageLength) {
    throw new HttpError(400, "invalid_message_content");
  }
}

function messageView(message: {
  id: string;
  conversationId: string;
  position: bigint;
  senderId: string;
  clientMessageId: string;
  content: string;
  forwarded: boolean;
  type: "text" | "image" | "video" | "audio" | "document";
  attachmentId: string | null;
  attachment?: { id: string; fileName: string; contentType: string; category: "image" | "video" | "audio" | "document"; sizeBytes: bigint } | null;
  replyToMessageId: string | null;
  replyTo?: { id: string; senderId: string; content: string; deletedAt: Date | null } | null;
  createdAt: Date;
  editedAt: Date | null;
  deletedAt: Date | null;
}, reactions: MessageReactionSummary[] = []): PublicMessage {
  return {
    id: message.id,
    conversationId: message.conversationId,
    position: message.position.toString(),
    senderId: message.senderId,
    clientMessageId: message.clientMessageId,
    content: message.content,
    forwarded: message.forwarded,
    replyToMessageId: message.replyToMessageId,
    replyTo: message.replyTo ? {
      id: message.replyTo.id,
      senderId: message.replyTo.senderId,
      content: message.replyTo.content,
      deletedAt: message.replyTo.deletedAt?.toISOString() ?? null,
    } : null,
    reactions,
    type: message.type,
    attachment: message.attachment && !message.deletedAt ? {
      id: message.attachment.id,
      fileName: message.attachment.fileName,
      contentType: message.attachment.contentType,
      category: message.attachment.category,
      sizeBytes: Number(message.attachment.sizeBytes),
      downloadPath: `/v1/conversations/${message.conversationId}/attachments/${message.attachment.id}`,
    } : null,
    createdAt: message.createdAt.toISOString(),
    editedAt: message.editedAt?.toISOString() ?? null,
    deletedAt: message.deletedAt?.toISOString() ?? null,
  };
}

type DirectPair = { userOneId: string; userTwoId: string };

async function lockConversationAccess(tx: Prisma.TransactionClient, conversationId: string) {
  if (!uuidPattern.test(conversationId)) throw new HttpError(400, "invalid_conversation_id");
  const direct = await tx.directConversation.findUnique({ where: { conversationId },
    select: { userOneId: true, userTwoId: true } });
  if (direct) await lockDirectPair(tx, direct.userOneId, direct.userTwoId);
  return direct;
}

async function assertCanAccess(db: Prisma.TransactionClient, conversationId: string, userId: string) {
  if (!uuidPattern.test(conversationId)) throw new HttpError(400, "invalid_conversation_id");
  const membership = await db.conversationMember.findFirst({
    where: { conversationId, userId, leftAt: null },
    include: { conversation: { include: { direct: true } } },
  });
  if (!membership) throw new HttpError(403, "conversation_access_denied");

  if (membership.conversation.direct) await assertNotBlocked(db, membership.conversation.direct, userId);
  return membership;
}

async function assertNotBlocked(db: Prisma.TransactionClient, direct: DirectPair, userId: string) {
  const otherUserId = direct.userOneId === userId ? direct.userTwoId : direct.userOneId;
  const blocked = await db.userBlock.findFirst({ where: { OR: [
    { blockerId: userId, blockedId: otherUserId }, { blockerId: otherUserId, blockedId: userId },
  ] }, select: { blockerId: true } });
  if (blocked) throw new HttpError(403, "messaging_blocked");
}

async function activeDirectPeer(db: Prisma.TransactionClient, direct: DirectPair, userId: string) {
  const peerId = direct.userOneId === userId ? direct.userTwoId : direct.userOneId;
  const peer = await db.user.findUnique({ where: { id: peerId, deletedAt: null }, select: { id: true } });
  if (!peer) throw new HttpError(403, "conversation_closed");
  return peer.id;
}

async function assertCanSend(db: Prisma.TransactionClient, conversationId: string, userId: string) {
  const { conversation } = await assertCanAccess(db, conversationId, userId);
  if (conversation.direct) await activeDirectPeer(db, conversation.direct, userId);
}

async function reactionSummaries(db: Prisma.TransactionClient, conversationId: string, messageIds: string[], userId: string) {
  if (!messageIds.length) return new Map<string, MessageReactionSummary[]>();
  const summary = await db.$queryRaw<(MessageReactionSummary & { messageId: string })[]>`
    SELECT message_id AS "messageId", emoji, count(*)::int AS count, bool_or(user_id = ${userId}::uuid) AS "reactedByMe"
    FROM message_reactions WHERE conversation_id = ${conversationId}::uuid
      AND message_id IN (${Prisma.join(messageIds.map(id => Prisma.sql`${id}::uuid`))})
    GROUP BY message_id, emoji ORDER BY message_id, emoji`;
  const result = new Map<string, MessageReactionSummary[]>();
  for (const { messageId, ...reaction } of summary) {
    const reactions = result.get(messageId) ?? [];
    reactions.push(reaction);
    result.set(messageId, reactions);
  }
  return result;
}

async function visibleMessageViews(db: Prisma.TransactionClient, conversationId: string,
  rows: Prisma.MessageGetPayload<{ include: typeof messageInclude }>[], userId: string, knownVisible = false) {
  const ids = rows.flatMap(row => [knownVisible ? null : row.id, row.replyToMessageId].filter(id => id !== null));
  const [summaries, deletions] = await Promise.all([
    reactionSummaries(db, conversationId, rows.map(row => row.id), userId),
    ids.length ? db.messageDeletion.findMany({ where: { conversationId, userId, messageId: { in: ids } },
      select: { messageId: true } }) : [],
  ]);
  const hidden = new Set(deletions.map(row => row.messageId));
  return rows.flatMap(row => hidden.has(row.id) ? [] : [
    messageView(row.replyTo && hidden.has(row.replyTo.id) ? { ...row, replyTo: null } : row, summaries.get(row.id)),
  ]);
}

function validateEmoji(emoji: string) {
  if ([...emoji].length > 16 || !/[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(emoji) ||
      [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(emoji)].length !== 1) {
    throw new HttpError(400, "invalid_reaction");
  }
}

export function createMessageService(db: PrismaClient,
  enqueuePush?: (tx: Prisma.TransactionClient, message: { id: string; conversationId: string; senderId: string }) => Promise<unknown>,
  profile?: PerformanceProfile) {
  type MessageInput = { clientMessageId: string; content: string; replyToMessageId?: string | null; forwarded?: boolean };
  type StoredAttachment = Pick<Prisma.AttachmentUncheckedCreateInput,
    "storageKey" | "fileName" | "contentType" | "category" | "sizeBytes" | "sha256">;
  async function transaction<T>(kind: "access" | "fanout", work: (tx: Prisma.TransactionClient) => Promise<T>) {
    if (!profile) return db.$transaction(work);
    const started = performance.now();
    try {
      return await db.$transaction(async tx => {
        const entered = performance.now();
        profile.record(`${kind}.transaction_begin`, entered - started);
        try { return await work(tx); }
        finally { profile.record(`${kind}.transaction_body`, performance.now() - entered); }
      });
    } finally { profile.record(`${kind}.transaction_total`, performance.now() - started); }
  }

  async function withAccess<T>(conversationId: string, userId: string, context: AuthContext | undefined,
    work: (tx: Prisma.TransactionClient, direct: DirectPair | null) => Promise<T>, updateMember = false) {
    return transaction("access", async tx => {
      const authStarted = profile && performance.now();
      if (!uuidPattern.test(conversationId)) throw new HttpError(400, "invalid_conversation_id");
      const mode = updateMember ? Prisma.sql`FOR NO KEY UPDATE OF member` : Prisma.sql`FOR SHARE OF member`;
      let expiresAt: number | undefined;
      if (context) {
        if (context.user.id !== userId) throw new HttpError(401, "unauthorized");
        // A group needs account, session and membership locks. Direct chats still acquire
        // their pair lock before checking membership and both directions of blocking.
        const [access] = await tx.$queryRaw<{ expiresAt: Date | null; group_chat: boolean; member: boolean }[]>`
          ${lockedSession(context)}, group_chat AS MATERIALIZED (
            SELECT id FROM conversations WHERE id = ${conversationId}::uuid AND type = 'group'
          ), locked_member AS MATERIALIZED (
            SELECT member.user_id FROM conversation_members member JOIN group_chat ON group_chat.id = member.conversation_id
            CROSS JOIN locked_session WHERE member.user_id = ${userId}::uuid AND member.left_at IS NULL ${mode}
          ), membership_result AS MATERIALIZED (
            SELECT EXISTS (SELECT 1 FROM locked_member) AS member
          ) SELECT (SELECT expires_at FROM locked_session WHERE expires_at > clock_timestamp()) AS "expiresAt",
            EXISTS (SELECT 1 FROM group_chat) AS group_chat, membership_result.member FROM membership_result`;
        if (!access.expiresAt) throw new HttpError(401, "unauthorized");
        expiresAt = Math.min(access.expiresAt.getTime(), context.accessExpiresAt);
        if (expiresAt <= Date.now()) throw new HttpError(401, "unauthorized");
        if (access.group_chat) {
          if (!access.member) throw new HttpError(403, "conversation_access_denied");
          if (authStarted !== undefined) profile!.record("access.authorization", performance.now() - authStarted);
          return work(tx, null);
        }
      }
      const direct = await lockConversationAccess(tx, conversationId);
      const member = await tx.$queryRaw<{ id: string }[]>`SELECT user_id AS id FROM conversation_members member
        WHERE conversation_id = ${conversationId}::uuid AND user_id = ${userId}::uuid AND left_at IS NULL ${mode}`;
      if (!member.length) throw new HttpError(403, "conversation_access_denied");
      if (direct) await assertNotBlocked(tx, direct, userId);
      if (expiresAt !== undefined) {
        const remaining = expiresAt - Date.now();
        if (remaining <= 0) throw new HttpError(401, "unauthorized");
        if (remaining < 5_000) {
          const [{ expired }] = await tx.$queryRaw<{ expired: boolean }[]>`
            SELECT ${new Date(expiresAt)}::timestamptz <= clock_timestamp() AS expired`;
          if (expired) throw new HttpError(401, "unauthorized");
        }
      }
      if (authStarted !== undefined) profile!.record("access.authorization", performance.now() - authStarted);
      return work(tx, direct);
    });
  }

  async function send(conversationId: string, senderId: string, input: MessageInput, file?: StoredAttachment, context?: AuthContext) {
    if (!uuidPattern.test(input.clientMessageId)) throw new HttpError(400, "invalid_client_message_id");
    if (file) {
      if ([...input.content].length > maxMessageLength) throw new HttpError(400, "invalid_message_content");
    } else validateContent(input.content);
    const replyToMessageId = input.replyToMessageId ?? null;
    if (replyToMessageId !== null && !uuidPattern.test(replyToMessageId)) throw new HttpError(400, "invalid_reply_target");
    const where = { conversationId_senderId_clientMessageId: { conversationId, senderId, clientMessageId: input.clientMessageId } };
    try {
      return await withAccess(conversationId, senderId, context, async (tx, direct) => {
        if (direct) await activeDirectPeer(tx, direct, senderId);
        const existing = await tx.message.findUnique({ where, include: messageInclude });
        if (existing) {
          const [message] = await visibleMessageViews(tx, conversationId, [existing], senderId);
          if (!message) throw new HttpError(409, "message_hidden");
          return { message, created: false };
        }
        if (replyToMessageId && !await tx.message.findFirst({ where: { id: replyToMessageId, conversationId,
          deletions: { none: { userId: senderId } } },
          select: { id: true } })) throw new HttpError(404, "reply_target_not_found");
        const attachment = file ? await tx.attachment.create({
          data: { ...file, conversationId, uploadedBy: senderId }, select: { id: true },
        }) : null;
        const message = await tx.message.create({ data: {
          conversationId, senderId, clientMessageId: input.clientMessageId, content: input.content, replyToMessageId,
          type: file?.category ?? "text", attachmentId: attachment?.id, forwarded: input.forwarded,
        }, include: messageInclude });
        await enqueuePush?.(tx, message);
        return { message: messageView(message), created: true };
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
      return withAccess(conversationId, senderId, context, async tx => {
        const message = await tx.message.findUnique({ where, include: messageInclude });
        if (!message) throw error;
        const [visible] = await visibleMessageViews(tx, conversationId, [message], senderId);
        if (!visible) throw new HttpError(409, "message_hidden");
        return { message: visible, created: false };
      });
    }
  }

  return {
    send,
    withAccess,
    async withRecipients(conversationId: string, accessTokenHashes: string[], deliver: (allowed: Set<string>) => void) {
      if (!accessTokenHashes.length) return;
      const hashes = Prisma.join(accessTokenHashes.map(hash => Prisma.sql`${hash}::char(64)`));
      await transaction("fanout", async tx => {
        const started = profile && performance.now();
        await lockConversationAccess(tx, conversationId);
        const rows = await tx.$queryRaw<{ hash: string }[]>`SELECT session.access_token_hash AS hash
          FROM user_sessions session JOIN conversation_members member ON member.user_id = session.user_id
          LEFT JOIN direct_conversations direct ON direct.conversation_id = member.conversation_id
          WHERE member.conversation_id = ${conversationId}::uuid AND member.left_at IS NULL
            AND session.access_token_hash IN (${hashes})
            AND session.revoked_at IS NULL AND session.expires_at > clock_timestamp()
            AND session.access_expires_at > clock_timestamp()
            AND (direct.conversation_id IS NULL OR NOT EXISTS (
              SELECT 1 FROM user_blocks block WHERE
                (block.blocker_id = direct.user_one_id AND block.blocked_id = direct.user_two_id) OR
                (block.blocker_id = direct.user_two_id AND block.blocked_id = direct.user_one_id)
            ))
          ORDER BY member.user_id, session.id FOR SHARE OF member, session`;
        const authorized = profile && performance.now();
        deliver(new Set(rows.map(row => row.hash)));
        if (started !== undefined && authorized !== undefined) {
          profile!.record("fanout.authorization", authorized - started);
          profile!.record("fanout.emit", performance.now() - authorized);
        }
      });
    },
    async authorize(conversationId: string, userId: string) {
      await assertCanAccess(db, conversationId, userId);
    },
    async authorizeSend(conversationId: string, userId: string) {
      await assertCanSend(db, conversationId, userId);
    },

    async settings(conversationId: string, userId: string, pushMuted?: boolean, context?: AuthContext) {
      if (pushMuted === undefined) return { pushMuted: (await assertCanAccess(db, conversationId, userId)).pushMuted };
      return withAccess(conversationId, userId, context, async tx => {
        await tx.conversationMember.update({ where: { conversationId_userId: { conversationId, userId } }, data: { pushMuted } });
        return { pushMuted };
      }, true);
    },

    async callPeer(conversationId: string, userId: string) {
      const { conversation } = await assertCanAccess(db, conversationId, userId);
      if (conversation.kind !== "direct" || !conversation.direct) throw new HttpError(400, "direct_calls_only");
      return activeDirectPeer(db, conversation.direct, userId);
    },

    async forwardSource(conversationId: string, userId: string, messageId: string) {
      if (!uuidPattern.test(messageId)) throw new HttpError(400, "invalid_message_id");
      return db.$transaction(async tx => {
        await assertCanAccess(tx, conversationId, userId);
        const source = await tx.message.findFirst({
          where: { id: messageId, conversationId, deletedAt: null, deletions: { none: { userId } } },
          select: { content: true, attachmentId: true },
        });
        if (!source) throw new HttpError(404, "message_not_found");
        return source;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    },

    async history(conversationId: string, userId: string, before: string | undefined, rawLimit: string | undefined, context?: AuthContext) {
      const limit = pageLimit(rawLimit);

      return withAccess(conversationId, userId, context, async tx => {
        let boundary: { position: bigint } | null = null;
        if (before !== undefined) {
          if (!uuidPattern.test(before)) throw new HttpError(400, "invalid_cursor");
          boundary = await tx.message.findFirst({
            where: { id: before, conversationId },
            select: { position: true },
          });
          if (!boundary) throw new HttpError(400, "invalid_cursor");
        }

        const where: Prisma.MessageWhereInput = { conversationId, deletions: { none: { userId } } };
        if (boundary) where.position = { lt: boundary.position };
        const rows = await tx.message.findMany({
          where,
          include: messageInclude,
          orderBy: { position: "desc" },
          take: limit + 1,
        });
        const hasMore = rows.length > limit;
        const page = rows.slice(0, limit);
        const nextCursor = hasMore && page.length ? page[page.length - 1].id : null;
        page.reverse();
        return { messages: await visibleMessageViews(tx, conversationId, page, userId, true), nextCursor };
      });
    },

    async sync(conversationId: string, userId: string, after: string | undefined, rawLimit: string | undefined): Promise<MessageSyncPage> {
      const limit = pageLimit(rawLimit);
      if (after !== undefined && !/^(0|[1-9]\d{0,18})$/.test(after)) throw new HttpError(400, "invalid_cursor");
      const cursor = after === undefined ? null : BigInt(after);
      return db.$transaction(async tx => {
        await assertCanAccess(tx, conversationId, userId);
        const state = await tx.conversationSyncState.findUnique({ where: { conversationId } });
        const latest = state?.revision ?? 0n;
        if (cursor === null) return { cursor: latest.toString(), hasMore: false, messages: [], removedMessageIds: [] };
        if (cursor > latest) throw new HttpError(400, "invalid_cursor");
        const [shared, personal] = await Promise.all([
          tx.conversationMessageChange.findMany({
            where: { conversationId, revision: { gt: cursor } }, orderBy: { revision: "asc" }, take: limit + 1,
          }),
          tx.messageDeletion.findMany({
            where: { conversationId, userId, revision: { gt: cursor } }, orderBy: { revision: "asc" }, take: limit + 1,
          }),
        ]);
        const changes = [...shared, ...personal].sort((one, two) => one.revision < two.revision ? -1 : 1);
        const hasMore = changes.length > limit;
        const page = changes.slice(0, limit);
        const ids = [...new Set(page.map(change => change.messageId))];
        const rows = await tx.message.findMany({ where: { conversationId, id: { in: ids } }, include: messageInclude });
        const byId = new Map((await visibleMessageViews(tx, conversationId, rows, userId)).map(message => [message.id, message]));
        return {
          cursor: (hasMore ? page[page.length - 1].revision : latest).toString(),
          hasMore,
          messages: ids.flatMap(id => byId.has(id) ? [byId.get(id)!] : []),
          removedMessageIds: ids.filter(id => !byId.has(id)),
        };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    },

    async hide(conversationId: string, userId: string, messageIds: string[], context?: AuthContext) {
      if (!messageIds.length || messageIds.length > 100 || messageIds.some(id => !uuidPattern.test(id))) {
        throw new HttpError(400, "invalid_message_ids");
      }
      const ids = [...new Set(messageIds.map(id => id.toLowerCase()))].sort();
      return withAccess(conversationId, userId, context, async tx => {
        const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM messages WHERE conversation_id = ${conversationId}::uuid
          AND id IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))}) ORDER BY id FOR KEY SHARE`;
        if (locked.length !== ids.length) throw new HttpError(404, "message_not_found");
        const existing = await tx.messageDeletion.findMany({ where: { conversationId, userId, messageId: { in: ids } },
          select: { messageId: true } });
        const hidden = new Set(existing.map(row => row.messageId));
        const additions = ids.filter(id => !hidden.has(id));
        if (additions.length) {
          const count = BigInt(additions.length);
          const [state] = await tx.$queryRaw<{ revision: bigint }[]>`INSERT INTO conversation_sync_state (conversation_id, revision)
            VALUES (${conversationId}::uuid, ${count}) ON CONFLICT (conversation_id) DO UPDATE
            SET revision = conversation_sync_state.revision + EXCLUDED.revision RETURNING revision`;
          await tx.messageDeletion.createMany({ data: additions.map((messageId, index) => ({
            conversationId, userId, messageId, revision: state.revision - count + BigInt(index + 1),
          })), skipDuplicates: true });
        }
        return ids;
      });
    },

    async edit(conversationId: string, userId: string, messageId: string, content: string, context?: AuthContext) {
      if (!uuidPattern.test(messageId)) throw new HttpError(400, "invalid_message_id");
      validateContent(content);
      return withAccess(conversationId, userId, context, async tx => {
        const current = await tx.message.findFirst({
          where: { id: messageId, conversationId }, include: { replyTo: { select: replySelect }, attachment: { select: {
            id: true, fileName: true, contentType: true, category: true, sizeBytes: true,
          } } },
        });
        if (!current) throw new HttpError(404, "message_not_found");
        if (current.senderId !== userId) throw new HttpError(403, "message_edit_forbidden");
        if (current.deletedAt) throw new HttpError(409, "message_deleted");
        const updated = await tx.message.updateMany({
          where: { id: messageId, conversationId, senderId: userId, deletedAt: null },
          data: { content, editedAt: new Date() },
        });
        if (updated.count !== 1) throw new HttpError(409, "message_changed");
        const message = await tx.message.findUniqueOrThrow({
          where: { id: messageId }, include: { replyTo: { select: replySelect }, attachment: { select: {
            id: true, fileName: true, contentType: true, category: true, sizeBytes: true,
          } } },
        });
        const summaries = await reactionSummaries(tx, conversationId, [messageId], userId);
        return messageView(message, summaries.get(messageId) ?? []);
      });
    },

    async remove(conversationId: string, userId: string, messageId: string, context?: AuthContext) {
      if (!uuidPattern.test(messageId)) throw new HttpError(400, "invalid_message_id");
      return withAccess(conversationId, userId, context, async tx => {
        const current = await tx.message.findFirst({
          where: { id: messageId, conversationId }, include: { replyTo: { select: replySelect }, attachment: { select: {
            id: true, fileName: true, contentType: true, category: true, sizeBytes: true,
          } } },
        });
        if (!current) throw new HttpError(404, "message_not_found");
        if (current.senderId !== userId) throw new HttpError(403, "message_delete_forbidden");
        if (current.deletedAt) return { message: messageView(current), changed: false };
        const deletedAt = new Date();
        const attachment = await tx.attachment.findFirst({
          where: { message: { id: messageId, conversationId } }, select: { id: true, storageKey: true },
        });
        const deleted = await tx.message.updateMany({
          where: { id: messageId, conversationId, senderId: userId, deletedAt: null },
          data: { content: "", deletedAt, attachmentId: null },
        });
        if (deleted.count !== 1) throw new HttpError(409, "message_changed");
        await tx.messageReaction.deleteMany({ where: { conversationId, messageId } });
        if (attachment) {
          await tx.attachment.delete({ where: { id: attachment.id } });
          await tx.pendingMediaDeletion.create({ data: { storageKey: attachment.storageKey } });
        }
        const message = await tx.message.findUniqueOrThrow({
          where: { id: messageId }, include: { replyTo: { select: replySelect }, attachment: { select: {
            id: true, fileName: true, contentType: true, category: true, sizeBytes: true,
          } } },
        });
        return { message: messageView(message), changed: true };
      });
    },

    async setReaction(conversationId: string, userId: string, messageId: string, emoji: string, active: boolean, context?: AuthContext) {
      if (!uuidPattern.test(messageId)) throw new HttpError(400, "invalid_message_id");
      validateEmoji(emoji);
      return withAccess(conversationId, userId, context, async tx => {
        const message = await tx.$queryRaw<{ id: string }[]>`SELECT message.id FROM messages message
          WHERE message.id = ${messageId}::uuid AND message.conversation_id = ${conversationId}::uuid
            AND message.deleted_at IS NULL AND NOT EXISTS (
              SELECT 1 FROM message_deletions hidden WHERE hidden.message_id = message.id AND hidden.user_id = ${userId}::uuid
            ) FOR UPDATE`;
        if (!message.length) throw new HttpError(404, "message_not_found");
        const changed = active
          ? (await tx.messageReaction.createMany({
            data: { conversationId, messageId, userId, emoji }, skipDuplicates: true,
          })).count === 1
          : (await tx.messageReaction.deleteMany({
            where: { conversationId, messageId, userId, emoji },
          })).count === 1;
        const count = await tx.messageReaction.count({ where: { conversationId, messageId, emoji } });
        const event: MessageReactionEvent = { conversationId, messageId, userId, emoji, active, count };
        return { ...event, changed };
      });
    },

    async reactions(conversationId: string, userId: string, messageId: string) {
      await assertCanAccess(db, conversationId, userId);
      if (!uuidPattern.test(messageId)) throw new HttpError(400, "invalid_message_id");
      const message = await db.message.findFirst({ where: { id: messageId, conversationId, deletions: { none: { userId } } },
        select: { id: true } });
      if (!message) throw new HttpError(404, "message_not_found");
      const summaries = await reactionSummaries(db, conversationId, [messageId], userId);
      return summaries.get(messageId) ?? [];
    },

    async markRead(conversationId: string, userId: string, messageId: string, context?: AuthContext) {
      if (!uuidPattern.test(messageId)) throw new HttpError(400, "invalid_message_id");
      return withAccess(conversationId, userId, context, async tx => {
        const target = await tx.message.findFirst({
          where: { id: messageId, conversationId },
          select: { id: true, createdAt: true, position: true },
        });
        if (!target) throw new HttpError(404, "message_not_found");

        const advancedRows = await tx.$queryRaw<Array<{
          conversationId: string;
          userId: string;
          lastReadMessageId: string;
          readAt: Date;
        }>>`INSERT INTO conversation_read_cursors
          (conversation_id, user_id, last_read_message_id, last_read_message_created_at, last_read_message_position, read_at)
        VALUES (${conversationId}::uuid, ${userId}::uuid, ${target.id}::uuid, ${target.createdAt}, ${target.position}, CURRENT_TIMESTAMP)
        ON CONFLICT (conversation_id, user_id) DO UPDATE
        SET last_read_message_id = EXCLUDED.last_read_message_id,
            last_read_message_created_at = EXCLUDED.last_read_message_created_at,
            last_read_message_position = EXCLUDED.last_read_message_position,
            read_at = CURRENT_TIMESTAMP
        WHERE EXCLUDED.last_read_message_position > conversation_read_cursors.last_read_message_position
        RETURNING conversation_id AS "conversationId", user_id AS "userId",
                  last_read_message_id AS "lastReadMessageId", read_at AS "readAt"`;
        const cursor = advancedRows[0] ?? await tx.conversationReadCursor.findUnique({
          where: { conversationId_userId: { conversationId, userId } },
          select: { conversationId: true, userId: true, lastReadMessageId: true, readAt: true },
        });
        if (!cursor) throw new HttpError(409, "read_cursor_unavailable");
        const event: ConversationReadCursorEvent = {
          conversationId: cursor.conversationId,
          userId: cursor.userId,
          lastReadMessageId: cursor.lastReadMessageId,
          readAt: cursor.readAt.toISOString(),
        };
        return { ...event, advanced: advancedRows.length === 1 };
      });
    },

    async readCursors(conversationId: string, userId: string): Promise<ConversationReadCursorView[]> {
      await assertCanAccess(db, conversationId, userId);
      const members = await db.conversationMember.findMany({
        where: { conversationId, leftAt: null },
        select: {
          userId: true,
          readCursor: { select: { lastReadMessageId: true, readAt: true } },
        },
        orderBy: { joinedAt: "asc" },
      });
      return members.map(member => ({
        userId: member.userId,
        lastReadMessageId: member.readCursor?.lastReadMessageId ?? null,
        readAt: member.readCursor?.readAt.toISOString() ?? null,
      }));
    },

    async markDelivered(conversationId: string, userId: string, messageId: string, context?: AuthContext): Promise<DeliveryCursorEvent & { advanced: boolean }> {
      if (!uuidPattern.test(messageId)) throw new HttpError(400, "invalid_message_id");
      return withAccess(conversationId, userId, context, async tx => {
        const target = await tx.message.findFirst({ where: { id: messageId, conversationId },
          select: { id: true, position: true } });
        if (!target) throw new HttpError(404, "message_not_found");
        const advanced = await tx.$queryRaw<{ messageId: string; position: bigint; deliveredAt: Date }[]>
          `INSERT INTO conversation_delivery_cursors (conversation_id, user_id, message_id, position)
            VALUES (${conversationId}::uuid, ${userId}::uuid, ${target.id}::uuid, ${target.position})
            ON CONFLICT (conversation_id, user_id) DO UPDATE
            SET message_id = EXCLUDED.message_id, position = EXCLUDED.position, delivered_at = CURRENT_TIMESTAMP
            WHERE EXCLUDED.position > conversation_delivery_cursors.position
            RETURNING message_id AS "messageId", position, delivered_at AS "deliveredAt"`;
        const cursor = advanced[0] ?? await tx.conversationDeliveryCursor.findUnique({
          where: { conversationId_userId: { conversationId, userId } },
        });
        if (!cursor) throw new HttpError(409, "delivery_cursor_unavailable");
        return { conversationId, userId, lastDeliveredMessageId: cursor.messageId,
          lastDeliveredPosition: cursor.position.toString(), deliveredAt: cursor.deliveredAt.toISOString(),
          advanced: advanced.length > 0 };
      });
    },

    async deliveryCursors(conversationId: string, userId: string) {
      await assertCanAccess(db, conversationId, userId);
      const members = await db.conversationMember.findMany({ where: { conversationId, leftAt: null },
        select: { userId: true, deliveryCursor: true, readCursor: true } });
      return members.map(member => {
        const { readCursor: read, deliveryCursor: delivery } = member;
        if (read && (!delivery || read.lastReadMessagePosition > delivery.position)) {
          return { userId: member.userId, lastDeliveredMessageId: read.lastReadMessageId,
            lastDeliveredPosition: read.lastReadMessagePosition.toString(), deliveredAt: read.readAt.toISOString() };
        }
        return { userId: member.userId, lastDeliveredMessageId: delivery?.messageId ?? null,
          lastDeliveredPosition: delivery?.position.toString() ?? null, deliveredAt: delivery?.deliveredAt.toISOString() ?? null };
      });
    },
  };
}

export type MessageService = ReturnType<typeof createMessageService>;
