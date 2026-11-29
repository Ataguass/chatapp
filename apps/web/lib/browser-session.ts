import { requestJson } from "./http-error.ts";
import type { PublicUser } from "@messaging/contracts";
import type { SocketCredentials } from "./realtime-connection.ts";

export const sessionChangeKey = "chatapp.browser-session-changed";

export function announceBrowserSessionChange() {
  try { localStorage.setItem(sessionChangeKey, crypto.randomUUID()); } catch { /* Proxy actor checks still apply. */ }
}

export async function withSessionLock<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  // Cookies are shared between same-origin tabs. Serialize explicit session operations before issuing the request.
  return typeof navigator !== "undefined" && navigator.locks
    ? navigator.locks.request("chatapp-session", { signal }, work) : work();
}

export function getBrowserSession(signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  return withSessionLock(() => requestJson<PublicUser>("/api/session", { signal: deadline }), deadline);
}

export async function acquireSocketToken(refresh: boolean, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  const token = await withSessionLock(() =>
    requestJson<SocketCredentials>("/api/socket-token", { method: refresh ? "POST" : "GET", signal: deadline }), deadline);
  if (!token || typeof token.accessToken !== "string" || !Number.isFinite(token.accessExpiresAt) || token.accessExpiresAt <= Date.now()) {
    throw new Error("invalid_socket_token");
  }
  return token;
}
