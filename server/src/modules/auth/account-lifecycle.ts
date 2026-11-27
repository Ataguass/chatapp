import { createHash, randomBytes } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { findActiveSession, lockActiveAccount, markAccountChanged } from "./account-lock.ts";
import { googleTransaction, type RecordGoogleExpiry } from "./google-transaction.ts";
import { hashPassword } from "./passwords.ts";
import { confirmCurrentPassword, HttpError, validatePassword, type AuthContext } from "./service.ts";

function codeHash(code: string) {
  return createHash("sha256").update(code).digest("hex");
}

function freshRecoveryCode() {
  return randomBytes(16).toString("hex");
}

export async function lockAuthenticatedAccount(tx: Prisma.TransactionClient, context: AuthContext, passwordHash?: string) {
  const user = await lockActiveAccount(tx, context.user.id);
  if (!user || (passwordHash !== undefined && user.passwordHash !== passwordHash) || !await findActiveSession(tx, context)) {
    throw new HttpError(401, "unauthorized");
  }
  return user;
}

type GoogleIdentityKey = { projectId: string; subject: string };
export type GoogleAccountAction = "recovery_codes" | "delete_account";
export type AccountConfirmation = string | {
  googleProof: string;
  consumeGoogleProof: (
    tx: Prisma.TransactionClient, context: AuthContext, action: GoogleAccountAction, googleProof: string, recordExpiry: RecordGoogleExpiry,
  ) => Promise<void>;
};

async function prepareAccountConfirmation(
  db: PrismaClient, context: AuthContext, confirmation: AccountConfirmation, action: GoogleAccountAction,
) {
  const passwordHash = typeof confirmation === "string" ? await confirmCurrentPassword(db, context, confirmation) : undefined;
  return <T>(work: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { isolationLevel?: Prisma.TransactionIsolationLevel; timeout?: number }) => {
    if (typeof confirmation === "string") {
      return db.$transaction(async tx => {
        await lockAuthenticatedAccount(tx, context, passwordHash);
        return work(tx);
      }, options);
    }
    return googleTransaction(db, "invalid_google_grant", async (tx, recordExpiry) => {
      await lockAuthenticatedAccount(tx, context);
      await confirmation.consumeGoogleProof(tx, context, action, confirmation.googleProof, recordExpiry);
      return work(tx);
    }, options);
  };
}

export async function lockGoogleIdentity(tx: Prisma.TransactionClient, identity: GoogleIdentityKey) {
  // Operations that need both locks take the account lock first.
  const lockKey = JSON.stringify(["google_auth", identity.projectId, identity.subject]);
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
}

export function findGoogleIdentity(tx: Prisma.TransactionClient, userId: string) {
  return tx.googleIdentity.findUnique({ where: { userId }, select: { projectId: true, subject: true } });
}

function clearGoogleGrants(tx: Prisma.TransactionClient, userId: string, identity: GoogleIdentityKey | null) {
  return tx.googleAuthGrant.deleteMany({ where: identity ? { OR: [{ userId }, identity] } : { userId } });
}

export async function removeGoogleLink(tx: Prisma.TransactionClient, userId: string) {
  const identity = await findGoogleIdentity(tx, userId);
  if (identity) await lockGoogleIdentity(tx, identity);
  await clearGoogleGrants(tx, userId, identity);
  if (identity) await tx.googleIdentity.delete({ where: { userId } });
  return Boolean(identity);
}

export async function revokeAccountSessions(tx: Prisma.TransactionClient, userId: string) {
  await tx.userSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
  await tx.pushToken.deleteMany({ where: { userId } });
}

export async function applyPasswordChange(tx: Prisma.TransactionClient, userId: string, passwordHash: string) {
  await tx.user.update({ where: { id: userId }, data: { passwordHash } });
  await revokeAccountSessions(tx, userId);
  await tx.accountRecoveryCode.deleteMany({ where: { userId } });
  await clearGoogleGrants(tx, userId, await findGoogleIdentity(tx, userId));
}

export function createAccountLifecycle(db: PrismaClient) {
  return {
    async changePassword(context: AuthContext, currentPassword: string, newPassword: string) {
      validatePassword(newPassword);
      if (newPassword === currentPassword) throw new HttpError(400, "password_unchanged");
      const currentHash = await confirmCurrentPassword(db, context, currentPassword);
      const passwordHash = await hashPassword(newPassword);
      const userId = context.user.id;
      await db.$transaction(async tx => {
        await lockAuthenticatedAccount(tx, context, currentHash);
        await applyPasswordChange(tx, userId, passwordHash);
      });
    },

    async replaceRecoveryCodes(context: AuthContext, confirmation: AccountConfirmation) {
      const confirmedTransaction = await prepareAccountConfirmation(db, context, confirmation, "recovery_codes");
      const userId = context.user.id;
      const codes = Array.from({ length: 5 }, freshRecoveryCode);
      await confirmedTransaction(async tx => {
        await markAccountChanged(tx, userId);
        await tx.accountRecoveryCode.deleteMany({ where: { userId } });
        await tx.accountRecoveryCode.createMany({ data: codes.map(code => ({ userId, codeHash: codeHash(code) })) });
      });
      return codes.map(code => code.match(/.{1,8}/g)!.join("-"));
    },

    async resetPassword(rawUsername: string, rawCode: string, password: string) {
      const username = rawUsername.trim().toLowerCase();
      const code = rawCode.replace(/[\s-]/g, "").toLowerCase();
      if (!/^[a-z0-9_]{3,32}$/.test(username) || rawCode.length > 100 || !/^[a-f0-9]{32}$/.test(code)) {
        throw new HttpError(401, "invalid_recovery_credentials");
      }
      validatePassword(password);
      const digest = codeHash(code);
      const pending = await db.accountRecoveryCode.findFirst({
        where: { codeHash: digest, user: { username, deletedAt: null } }, select: { userId: true },
      });
      if (!pending) throw new HttpError(401, "invalid_recovery_credentials");
      const passwordHash = await hashPassword(password);
      const { userId } = pending;
      await db.$transaction(async tx => {
        if (!await lockActiveAccount(tx, userId)) throw new HttpError(401, "invalid_recovery_credentials");
        const consumed = await tx.accountRecoveryCode.deleteMany({ where: { codeHash: digest, userId } });
        if (consumed.count !== 1) throw new HttpError(401, "invalid_recovery_credentials");
        await applyPasswordChange(tx, userId, passwordHash);
      });
      return userId;
    },

    async deleteAccount(context: AuthContext, username: string, confirmation: AccountConfirmation) {
      if (username.trim() !== context.user.username) throw new HttpError(400, "username_confirmation_required");
      const confirmedTransaction = await prepareAccountConfirmation(db, context, confirmation, "delete_account");
      const userId = context.user.id;
      try {
        return await confirmedTransaction(async tx => {
          await removeGoogleLink(tx, userId);
          const memberships = await tx.conversationMember.findMany({
            where: { userId }, select: { conversationId: true, role: true, leftAt: true,
              conversation: { select: { kind: true } } },
          });
          const attachments = await tx.attachment.findMany({ where: { uploadedBy: userId }, select: { storageKey: true } });
          const stories = await tx.story.findMany({ where: { userId }, select: { storageKey: true } });
          await tx.conversationMember.deleteMany({ where: { userId } });
          await tx.attachment.deleteMany({ where: { uploadedBy: userId } });
          await tx.story.deleteMany({ where: { userId } });
          await tx.storyView.deleteMany({ where: { viewerId: userId } });
          await tx.storyAudience.deleteMany({ where: { userId } });
          await tx.storyPrivacy.deleteMany({ where: { userId } });
          await tx.directCall.deleteMany({ where: { OR: [{ callerId: userId }, { recipientId: userId }] } });
          await tx.moderationReport.deleteMany({ where: { reporterId: userId } });
          await tx.moderationReport.updateMany({ where: { reviewedById: userId }, data: { reviewedById: null } });
          await tx.mediaPolicy.updateMany({ where: { updatedById: userId }, data: { updatedById: null } });
          const files = [...attachments, ...stories.flatMap(story => story.storageKey ? [{ storageKey: story.storageKey }] : [])];
          if (files.length) await tx.pendingMediaDeletion.createMany({ data: files, skipDuplicates: true });
          await tx.userDevice.deleteMany({ where: { userId } });
          await tx.accountRecoveryCode.deleteMany({ where: { userId } });
          await tx.userBlock.deleteMany({ where: { OR: [{ blockerId: userId }, { blockedId: userId }] } });
          await tx.groupInvitation.deleteMany({ where: { createdBy: userId } });
          for (const member of memberships) {
            if (member.conversation.kind !== "group" || member.role !== "owner" || member.leftAt) continue;
            const successor = await tx.conversationMember.findFirst({
              where: { conversationId: member.conversationId, leftAt: null, user: { deletedAt: null } },
              orderBy: [{ role: "asc" }, { joinedAt: "asc" }, { userId: "asc" }],
              select: { userId: true },
            });
            if (successor) await tx.conversationMember.update({ where: {
              conversationId_userId: { conversationId: member.conversationId, userId: successor.userId },
            }, data: { role: "owner" } });
            else await tx.groupInvitation.deleteMany({ where: { conversationId: member.conversationId } });
          }
          await tx.user.update({ where: { id: userId }, data: {
            username: "deleted_" + randomBytes(12).toString("hex"), displayName: "Deleted account",
            bio: null, avatarUrl: null, passwordHash: "deleted", pushEnabled: false, createdAt: new Date(0), deletedAt: new Date(),
          } });
          return memberships.map(member => member.conversationId);
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError &&
            (error.code === "P2034" || (error.code === "P2010" && error.meta?.code === "40001"))) {
          throw new HttpError(409, "account_changed_retry");
        }
        throw error;
      }
    },
  };
}

export type AccountLifecycle = ReturnType<typeof createAccountLifecycle>;
