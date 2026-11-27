import { readFile, statfs } from "node:fs/promises";
import { createServer } from "node:http";
import type { PrismaClient } from "@prisma/client";
import type { Logger } from "./log.ts";
import type { PerformanceProfile } from "./performance.ts";

const bounds = [5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000];
type Latency = { count: number; sum: number; buckets: number[] };
type Sources = {
  ready: () => Promise<boolean>;
  dependencyStatus: () => { postgresql?: boolean; redis?: boolean };
  sockets: () => { authenticated: number; transport: number };
  db: PrismaClient;
  mediaPath: string;
  diskReserve: number;
  backupSuccessFile?: string;
  profile?: PerformanceProfile;
};

export function createOperations(write: Logger) {
  const requests = new Map<string, number>();
  const latencies = new Map<string, Latency>();
  let connected = 0;
  let disconnected = 0;
  let reconnected = 0;
  let budgetRejects = 0;

  const log: Logger = (event, fields) => {
    if (event === "http.request" && fields?.route && fields.status !== undefined && fields.durationMs !== undefined) {
      const key = `route="${fields.route}",status="${Math.floor(fields.status / 100)}xx"`;
      requests.set(key, (requests.get(key) ?? 0) + 1);
      const latency = latencies.get(fields.route) ?? { count: 0, sum: 0, buckets: bounds.map(() => 0) };
      latency.count++;
      latency.sum += fields.durationMs;
      bounds.forEach((bound, i) => { if (fields.durationMs! <= bound) latency.buckets[i]++; });
      latencies.set(fields.route, latency);
    } else if (event === "socket.connected") connected++;
    else if (event === "socket.disconnected") disconnected++;
    else if (event === "socket.reconnected") reconnected++;
    else if (event === "socket.rate_limited") budgetRejects++;
    write(event, fields);
  };

  function listen(port: number, source: Sources) {
    let scraping: Promise<string> | undefined;
    let refreshed = 0;
    let cached = "";
    async function sample() {
      await source.ready();
      const health = source.dependencyStatus();
      const dbSample = health.postgresql ? await source.db.$queryRaw<Array<{ pending: number; connections: number }>>`
        SELECT (SELECT count(*)::int FROM (SELECT 1 FROM message_push_jobs LIMIT 10001) pending) AS pending,
          (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database() AND usename = current_user
            AND backend_type = 'client backend') AS connections`.catch(() => []) : [];
      const disk = await statfs(source.mediaPath, { bigint: true }).catch(() => null);
      const backupStamp = source.backupSuccessFile ? Number(await readFile(source.backupSuccessFile, "utf8").catch(() => "")) : 0;
      const backupAge = Number.isFinite(backupStamp) && backupStamp > 0 ? Math.max(0, Date.now() / 1000 - backupStamp) : -1;
      const current = source.sockets();
      const samples = [
        `chatapp_db_up ${Number(health.postgresql ?? false)}`, `chatapp_redis_up ${Number(health.redis ?? false)}`,
        `chatapp_db_connections ${dbSample[0]?.connections ?? -1}`, `chatapp_push_backlog ${dbSample[0]?.pending ?? -1}`,
        `chatapp_media_free_bytes ${disk ? disk.bavail * disk.bsize : -1}`,
        `chatapp_media_disk_pressure ${disk ? Number(disk.bavail * disk.bsize < BigInt(source.diskReserve)) : -1}`,
        `chatapp_backup_age_seconds ${backupAge}`, `chatapp_socket_connections ${current.authenticated}`,
        `chatapp_socket_transports ${current.transport}`, `chatapp_socket_connect_total ${connected}`,
        `chatapp_socket_disconnect_total ${disconnected}`, `chatapp_socket_reconnect_total ${reconnected}`,
        `chatapp_socket_rate_limited_total ${budgetRejects}`,
      ];
      for (const [key, count] of requests) samples.push(`chatapp_http_requests_total{${key}} ${count}`);
      for (const [route, latency] of latencies) {
        bounds.forEach((bound, i) => samples.push(`chatapp_http_latency_ms_bucket{route="${route}",le="${bound}"} ${latency.buckets[i]}`));
        samples.push(`chatapp_http_latency_ms_bucket{route="${route}",le="+Inf"} ${latency.count}`,
          `chatapp_http_latency_ms_count{route="${route}"} ${latency.count}`,
          `chatapp_http_latency_ms_sum{route="${route}"} ${latency.sum}`);
      }
      cached = samples.join("\n") + "\n";
      refreshed = Date.now();
      return cached;
    }
    const server = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/performance" && source.profile) {
        const sample = source.profile.take();
        void source.db.$metrics.json().then(engine => {
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
            .end(JSON.stringify({ ...sample, engine }));
        }, () => res.writeHead(503).end());
        return;
      }
      if (req.method !== "GET" || req.url !== "/metrics") { res.writeHead(404).end(); return; }
      const result = Date.now() - refreshed < 5_000 ? Promise.resolve(cached) :
        scraping ??= sample().finally(() => { scraping = undefined; });
      void result.then(text => res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4", "Cache-Control": "no-store" }).end(text),
        () => res.writeHead(503).end());
    });
    server.on("error", () => log("operations.listen_failed"));
    server.listen(port, "127.0.0.1");
    return server;
  }
  return { log, listen };
}
