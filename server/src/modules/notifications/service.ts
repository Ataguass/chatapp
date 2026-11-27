import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { HttpError, type AuthContext } from "../auth/service.ts";
import { lockActiveAccount } from "../auth/account-lock.ts";
import type { Logger } from "../../infrastructure/log.ts";

const googleTokenUrl = "https://oauth2.googleapis.com/token";
const fcmScope = "https://www.googleapis.com/auth/firebase.messaging";

type ServiceAccount = { project_id: string; client_email: string; private_key: string };
type FcmSettings = { enabled?: boolean; projectId?: string; serviceAccountFile?: string };
export type PushResult = { status: "sent" | "invalid" | "permanent" } | { status: "retry" | "credential"; delayMs: number };

function base64url(value: string | Buffer) {
  return Buffer.from(value).toString("base64url");
}

function signedAssertion(account: ServiceAccount) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(JSON.stringify({
    iss: account.client_email,
    scope: fcmScope,
    aud: googleTokenUrl,
    iat: now,
    exp: now + 3600,
  }));
  const content = `${header}.${claims}`;
  const signer = createSign("RSA-SHA256");
  signer.update(content);
  return `${content}.${signer.sign(account.private_key, "base64url")}`;
}

class SenderCredentialError extends Error {}

function retryDelay(response: Response) {
  const header = response.headers.get("Retry-After") ?? "";
  const delay = /^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) && delay > 0 ? delay : 60_000;
}

export function createNotificationService(db: PrismaClient, config: FcmSettings, log: Logger, request = fetch) {
  if (Boolean(config.projectId) !== Boolean(config.serviceAccountFile)) {
    throw new Error("FCM_PROJECT_ID and FCM_SERVICE_ACCOUNT_FILE must be set together");
  }
  let serviceAccount: ServiceAccount | null = null;
  if (config.enabled && !config.serviceAccountFile) throw new Error("FCM delivery requires a credential file");
  if (config.enabled && config.serviceAccountFile) {
    const parsed = JSON.parse(readFileSync(config.serviceAccountFile, "utf8")) as Partial<ServiceAccount>;
    if (typeof parsed.project_id !== "string" || typeof parsed.client_email !== "string" ||
        typeof parsed.private_key !== "string" || !parsed.private_key.includes("PRIVATE KEY")) {
      throw new Error("Invalid Firebase service account file");
    }
    if (parsed.project_id !== config.projectId) throw new Error("FCM project ID does not match service account");
    serviceAccount = parsed as ServiceAccount;
  }
  let accessToken: { value: string; expiresAt: number } | undefined;
  let accessTokenPromise: Promise<string> | undefined;

  async function googleAccessToken(serviceAccount: ServiceAccount, stop: AbortSignal) {
    if (accessToken && accessToken.expiresAt > Date.now() + 60_000) return accessToken.value;
    accessTokenPromise ??= (async () => {
      let assertion: string;
      try { assertion = signedAssertion(serviceAccount); }
      catch { throw new SenderCredentialError(); }
      const response = await request(googleTokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion,
        }),
        signal: AbortSignal.any([stop, AbortSignal.timeout(10_000)]),
      });
      if (!response.ok) {
        if (response.status >= 400 && response.status < 500 && response.status !== 429) throw new SenderCredentialError();
        throw new Error("FCM OAuth request failed");
      }
      const body = await response.json() as { access_token?: unknown; expires_in?: unknown };
      if (typeof body.access_token !== "string" || typeof body.expires_in !== "number" || !Number.isFinite(body.expires_in) || body.expires_in <= 0) {
        throw new Error("FCM OAuth response invalid");
      }
      accessToken = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
      return accessToken.value;
    })().finally(() => { accessTokenPromise = undefined; });
    return accessTokenPromise;
  }

  function credentialFailure(): PushResult {
    log("push.credentials_unavailable");
    return { status: "credential", delayMs: 5 * 60_000 };
  }

  async function send(token: string, data: Record<string, string>, stop: AbortSignal, expiresAt: number): Promise<PushResult> {
    if (!serviceAccount || !config.projectId) return { status: "permanent" };
    for (let attempt = 0; attempt < 2; attempt++) {
      if (expiresAt <= Date.now()) return { status: "permanent" };
      let bearer: string;
      try { bearer = await googleAccessToken(serviceAccount, stop); }
      catch (error) {
        if (error instanceof SenderCredentialError) return credentialFailure();
        throw error;
      }
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) return { status: "permanent" };
      const ttl = Math.min(2_419_200, Math.floor(remaining / 1_000));
      const incoming = data.type === "incoming_call" || data.type === "group_call_incoming";
      const call = incoming || data.type === "missed_call";
      const identifier = call ? data.callId : data.messageId;
      const tag = /^[0-9a-f-]{36}$/i.test(identifier ?? "") ? identifier : undefined;
      const notification = call ? { title: "Missed call", body: "Open Chatapp to view your calls" } :
        { title: "New message", body: "Open Chatapp to view your message" };
      const response = await request(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(config.projectId)}/messages:send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
        body: JSON.stringify({ message: {
          token,
          ...(incoming ? {} : { notification }),
          data: call ? { type: data.type, callId: data.callId } : { type: "message", conversationId: data.conversationId, messageId: data.messageId },
          android: { priority: "high", ttl: `${ttl}s`, ...(tag && !incoming ? { notification: { tag } } : {}) },
          apns: { headers: { "apns-priority": "10", "apns-expiration": String(Math.floor(expiresAt / 1_000)) },
            payload: { aps: { sound: "default" } } },
          webpush: { headers: { Urgency: "high", TTL: String(ttl) }, ...(tag && !incoming ? { notification: { tag } } : {}) },
        } }),
        signal: AbortSignal.any([stop, AbortSignal.timeout(Math.min(10_000, remaining))]),
      });
      if (response.ok) return { status: "sent" };
      const body = await response.json().catch(() => null) as {
        error?: { details?: Array<{ errorCode?: string }> };
      } | null;
      const codes = Array.isArray(body?.error?.details) ? body.error.details.map(item => item?.errorCode) : [];
      if (response.status === 404 && codes.includes("UNREGISTERED")) return { status: "invalid" };
      if (codes.includes("THIRD_PARTY_AUTH_ERROR")) return credentialFailure();
      if (response.status === 401) {
        // A concurrent job may already have replaced the rejected bearer.
        if (accessToken?.value === bearer) accessToken = undefined;
        if (attempt === 0) continue;
        return credentialFailure();
      }
      if (response.status === 403 || (response.status === 404 && !codes.includes("UNREGISTERED"))) return credentialFailure();
      log("push.delivery_failed", { status: response.status });
      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        return { status: "retry", delayMs: retryDelay(response) };
      }
      return { status: "permanent" };
    }
    return credentialFailure();
  }

  return {
    enabled: Boolean(serviceAccount),
    send,
    async preferences(userId: string) {
      const row = await db.user.findUnique({ where: { id: userId, deletedAt: null }, select: { pushEnabled: true } });
      if (!row) throw new HttpError(401, "unauthorized");
      return row;
    },

    async setPreferences(userId: string, pushEnabled: boolean) {
      const changed = await db.user.updateMany({ where: { id: userId, deletedAt: null }, data: { pushEnabled } });
      if (!changed.count) throw new HttpError(401, "unauthorized");
      return { pushEnabled };
    },
    async register(context: AuthContext, value: unknown) {
      if (typeof value !== "string" || value.trim().length < 16 || value.length > 4096 || value.trim() !== value) {
        throw new HttpError(400, "invalid_push_token");
      }
      const { user: { id: userId }, deviceId, sessionId } = context;
      await db.$transaction(async tx => {
        const user = await lockActiveAccount(tx, userId);
        const now = new Date();
        const session = await tx.userSession.findFirst({ where: {
          id: sessionId, userId, deviceId, revokedAt: null, accessExpiresAt: { gt: now }, expiresAt: { gt: now },
        }, select: { id: true } });
        if (!user || !session) throw new HttpError(401, "unauthorized");
        await tx.pushToken.deleteMany({ where: { userId, deviceId, token: { not: value } } });
        await tx.pushToken.upsert({
          where: { token: value },
          create: { token: value, userId, deviceId, provider: "fcm" },
          update: { userId, deviceId, provider: "fcm", updatedAt: now },
        });
      });
    },

    async remove(userId: string, deviceId: string) {
      await db.pushToken.deleteMany({ where: { userId, deviceId } });
    },

  };
}

export type NotificationService = ReturnType<typeof createNotificationService>;
