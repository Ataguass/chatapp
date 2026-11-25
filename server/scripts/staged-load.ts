import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { PrismaClient } from "@prisma/client";
import { readConnection } from "../src/config/settings.ts";
import { createAuthService } from "../src/modules/auth/service.ts";
import { createConversationService } from "../src/modules/conversations/service.ts";
import { NativeApi } from "../test/helpers/native-client.ts";

if (process.env.CHATAPP_DISPOSABLE_LOAD !== "1") throw new Error("Use a dedicated disposable database and API");
const origin = process.env.CHATAPP_LOAD_ORIGIN ?? "http://api:4080";
const size = [8, 24, 48];
const durationMs = 8_000;
const db = new PrismaClient({ datasourceUrl: readConnection(process.env, "DATABASE_URL") });
const auth = createAuthService(db);
const clients: NativeApi[] = [];
let conversationId: string | undefined;

function summarize(samples: number[], failures: number, seconds: number) {
  samples.sort((a, b) => a - b);
  const pct = (fraction: number) => samples.length ? Number(samples[Math.ceil(samples.length * fraction) - 1].toFixed(2)) : null;
  return { successes: samples.length, failures, successesPerSecond: Number((samples.length / seconds).toFixed(2)),
    p50ms: pct(.5), p95ms: pct(.95), p99ms: pct(.99) };
}

try {
  const prefix = "bench_" + randomUUID().replaceAll("-", "").slice(0, 10);
  for (let batch = 0; batch < 48; batch += 6) {
    await Promise.all(Array.from({ length: 6 }, async (_, n) => {
      const client = new NativeApi(origin);
      client.session = await auth.register({ username: prefix + "_" + (batch + n), displayName: "Synthetic load user",
        password: "disposable and isolated benchmark password", platform: "android", deviceName: "Load client" });
      clients.push(client);
    }));
  }
  const [owner, ...members] = clients.map(client => client.session!.user.id);
  const group = await createConversationService(db).createGroup(owner, "Disposable load group", members);
  conversationId = group.id;
  const history = "/conversations/" + group.id + "/messages?limit=20";

  for (const count of size) {
    const sockets: Awaited<ReturnType<NativeApi["connect"]>>[] = [];
    try {
      for (const client of clients.slice(0, count)) {
        const socket = await client.connect();
        sockets.push(socket);
        if (!(await socket.ack("conversation:join", { conversationId })).ok) throw new Error("Could not join benchmark group");
      }

      console.log(JSON.stringify({ stage: count, state: "running" }));
      const http: number[] = [], websocket: number[] = [];
      let httpErrors = 0, websocketErrors = 0, peakConnections = 0;
      const start = performance.now();
      const monitor = (async () => {
        while (performance.now() - start < durationMs) {
          const [row] = await db.$queryRaw<{ connections: number }[]>`
            SELECT count(*)::int AS connections FROM pg_stat_activity WHERE datname = current_database()
              AND backend_type = 'client backend' AND usename = 'chatapp_runtime'`;
          peakConnections = Math.max(peakConnections, row.connections);
          await pause(500);
        }
      })();

      await Promise.all(clients.slice(0, count).map(async (client, i) => {
        await pause(Math.floor(i * (900 / count)));
        while (performance.now() - start < durationMs) {
          const cycle = performance.now();
          const message = { conversationId, clientMessageId: randomUUID(), content: "Synthetic benchmark message" };
          await Promise.all([
            client.request(history).then(async response => {
              await response.arrayBuffer();
              if (response.ok) http.push(performance.now() - cycle);
              else httpErrors++;
            }).catch(() => { httpErrors++; }),
            sockets[i].ack("message:send", message).then(ack => {
              if (ack.ok) websocket.push(performance.now() - cycle);
              else websocketErrors++;
            }, () => { websocketErrors++; }),
          ]);
          await pause(Math.max(0, 1000 - (performance.now() - cycle)));
        }
      }));
      await monitor;
      const seconds = (performance.now() - start) / 1000;
      console.log(JSON.stringify({ stage: count, seconds: Number(seconds.toFixed(2)), peakRuntimeDbConnections: peakConnections,
        http: summarize(http, httpErrors, seconds), socketIo: summarize(websocket, websocketErrors, seconds) }));
    } finally {
      await Promise.all(sockets.map(socket => { const closed = socket.closed(); socket.close(); return closed; }));
    }
  }
} finally {
  if (conversationId) {
    await db.message.deleteMany({ where: { conversationId } });
    await db.conversation.deleteMany({ where: { id: conversationId } });
  }
  await db.user.deleteMany({ where: { id: { in: clients.map(client => client.session!.user.id) } } });
  await db.$disconnect();
}
