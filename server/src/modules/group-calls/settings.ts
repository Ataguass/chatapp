import { readFileSync } from "node:fs";

export type GroupCallLimits = {
  active: number;
  participants: number;
  lifetimeSeconds: number;
  idleSeconds: number;
  reconnectSeconds: number;
  tokenSeconds: number;
  startsPerMinute: number;
  tokenIntervalSeconds: number;
};

export const groupCallDefaults: GroupCallLimits = {
  active: 1, participants: 6, lifetimeSeconds: 3600, idleSeconds: 60, reconnectSeconds: 25,
  tokenSeconds: 45, startsPerMinute: 2, tokenIntervalSeconds: 2,
};

type Env = Readonly<Record<string, string | undefined>>;

export function groupCallSettings(env: Env) {
  const flag = env.GROUP_CALLS_ENABLED ?? "false";
  if (flag !== "true" && flag !== "false") throw new Error("Invalid GROUP_CALLS_ENABLED");
  if (flag === "false") return { enabled: false as const, limits: groupCallDefaults };
  function setting(key: string, fallback: number, low: number, high: number) {
    const raw = env[key] ?? String(fallback);
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isInteger(n) || n < low || n > high) throw new Error(`Invalid ${key}`);
    return n;
  }
  function url(key: string, protocols: string[]) {
    try {
      const u = new URL(env[key] ?? "");
      if (!protocols.includes(u.protocol) || u.username || u.password || u.search || u.hash || u.pathname !== "/") throw new Error();
      return u.origin;
    } catch { throw new Error(`Invalid ${key}`); }
  }
  function secret(key: string, min: number) {
    try {
      const value = readFileSync(env[key] ?? "", "utf8").trim();
      if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length < min || value.length > 256) throw new Error();
      return value;
    } catch { throw new Error(`Invalid ${key}`); }
  }
  const defaults = groupCallDefaults;
  return {
    enabled: true as const,
    internalUrl: url("LIVEKIT_INTERNAL_URL", ["https:", "http:"]),
    publicUrl: url("LIVEKIT_PUBLIC_URL", env.NODE_ENV === "production" ? ["wss:"] : ["wss:", "ws:"]),
    apiKey: secret("LIVEKIT_API_KEY_FILE", 6), apiSecret: secret("LIVEKIT_API_SECRET_FILE", 32),
    limits: {
      active: setting("GROUP_CALL_MAX_ACTIVE", defaults.active, 1, 10),
      participants: setting("GROUP_CALL_MAX_PARTICIPANTS", defaults.participants, 2, 20),
      lifetimeSeconds: setting("GROUP_CALL_LIFETIME_SECONDS", defaults.lifetimeSeconds, 60, 14400),
      idleSeconds: setting("GROUP_CALL_IDLE_SECONDS", defaults.idleSeconds, 15, 300),
      reconnectSeconds: setting("GROUP_CALL_RECONNECT_SECONDS", defaults.reconnectSeconds, 5, 120),
      tokenSeconds: setting("GROUP_CALL_JOIN_TOKEN_SECONDS", defaults.tokenSeconds, 10, 90),
      startsPerMinute: setting("GROUP_CALL_STARTS_PER_MINUTE", defaults.startsPerMinute, 1, 12),
      tokenIntervalSeconds: setting("GROUP_CALL_TOKEN_INTERVAL_SECONDS", defaults.tokenIntervalSeconds, 1, 15),
    },
  };
}
