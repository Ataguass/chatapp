import { monitorEventLoopDelay } from "node:perf_hooks";

const maximumSamples = 8192;
const families = ["conversation_members", "direct_conversations", "user_sessions", "user_blocks",
  "message_reactions", "message_deletions", "messages", "attachments", "users"];
type Samples = { count: number; totalMs: number; values: number[] };

export function createPerformanceProfile() {
  const samples = new Map<string, Samples>();
  const eventLoop = monitorEventLoopDelay({ resolution: 20 });
  eventLoop.enable();
  let since = performance.now();
  let cpu = process.cpuUsage();

  function record(name: string, ms: number) {
    const series = samples.get(name) ?? { count: 0, totalMs: 0, values: [] };
    series.values[series.count % maximumSamples] = ms;
    series.count++;
    series.totalMs += ms;
    samples.set(name, series);
  }

  return {
    record,
    query(sql: string, durationMs: number) {
      // Publish only coarse families and elapsed time. Query text and parameters stay private.
      const text = sql.toLowerCase();
      const family = families.find(table => text.includes(table)) ?? "other";
      const operation = /^\s*(select|with|insert|update|delete|begin|commit|rollback)\b/.exec(text)?.[1] ?? "other";
      record(`query.${family}.${operation}`, durationMs);
    },
    take() {
      const cpuUsed = process.cpuUsage(cpu);
      const wallMs = performance.now() - since;
      const measurements = Object.fromEntries([...samples].map(([name, series]) => {
        const sorted = series.values.sort((a, b) => a - b);
        const percentile = (p: number) => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2));
        return [name, { count: series.count, totalMs: Number(series.totalMs.toFixed(2)), sampled: sorted.length,
          p50Ms: percentile(.5), p95Ms: percentile(.95), p99Ms: percentile(.99) }];
      }));
      const result = { measurements, wallMs, cpuPercent: (cpuUsed.user + cpuUsed.system) / wallMs / 10,
        rssBytes: process.memoryUsage.rss(), eventLoopP95Ms: eventLoop.percentile(95) / 1e6 };
      samples.clear();
      eventLoop.reset();
      since = performance.now();
      cpu = process.cpuUsage();
      return result;
    },
    close() { eventLoop.disable(); },
  };
}

export type PerformanceProfile = ReturnType<typeof createPerformanceProfile>;
