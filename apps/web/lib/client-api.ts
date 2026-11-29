import { ApiError, requestJson } from "./http-error.ts";
import { getBrowserSession } from "./browser-session.ts";

export const sessionRejected = "chatapp:session-rejected";

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (typeof init.body === "string" && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const url = `/api/backend/${path.replace(/^\//, "")}`;
  const request = () => requestJson<T>(url, { ...init, headers });
  const method = init.method?.toUpperCase() ?? "GET";
  try {
    try {
      return await request();
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401 || typeof window === "undefined" ||
          !["GET", "HEAD"].includes(method)) throw error;
      await getBrowserSession(init.signal ?? AbortSignal.timeout(10_000));
      return await request();
    }
  } catch (error) {
    if (error instanceof ApiError && (error.status === 401 || error.message === "account_changed") && typeof window !== "undefined") {
      window.dispatchEvent(new Event(sessionRejected));
    }
    throw error;
  }
}
