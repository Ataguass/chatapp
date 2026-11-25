import { cookies } from "next/headers";
import { rejectForeignRequest } from "@/lib/request-origin";
import { backendUrl, readSessionInput, saveSession, type SessionPayload } from "@/lib/server-auth";

const tokenPattern = /^[a-zA-Z0-9_-]{43}$/;
const noStore = { "Cache-Control": "no-store" };
const publicErrors = new Set([
  "invalid_request", "invalid_username", "invalid_display_name", "invalid_google_proof",
  "invalid_google_grant", "google_enrollment_unavailable", "not_found", "username_taken",
  "account_changed_retry", "auth_rate_limited", "auth_temporarily_unavailable",
]);

function webConfig() {
  const apiKey = process.env.FIREBASE_WEB_API_KEY?.trim();
  const projectId = process.env.FIREBASE_WEB_PROJECT_ID?.trim();
  const appId = process.env.FIREBASE_WEB_APP_ID?.trim();
  if (!apiKey || !/^[a-zA-Z0-9_-]{1,128}$/.test(apiKey) || !appId || !/^1:\d+:web:[a-f0-9]+$/i.test(appId) ||
      !projectId || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)) return null;
  const authDomain = process.env.FIREBASE_WEB_AUTH_DOMAIN?.trim() || projectId + ".firebaseapp.com";
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(authDomain)) return null;
  return { apiKey, projectId, appId, authDomain };
}

function object(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function token(value: unknown): value is string {
  return typeof value === "string" && tokenPattern.test(value);
}

function isSession(value: Record<string, unknown> | null): value is Record<string, unknown> & SessionPayload {
  return !!value && token(value.accessToken) && token(value.refreshToken) &&
    timestamp(value.accessExpiresAt) && timestamp(value.refreshExpiresAt);
}

export function GET() {
  return Response.json(webConfig(), { headers: noStore });
}

export async function POST(request: Request) {
  const rejected = rejectForeignRequest(request);
  if (rejected) return rejected;
  if (!webConfig()) return Response.json({ error: "not_found" }, { status: 404, headers: noStore });
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    return Response.json({ error: "invalid_request" }, { status: 415, headers: noStore });
  }

  const input = object(await readSessionInput(request));
  const action = input?.action;
  let body: Record<string, string>;
  if (action === "continue" && typeof input?.idToken === "string" && input.idToken.trim()) {
    body = { idToken: input.idToken, platform: "web", deviceName: "Web browser" };
  } else if (action === "signup" && token(input?.signupGrant) && typeof input?.username === "string" &&
      (input.displayName === undefined || typeof input.displayName === "string")) {
    body = { signupGrant: input.signupGrant, username: input.username };
    if (input.displayName?.trim()) body.displayName = input.displayName;
  } else {
    return Response.json({ error: "invalid_request" }, { status: 400, headers: noStore });
  }

  const upstream = await fetch(backendUrl("/v1/auth/google/" + action), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    cache: "no-store", signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  if (!upstream) return Response.json({ error: "service_unavailable" }, { status: 502, headers: noStore });

  const result = object(await upstream.json().catch(() => null));
  if (!upstream.ok) {
    const headers = new Headers(noStore);
    const retryAfter = upstream.headers.get("retry-after");
    if (upstream.status === 429 && retryAfter && /^\d+$/.test(retryAfter)) headers.set("Retry-After", retryAfter);
    const error = typeof result?.error === "string" && publicErrors.has(result.error) ? result.error : "service_unavailable";
    return Response.json({ error }, { status: upstream.status, headers });
  }
  if (action === "continue" && upstream.status === 202 && token(result?.signupGrant) && timestamp(result?.expiresAt)) {
    return Response.json({ signupGrant: result.signupGrant, expiresAt: result.expiresAt }, { status: 202, headers: noStore });
  }

  const user = object(result?.user);
  if (upstream.status !== (action === "continue" ? 200 : 201) || !isSession(result) ||
      typeof user?.id !== "string" || typeof user.username !== "string" || typeof user.displayName !== "string" ||
      !timestamp(user.createdAt) || (user.avatarUrl !== null && typeof user.avatarUrl !== "string") ||
      (user.bio !== null && typeof user.bio !== "string")) {
    return Response.json({ error: "invalid_session_response" }, { status: 502, headers: noStore });
  }
  saveSession(await cookies(), result);
  const { id, username, displayName, avatarUrl, bio, createdAt } = user;
  return Response.json({ id, username, displayName, avatarUrl, bio, createdAt }, { status: upstream.status, headers: noStore });
}
