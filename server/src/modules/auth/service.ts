import { createHash, randomBytes } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import type { DevicePlatform, PublicUser, AuthSessionResponse } from "@messaging/contracts";
import { hashPassword, needsPasswordUpgrade, verifyPassword } from "./passwords.ts";
import { lockActiveAccount, markAccountChanged, requireCurrentSession } from "./account-lock.ts";

const ACCESS_LIFETIME_MS = 15 * 60 * 1000;
const REFRESH_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const usernamePattern = /^[a-z0-9_]{3,32}$/;
const installationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const platforms = new Set<DevicePlatform>(["android", "ios", "web", "desktop"]);

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

export type DeviceDetails = { platform: DevicePlatform; deviceName: string; installationId?: string };
export type Credentials = DeviceDetails & { username: string; password: string };
export type Registration = Credentials & { displayName: string };

export type AuthContext = {
  sessionId: string;
  deviceId: string;
  user: PublicUser;
  accessTokenHash: string;
  accessExpiresAt: number;
};

export function createToken() {
  return randomBytes(32).toString("base64url");
}

export function tokenDigest(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function publicUser(user: {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  bio: string | null;
  createdAt: Date;
}): PublicUser {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    avatarUrl: user.avatarUrl,
    bio: user.bio,
    createdAt: user.createdAt.toISOString(),
  };
}

export function cleanUsername(value: string) {
  const username = value.trim().toLowerCase();
  if (!usernamePattern.test(username)) throw new HttpError(400, "invalid_username");
  return username;
}

export function cleanDisplayName(value: string) {
  const displayName = value.trim();
  if (!displayName || displayName.length > 100) throw new HttpError(400, "invalid_display_name");
  return displayName;
}

export function validatePassword(value: string) {
  if ([...value].length < 12 || Buffer.byteLength(value, "utf8") > 128) {
    throw new HttpError(400, "invalid_password");
  }
}

export async function confirmCurrentPassword(db: PrismaClient, context: AuthContext, password: string) {
  validatePassword(password);
  const user = await db.user.findUnique({
    where: { id: context.user.id, deletedAt: null }, select: { passwordHash: true },
  });
  const passwordHash = user?.passwordHash;
  if (!await verifyPassword(password, passwordHash ?? "") || !passwordHash) {
    throw new HttpError(401, "invalid_current_password");
  }
  return passwordHash;
}

export function validateDevice(device: DeviceDetails) {
  if (!platforms.has(device.platform) || !device.deviceName.trim() ||
      device.deviceName.trim().length > 120 ||
      (device.installationId !== undefined && !installationIdPattern.test(device.installationId))) {
    throw new HttpError(400, "invalid_device");
  }
}

function sessionResponse(user: Parameters<typeof publicUser>[0], accessToken: string,
  refreshToken: string, accessExpiresAt: Date, refreshExpiresAt: Date): AuthSessionResponse {
  return {
    accessToken,
    accessExpiresAt: accessExpiresAt.toISOString(),
    refreshToken,
    refreshExpiresAt: refreshExpiresAt.toISOString(),
    user: publicUser(user),
  };
}

export async function createSession(db: Prisma.TransactionClient, user: {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  bio: string | null;
  createdAt: Date;
}, deviceDetails: DeviceDetails, account: "new" | "existing"): Promise<AuthSessionResponse> {
  if (account === "existing") await markAccountChanged(db, user.id);
  const now = new Date();
  const accessToken = createToken();
  const refreshToken = createToken();
  const accessExpiresAt = new Date(now.getTime() + ACCESS_LIFETIME_MS);
  const refreshExpiresAt = new Date(now.getTime() + REFRESH_LIFETIME_MS);
  const installationId = deviceDetails.installationId?.toLowerCase();
  const deviceData = { platform: deviceDetails.platform, deviceName: deviceDetails.deviceName.trim(), lastSeenAt: now };
  const device = installationId ? await db.userDevice.upsert({
    where: { userId_installationId: { userId: user.id, installationId } },
    create: { userId: user.id, installationId, ...deviceData }, update: deviceData,
  }) : await db.userDevice.create({ data: { userId: user.id, ...deviceData } });
  await db.userSession.create({
    data: {
      userId: user.id,
      deviceId: device.id,
      accessTokenHash: tokenDigest(accessToken),
      accessExpiresAt,
      refreshTokenHash: tokenDigest(refreshToken),
      expiresAt: refreshExpiresAt,
    },
  });
  return sessionResponse(user, accessToken, refreshToken, accessExpiresAt, refreshExpiresAt);
}

export function createAuthService(db: PrismaClient) {
  return {
    async register(input: Registration) {
      const username = cleanUsername(input.username);
      validatePassword(input.password);
      validateDevice(input);
      const displayName = cleanDisplayName(input.displayName);
      const passwordHash = await hashPassword(input.password);
      try {
        return await db.$transaction(async tx => {
          const user = await tx.user.create({
            data: { username, displayName, passwordHash },
          });
          return createSession(tx, user, input, "new");
        });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
          throw new HttpError(409, "username_taken");
        }
        throw error;
      }
    },

    async login(input: Credentials) {
      const username = cleanUsername(input.username);
      validatePassword(input.password);
      validateDevice(input);
      const user = await db.user.findUnique({ where: { username, deletedAt: null } });
      if (!await verifyPassword(input.password, user?.passwordHash ?? "") || !user?.passwordHash) {
        throw new HttpError(401, "invalid_credentials");
      }
      const upgradedHash = needsPasswordUpgrade(user.passwordHash) ? await hashPassword(input.password) : null;
      return db.$transaction(async tx => {
        const current = await lockActiveAccount(tx, user.id);
        if (!current || current.passwordHash !== user.passwordHash) throw new HttpError(401, "invalid_credentials");
        if (upgradedHash) {
          await tx.user.updateMany({ where: { id: user.id, passwordHash: user.passwordHash },
            data: { passwordHash: upgradedHash } });
        }
        return createSession(tx, user, input, "existing");
      });
    },

    async refresh(refreshToken: string) {
      if (typeof refreshToken !== "string" || refreshToken.length < 32 || refreshToken.length > 128) {
        throw new HttpError(401, "invalid_refresh_token");
      }
      const hash = tokenDigest(refreshToken);
      const now = new Date();
      const session = await db.userSession.findUnique({
        where: { refreshTokenHash: hash },
        include: { device: { include: { user: true } } },
      });
      if (!session || session.revokedAt || session.expiresAt <= now || session.device.user.deletedAt) {
        throw new HttpError(401, "invalid_refresh_token");
      }
      const accessToken = createToken();
      const nextRefreshToken = createToken();
      return db.$transaction(async tx => {
        if (!await lockActiveAccount(tx, session.userId)) throw new HttpError(401, "invalid_refresh_token");
        const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
        const accessExpiresAt = new Date(now.getTime() + ACCESS_LIFETIME_MS);
        const refreshExpiresAt = new Date(now.getTime() + REFRESH_LIFETIME_MS);
        const rotated = await tx.userSession.updateMany({
          where: { id: session.id, refreshTokenHash: hash, revokedAt: null, expiresAt: { gt: now } },
          data: {
            accessTokenHash: tokenDigest(accessToken),
            accessExpiresAt,
            refreshTokenHash: tokenDigest(nextRefreshToken),
            expiresAt: refreshExpiresAt,
          },
        });
        if (rotated.count !== 1) throw new HttpError(401, "invalid_refresh_token");
        await tx.userDevice.updateMany({
          where: { id: session.deviceId, userId: session.userId, lastSeenAt: { lt: now } },
          data: { lastSeenAt: now },
        });
        return sessionResponse(session.device.user, accessToken, nextRefreshToken, accessExpiresAt, refreshExpiresAt);
      });
    },

    async authenticate(accessToken: string): Promise<AuthContext> {
      const accessTokenHash = tokenDigest(accessToken);
      const [session] = await db.$queryRaw<(Parameters<typeof publicUser>[0] & {
        sessionId: string; deviceId: string; expiresAt: Date;
      })[]>`SELECT session.id AS "sessionId", session.device_id AS "deviceId",
        LEAST(session.access_expires_at, session.expires_at) AS "expiresAt",
        account.id, account.username, account.display_name AS "displayName", account.avatar_url AS "avatarUrl",
        account.bio, account.created_at AS "createdAt"
        FROM user_sessions session JOIN users account ON account.id = session.user_id
        WHERE session.access_token_hash = ${accessTokenHash}::char(64) AND session.revoked_at IS NULL
          AND session.access_expires_at > clock_timestamp() AND session.expires_at > clock_timestamp()
          AND account.deleted_at IS NULL`;
      if (!session || session.expiresAt.getTime() <= Date.now()) throw new HttpError(401, "unauthorized");
      return { sessionId: session.sessionId, deviceId: session.deviceId, user: publicUser(session),
        accessTokenHash, accessExpiresAt: session.expiresAt.getTime() };
    },

    async checkSession(context: AuthContext) {
      await db.$transaction(tx => requireCurrentSession(tx, context));
    },

    async logout(context: AuthContext) {
      await db.$transaction(async tx => {
        if (!await lockActiveAccount(tx, context.user.id)) return;
        await tx.userSession.updateMany({
          where: { id: context.sessionId, userId: context.user.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        await tx.pushToken.deleteMany({ where: { userId: context.user.id, deviceId: context.deviceId } });
      });
    },

    async logoutAll(userId: string) {
      await db.$transaction(async tx => {
        if (!await lockActiveAccount(tx, userId)) return;
        await tx.userSession.updateMany({
          where: { userId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        await tx.pushToken.deleteMany({ where: { userId } });
      });
    },
  };
}
