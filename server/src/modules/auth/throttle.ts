import { createHash } from "node:crypto";
import type { Request, Response } from "express";
import type { Redis } from "ioredis";
import { HttpError } from "./service.ts";

const consume = `
  local retry = 0
  for i, key in ipairs(KEYS) do
    local cap = tonumber(ARGV[i * 2 - 1])
    local count = tonumber(redis.call('GET', key) or '0')
    if count >= cap then
      retry = math.max(retry, redis.call('TTL', key), 1)
    end
  end
  if retry > 0 then return retry end
  for i, key in ipairs(KEYS) do
    if redis.call('INCR', key) == 1 then
      redis.call('EXPIRE', key, ARGV[i * 2])
    end
  end
  return 0
`;

const limits = {
  refresh: { source: [360, 60] },
  register: { source: [20, 900] },
  login: { source: [120, 300], account: [12, 900] },
  recover: { source: [40, 900], account: [8, 900] },
  account_change: { source: [60, 900], account: [10, 900] },
  google_exchange: { source: [30, 900] },
} satisfies Record<string, { source: number[]; account?: number[] }>;

type AuthAction = keyof typeof limits;
export type AuthThrottle = (action: AuthAction, source: string | undefined, username?: string) => Promise<number>;

export function authSource(req: Pick<Request, "ip" | "socket">) {
  return req.ip ?? req.socket.remoteAddress ?? "unknown";
}

export async function enforceAuthThrottle(
  throttle: AuthThrottle | undefined, action: AuthAction, res: Pick<Response, "set">,
  source: string | undefined, username?: string,
) {
  const retry = await throttle?.(action, source, username);
  if (retry) {
    res.set("Retry-After", String(retry));
    throw new HttpError(429, "auth_rate_limited");
  }
}

function key(scope: string, value: string) {
  const digest = createHash("sha256").update(value).digest("hex");
  return `messaging:auth:${scope}:${digest}`;
}

export function createAuthThrottle(redis: Pick<Redis, "eval">): AuthThrottle {
  return async (action, source, rawUsername = "") => {
    const policy: { source: number[]; account?: number[] } = limits[action];
    const keys: string[] = [];
    const rules: number[] = [];
    if (source !== undefined) {
      keys.push(key(action + ":source", source));
      rules.push(...policy.source);
    }
    const username = rawUsername.trim().toLowerCase();
    if (policy.account && /^[a-z0-9_]{3,32}$/.test(username)) {
      keys.push(key(action + ":account", username));
      rules.push(...policy.account);
    }
    if (!keys.length) return 0;
    try {
      const retry = await redis.eval(consume, keys.length, ...keys, ...rules);
      if (typeof retry !== "number") throw new Error("Invalid rate limiter result");
      return retry;
    } catch {
      throw new HttpError(503, "auth_temporarily_unavailable");
    }
  };
}
