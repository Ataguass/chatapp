import type { cookies } from "next/headers";
import { ApiError, readJson } from "./http-error.ts";
import { fetchUpstream } from "./server-upstream.ts";
import { createSingleFlight } from "./single-flight.ts";

export const accessCookie = "chat_access";
const refreshCookie = "chat_refresh";
const expiryCookie = "chat_access_expiry";
const apiUrl = () => (process.env.MESSAGING_API_URL ?? "http://127.0.0.1:4080").replace(/\/$/, "");
type CookieJar = Awaited<ReturnType<typeof cookies>>;
export type SessionPayload = {
  accessToken: string;
  accessExpiresAt: string;
  refreshToken: string;
  refreshExpiresAt: string;
};
const rotateOnce = createSingleFlight<string, SessionPayload | null>();

export async function readSessionInput(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      size += chunk.value.byteLength;
      if (size > 16 * 1024) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString("utf8")) as unknown;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

function cookieOptions(expires: Date) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    expires,
  };
}

export function saveSession(jar: CookieJar, session: SessionPayload) {
  jar.set(accessCookie, session.accessToken, cookieOptions(new Date(session.accessExpiresAt)));
  jar.set(refreshCookie, session.refreshToken, cookieOptions(new Date(session.refreshExpiresAt)));
  jar.set(expiryCookie, String(Date.parse(session.accessExpiresAt)), cookieOptions(new Date(session.accessExpiresAt)));
}

export function clearSession(jar: CookieJar) {
  jar.delete(accessCookie);
  jar.delete(refreshCookie);
  jar.delete(expiryCookie);
}

async function requestRotation(refreshToken: string) {
  const response = await fetchUpstream(backendUrl("/v1/auth/refresh"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken }),
  }, 5000);
  if (response.status === 401) return null;
  const session = await readJson<SessionPayload>(response);
  if (!session || typeof session.accessToken !== "string" || typeof session.refreshToken !== "string" ||
      !Number.isFinite(Date.parse(session.accessExpiresAt)) || !Number.isFinite(Date.parse(session.refreshExpiresAt))) {
    throw new ApiError(502, "invalid_session_response");
  }
  return session;
}

async function rotate(jar: CookieJar) {
  const refreshToken = jar.get(refreshCookie)?.value;
  if (!refreshToken || !/^[a-zA-Z0-9_-]{43}$/.test(refreshToken)) return null;
  const session = await rotateOnce(refreshToken, () => requestRotation(refreshToken));
  if (!session) return null;
  saveSession(jar, session);
  return session.accessToken;
}

export async function getAccessToken(jar: CookieJar, forceRefresh = false, refreshAheadMs = 30_000) {
  if (forceRefresh) return rotate(jar);
  const token = jar.get(accessCookie)?.value;
  const expiresAt = Number(jar.get(expiryCookie)?.value ?? 0);
  if (token && expiresAt > Date.now() + refreshAheadMs) return token;
  return rotate(jar);
}

export async function validateSession(jar: CookieJar, forceRefresh = false) {
  const priorToken = jar.get(accessCookie)?.value;
  let token = await getAccessToken(jar, false, forceRefresh ? 75_000 : 30_000);
  if (!token) return null;
  const check = (accessToken: string) => fetchUpstream(backendUrl("/v1/auth/me"), {
    headers: { Authorization: `Bearer ${accessToken}` },
  }, 5000);
  let response = await check(token);
  if (response.status === 401 && token === priorToken) {
    token = await getAccessToken(jar, true);
    if (!token) return null;
    response = await check(token);
  }
  if (response.status === 401) return null;
  const user = await readJson<import("@messaging/contracts").PublicUser>(response);
  return { token, user, accessExpiresAt: Number(jar.get(expiryCookie)?.value ?? 0) };
}

export function backendUrl(path: string) {
  return `${apiUrl()}${path}`;
}
