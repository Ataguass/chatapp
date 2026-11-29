import { cookies } from "next/headers";
import { backendUrl, getAccessToken } from "@/lib/server-auth";
import { rejectForeignRequest } from "@/lib/request-origin";
import { fetchUpstream, withUpstreamErrors } from "@/lib/server-upstream";
import { readJson } from "@/lib/http-error";
import type { PublicUser } from "@messaging/contracts";

const forwardedHeaders = [
  "content-type", "x-file-name", "x-client-message-id", "x-reply-to-message-id", "x-message-text", "content-encoding", "range",
];
const proxiedResources = new Set(["conversations", "users", "push", "stories", "media", "calls", "reports", "admin"]);

const proxy = withUpstreamErrors(async (request: Request, context: { params: Promise<{ path: string[] }> }) => {
  const rejected = rejectForeignRequest(request);
  if (rejected) return rejected;
  const { path } = await context.params;
  if (!path?.length || !proxiedResources.has(path[0]) || path.some(part => part === "." || part === ".." || /[\\/]/.test(part))) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  const jar = await cookies();
  const accessToken = await getAccessToken(jar, false, 0);
  if (!accessToken) return Response.json({ error: "unauthorized" }, { status: 401 });

  const headers = new Headers({ Authorization: `Bearer ${accessToken}` });
  const expectedAccount = request.headers.get("x-chatapp-message-account");
  const outboxWrite = path[0] === "conversations" && path.length === 3 && (path[2] === "messages" || path[2] === "attachments");
  const storyWrite = path[0] === "stories" && (path.length === 1 || path.length === 2 && path[1] === "media");
  if (expectedAccount !== null && request.method === "POST" && (outboxWrite || storyWrite)) {
    const actor = await readJson<PublicUser>(await fetchUpstream(backendUrl("/v1/auth/me"), {
      headers, cache: "no-store", signal: request.signal,
    }, 5000));
    if (actor.id !== expectedAccount) {
      return Response.json({ error: "account_changed" }, { status: 409, headers: { "Cache-Control": "no-store" } });
    }
  }
  for (const name of forwardedHeaders) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const method = request.method.toUpperCase();
  const init: RequestInit & { duplex?: "half" } = { method, headers, cache: "no-store", signal: request.signal, redirect: "error" };
  if (method !== "GET" && method !== "HEAD" && request.body) {
    init.body = request.body;
    init.duplex = "half";
    const contentLength = request.headers.get("content-length");
    if (contentLength) headers.set("Content-Length", contentLength);
  }
  const target = backendUrl(`/v1/${path.map(encodeURIComponent).join("/")}${new URL(request.url).search}`);
  const binaryUpload = init.body && /^(image|video|audio)\/|^application\/pdf/i.test(headers.get("Content-Type") ?? "");
  let upstream = await fetchUpstream(target, init, binaryUpload ? 120_000 : 15_000);
  if (upstream.status === 401 && (method === "GET" || method === "HEAD")) {
    const token = await getAccessToken(jar, true);
    if (token) {
      await upstream.body?.cancel();
      headers.set("Authorization", `Bearer ${token}`);
      upstream = await fetchUpstream(target, init, 15_000);
    }
  }
  const responseHeaders = new Headers();
  for (const name of ["content-type", "content-length", "content-disposition", "cache-control", "x-content-type-options",
    "accept-ranges", "content-range", "retry-after", "x-request-id"]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  responseHeaders.set("Cache-Control", "no-store");
  // An early size rejection may leave unread body bytes on the incoming HTTP connection.
  if (upstream.status === 413) responseHeaders.set("Connection", "close");
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
});

export const GET = proxy;
export const HEAD = proxy;
export const POST = proxy;
export const PUT = proxy;
export const PATCH = proxy;
export const DELETE = proxy;
