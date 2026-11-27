import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import type { Redis } from "ioredis";
import { HttpError } from "../modules/auth/service.ts";

// Each bucket is checked and consumed atomically with one Redis request.
const take = `
  local retry = 0
  for i, key in ipairs(KEYS) do
    if tonumber(redis.call('GET', key) or '0') >= tonumber(ARGV[i]) then
      retry = math.max(retry, redis.call('TTL', key), 1)
    end
  end
  if retry > 0 then return retry end
  for _, key in ipairs(KEYS) do
    if redis.call('INCR', key) == 1 then redis.call('EXPIRE', key, 60) end
  end
  return 0
`;

const policies = { http: 600, search: 40, invite: 24, upload: 24, sync: 180, message: 120,
  mutations: 120, call: 80, socket: 240, socket_open: 90 } as const;
export type AbuseAction = keyof typeof policies;
export type AbuseLimiter = (scope: "source" | "user", id: string, action: AbuseAction) => Promise<number>;

export function createAbuseLimits(redis: Pick<Redis, "eval">): AbuseLimiter {
  return async (scope, id, action) => {
    const prefix = `chatapp:budget:${scope}:${createHash("sha256").update(id).digest("hex")}:`;
    // Proxy and NAT traffic have a coarse shared budget. Account budgets are stricter.
    const general = scope === "source" ? 2400 : policies.http;
    try {
      const result = action === "http" ? await redis.eval(take, 1, prefix + "total", general) :
        await redis.eval(take, 2, prefix + "total", prefix + action, general,
          policies[action] * (scope === "source" && action !== "socket_open" ? 8 : 1));
      if (typeof result !== "number") throw new Error("Invalid abuse counter response");
      return result;
    } catch {
      throw new HttpError(503, "temporarily_unavailable");
    }
  };
}

export function httpAction(method: string, path: string): AbuseAction {
  if (path === "/v1/calls" || path.startsWith("/v1/calls/") || path === "/v1/group-calls" || path.startsWith("/v1/group-calls/")) return "call";
  if (path === "/v1/users/search") return "search";
  if (/\/(invites)(\/|$)/.test(path)) return "invite";
  if (method === "GET" && path.endsWith("/sync")) return "sync";
  if (method === "POST" && /\/(attachments|forward|stories\/media)$/.test(path)) return "upload";
  if (method === "POST" && path.endsWith("/messages")) return "message";
  return method === "GET" || method === "HEAD" ? "http" : "mutations";
}

export function socketAction(event: unknown): AbuseAction {
  if (event === "message:send") return "message";
  if (typeof event === "string" && event.startsWith("call:")) return "call";
  return "socket";
}

export function socketSource(request: IncomingMessage, trusted: readonly string[]) {
  const normalize = (value: string) => value.trim().replace(/^::ffff:/, "");
  const peers = new Set(trusted.map(normalize));
  let source = normalize(request.socket.remoteAddress ?? "unknown");
  const forwarded = request.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length <= 1024) {
    for (const candidate of forwarded.split(",").reverse()) {
      const address = normalize(candidate);
      if (!peers.has(source) || !isIP(address)) break;
      source = address;
    }
  }
  return source;
}
