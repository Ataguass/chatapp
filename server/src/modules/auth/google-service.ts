import { Prisma, type PrismaClient } from "@prisma/client";
import type { AuthSessionResponse, GoogleLinkStatusResponse, GoogleSignupGrantResponse } from "@messaging/contracts";
import {
  applyPasswordChange, findGoogleIdentity, lockAuthenticatedAccount, lockGoogleIdentity, removeGoogleLink,
  revokeAccountSessions, type GoogleAccountAction,
} from "./account-lifecycle.ts";
import { lockActiveAccount, markAccountChanged } from "./account-lock.ts";
import type { GoogleProof, GoogleVerifier } from "./google-verifier.ts";
import { googleTransaction, type RecordGoogleExpiry } from "./google-transaction.ts";
import { hashPassword } from "./passwords.ts";
import {
  cleanDisplayName, cleanUsername, confirmCurrentPassword, createSession, createToken, HttpError, tokenDigest,
  validateDevice, validatePassword, type AuthContext, type DeviceDetails,
} from "./service.ts";

const PROOF_WINDOW_SECONDS = 5 * 60;

export type GoogleAuthMode = "disabled" | "existing" | "enabled";

type GoogleContinueResult =
  | { status: 200; body: AuthSessionResponse }
  | { status: 202; body: GoogleSignupGrantResponse };

type LimitKnownAccount = (username: string) => Promise<void>;

function proofExpiry(proof: GoogleProof) {
  return new Date((proof.authenticatedAt + PROOF_WINDOW_SECONDS) * 1000);
}

export async function claimGoogleEvent(tx: Prisma.TransactionClient, proof: GoogleProof) {
  const { projectId, subject, firebaseUid, authenticatedAt } = proof;
  const expiresAt = proofExpiry(proof);
  if (expiresAt <= new Date()) throw new HttpError(401, "invalid_google_proof");
  const eventHash = tokenDigest(JSON.stringify([projectId, subject, firebaseUid, authenticatedAt]));
  const [claim] = await tx.$queryRaw<Array<{ unexpired: boolean }>>`
    INSERT INTO google_auth_events (event_hash, expires_at)
    SELECT ${eventHash}::char(64), ${expiresAt}::timestamptz
    WHERE ${expiresAt}::timestamptz > clock_timestamp()
    ON CONFLICT (event_hash) DO NOTHING
    RETURNING expires_at > clock_timestamp() AS unexpired`;
  // An uncommitted change to the replay marker can delay the insert past its deadline.
  if (!claim?.unexpired || expiresAt <= new Date()) throw new HttpError(401, "invalid_google_proof");
  return expiresAt;
}

export async function issueGoogleGrant(tx: Prisma.TransactionClient,
  data: Omit<Prisma.GoogleAuthGrantUncheckedCreateInput, "grantHash">) {
  const token = createToken();
  await tx.googleAuthGrant.create({ data: { ...data, grantHash: tokenDigest(token) } });
  return token;
}

export function googleGrantDigest(grant: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(grant)) throw new HttpError(401, "invalid_google_grant");
  return tokenDigest(grant);
}

async function consumeGoogleGrant(tx: Prisma.TransactionClient, scope: {
  grantHash: string; projectId: string; subject: string;
} & (
  | { purpose: "signup"; userId?: never; sessionId?: never }
  | { purpose: GoogleAccountAction | "password_reset"; userId: string; sessionId?: string }
)) {
  const [consumed] = await tx.$queryRaw<Array<{ expiresAt: Date; unexpired: boolean }>>`
    DELETE FROM google_auth_grants
    WHERE grant_hash = ${scope.grantHash}::char(64)
      AND purpose = ${scope.purpose}::google_auth_grant_purpose
      AND user_id IS NOT DISTINCT FROM ${scope.userId ?? null}::uuid
      AND project_id = ${scope.projectId}
      AND subject = ${scope.subject}
      AND session_id IS NOT DISTINCT FROM ${scope.sessionId ?? null}::uuid
      AND expires_at > clock_timestamp()
    RETURNING expires_at AS "expiresAt", expires_at > clock_timestamp() AS unexpired`;
  // The DELETE predicate can be evaluated before waiting for a row lock.
  if (!consumed?.unexpired || consumed.expiresAt <= new Date()) throw new HttpError(401, "invalid_google_grant");
}

export function createGoogleAuthService(db: PrismaClient, verifier: GoogleVerifier, mode: GoogleAuthMode) {
  function requireGoogleAuth() {
    if (mode === "disabled") throw new HttpError(404, "not_found");
  }

  function requireEnrollment() {
    requireGoogleAuth();
    if (mode !== "enabled") throw new HttpError(403, "google_enrollment_unavailable");
  }

  return {
    async continue(idToken: string, device: DeviceDetails): Promise<GoogleContinueResult> {
      requireGoogleAuth();
      validateDevice(device);
      const proof = await verifier.verify(idToken);
      const identityKey = { projectId: proof.projectId, subject: proof.subject };
      return googleTransaction(db, "invalid_google_proof", async (tx, recordExpiry) => {
        recordExpiry(proofExpiry(proof));
        const where = { projectId_subject: identityKey };
        const linked = await tx.googleIdentity.findUnique({ where, select: { userId: true } });
        if (linked) {
          if (!await lockActiveAccount(tx, linked.userId)) throw new HttpError(401, "invalid_google_proof");
          const current = await tx.googleIdentity.findUnique({ where, include: { user: true } });
          if (current?.userId !== linked.userId) throw new HttpError(401, "invalid_google_proof");
          await claimGoogleEvent(tx, proof);
          return { status: 200, body: await createSession(tx, current.user, device, "existing") };
        }

        requireEnrollment();
        await lockGoogleIdentity(tx, identityKey);
        if (await tx.googleIdentity.findUnique({ where, select: { userId: true } })) {
          // Retrying follows linked sign-in without acquiring the account lock after the subject lock.
          throw new HttpError(409, "account_changed_retry");
        }
        const expiresAt = await claimGoogleEvent(tx, proof);
        const signupGrant = await issueGoogleGrant(tx, {
          ...identityKey, purpose: "signup", expiresAt, platform: device.platform, deviceName: device.deviceName.trim(), installationId: device.installationId,
        });
        return { status: 202, body: { signupGrant, expiresAt: expiresAt.toISOString() } };
      });
    },

    async signup(signupGrant: string, rawUsername: string, rawDisplayName?: string) {
      requireEnrollment();
      const grantHash = googleGrantDigest(signupGrant);
      const username = cleanUsername(rawUsername);
      const displayName = cleanDisplayName(rawDisplayName ?? username);
      try {
        return await googleTransaction(db, "invalid_google_grant", async (tx, recordExpiry) => {
          const where = { grantHash, purpose: "signup" as const, expiresAt: { gt: new Date() } };
          const grant = await tx.googleAuthGrant.findFirst({ where });
          if (!grant?.platform || !grant.deviceName) throw new HttpError(401, "invalid_google_grant");
          recordExpiry(grant.expiresAt);

          const identityKey = { projectId: grant.projectId, subject: grant.subject };
          await lockGoogleIdentity(tx, identityKey);
          await consumeGoogleGrant(tx, { ...identityKey, grantHash, purpose: "signup" });
          if (await tx.googleIdentity.findUnique({ where: { projectId_subject: identityKey }, select: { userId: true } })) {
            throw new HttpError(401, "invalid_google_grant");
          }
          const user = await tx.user.create({ data: { username, displayName } });
          const link = await tx.googleIdentity.createMany({
            data: { ...identityKey, userId: user.id }, skipDuplicates: true,
          });
          if (link.count !== 1) throw new HttpError(401, "invalid_google_grant");
          return createSession(tx, user, {
            platform: grant.platform as DeviceDetails["platform"], deviceName: grant.deviceName,
            installationId: grant.installationId ?? undefined,
          }, "new");
        });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" &&
            Array.isArray(error.meta?.target) && error.meta.target.includes("username")) {
          throw new HttpError(409, "username_taken");
        }
        throw error;
      }
    },

    async linkStatus(context: AuthContext): Promise<GoogleLinkStatusResponse> {
      requireGoogleAuth();
      return db.$transaction(async tx => {
        const user = await lockAuthenticatedAccount(tx, context);
        const identity = await findGoogleIdentity(tx, context.user.id);
        return { linked: Boolean(identity), hasPassword: user.passwordHash !== null };
      });
    },

    async link(context: AuthContext, currentPassword: string, idToken: string) {
      requireEnrollment();
      const passwordHash = await confirmCurrentPassword(db, context, currentPassword);
      const proof = await verifier.verify(idToken);
      await googleTransaction(db, "invalid_google_proof", async (tx, recordExpiry) => {
        recordExpiry(proofExpiry(proof));
        const userId = context.user.id;
        const identityKey = { projectId: proof.projectId, subject: proof.subject };
        await lockAuthenticatedAccount(tx, context, passwordHash);
        await lockGoogleIdentity(tx, identityKey);
        await claimGoogleEvent(tx, proof);
        const link = await tx.googleIdentity.createMany({
          data: { userId, ...identityKey }, skipDuplicates: true,
        });
        if (link.count !== 1) throw new HttpError(409, "google_link_conflict");
        await markAccountChanged(tx, userId);
      });
    },

    async recovery(idToken: string, limitAccount?: LimitKnownAccount) {
      requireGoogleAuth();
      const proof = await verifier.verify(idToken);
      const identityKey = { projectId: proof.projectId, subject: proof.subject };
      const where = { projectId_subject: identityKey };
      const linked = await db.googleIdentity.findUnique({
        where, select: { userId: true, user: { select: { username: true, deletedAt: true } } },
      });
      if (!linked || linked.user.deletedAt !== null) throw new HttpError(401, "invalid_google_proof");
      await limitAccount?.(linked.user.username);
      return googleTransaction(db, "invalid_google_proof", async (tx, recordExpiry) => {
        recordExpiry(proofExpiry(proof));
        if (!await lockActiveAccount(tx, linked.userId)) throw new HttpError(401, "invalid_google_proof");
        const current = await tx.googleIdentity.findUnique({ where, select: { userId: true } });
        if (current?.userId !== linked.userId) throw new HttpError(401, "invalid_google_proof");
        const expiresAt = await claimGoogleEvent(tx, proof);
        await markAccountChanged(tx, linked.userId);
        const resetGrant = await issueGoogleGrant(tx, {
          ...identityKey, purpose: "password_reset", userId: linked.userId, expiresAt,
        });
        return { resetGrant, expiresAt: expiresAt.toISOString() };
      });
    },

    async resetPassword(resetGrant: string, newPassword: string, limitAccount?: LimitKnownAccount) {
      requireGoogleAuth();
      const grantHash = googleGrantDigest(resetGrant);
      validatePassword(newPassword);
      const purpose = "password_reset" as const;
      const pending = await db.googleAuthGrant.findFirst({
        where: { grantHash, purpose, expiresAt: { gt: new Date() } },
        select: { userId: true, projectId: true, subject: true, expiresAt: true, user: { select: { username: true, deletedAt: true } } },
      });
      if (!pending?.userId || !pending.user || pending.user.deletedAt !== null) {
        throw new HttpError(401, "invalid_google_grant");
      }
      await limitAccount?.(pending.user.username);
      const { userId, projectId, subject } = pending;
      const passwordHash = await hashPassword(newPassword);
      await googleTransaction(db, "invalid_google_grant", async (tx, recordExpiry) => {
        recordExpiry(pending.expiresAt);
        if (!await lockActiveAccount(tx, userId)) throw new HttpError(401, "invalid_google_grant");
        const identity = await findGoogleIdentity(tx, userId);
        if (identity?.projectId !== projectId || identity.subject !== subject) {
          throw new HttpError(401, "invalid_google_grant");
        }
        await consumeGoogleGrant(tx, { grantHash, purpose, userId, projectId, subject });
        await applyPasswordChange(tx, userId, passwordHash);
      });
      return userId;
    },

    async confirm(context: AuthContext, action: GoogleAccountAction, idToken: string) {
      requireGoogleAuth();
      const proof = await verifier.verify(idToken);
      return googleTransaction(db, "invalid_google_proof", async (tx, recordExpiry) => {
        recordExpiry(proofExpiry(proof));
        await lockAuthenticatedAccount(tx, context);
        const userId = context.user.id;
        const identity = await findGoogleIdentity(tx, userId);
        if (identity?.projectId !== proof.projectId || identity.subject !== proof.subject) {
          throw new HttpError(401, "invalid_google_proof");
        }
        const expiresAt = await claimGoogleEvent(tx, proof);
        await markAccountChanged(tx, userId);
        const googleProof = await issueGoogleGrant(tx, {
          ...identity, purpose: action, userId, sessionId: context.sessionId, expiresAt,
        });
        return { googleProof, expiresAt: expiresAt.toISOString() };
      });
    },

    async consumeActionProof(tx: Prisma.TransactionClient, context: AuthContext, action: GoogleAccountAction,
      googleProof: string, recordExpiry: RecordGoogleExpiry) {
      requireGoogleAuth();
      const grantHash = googleGrantDigest(googleProof);
      const userId = context.user.id;
      const identity = await findGoogleIdentity(tx, userId);
      if (!identity) throw new HttpError(401, "invalid_google_grant");
      const scope = { ...identity, grantHash, purpose: action, userId, sessionId: context.sessionId };
      const grant = await tx.googleAuthGrant.findFirst({ where: scope, select: { expiresAt: true } });
      if (!grant) throw new HttpError(401, "invalid_google_grant");
      recordExpiry(grant.expiresAt);
      await consumeGoogleGrant(tx, scope);
    },

    async unlink(context: AuthContext, currentPassword: string) {
      requireGoogleAuth();
      const passwordHash = await confirmCurrentPassword(db, context, currentPassword);
      return db.$transaction(async tx => {
        await lockAuthenticatedAccount(tx, context, passwordHash);
        const userId = context.user.id;
        if (!await removeGoogleLink(tx, userId)) return false;
        await markAccountChanged(tx, userId);
        await revokeAccountSessions(tx, userId);
        return true;
      });
    },
  };
}

export type GoogleAuthService = ReturnType<typeof createGoogleAuthService>;
