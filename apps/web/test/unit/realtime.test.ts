import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { ApiError } from "../../lib/http-error.ts";
import { manageRealtime, type ConnectionState } from "../../lib/realtime-connection.ts";

class Transport extends EventEmitter {
  connected = false;
  auth: { token?: string } = {};
  connections = 0;
  connect() { this.connections++; return this; }
  disconnect() { this.connected = false; this.emit("disconnect"); return this; }
  timeout() { return { emitWithAck: async () => ({ ok: true }) }; }
}

test("a failed first token request backs off and a dropped transport rejoins with a fresh token", async () => {
  const socket = new Transport();
  const statuses: ConnectionState[] = [];
  const scheduled: { callback: () => void; delay: number }[] = [];
  let acquired = 0;
  const connection = manageRealtime({
    socket, attempts: [10, 20], online: () => true, onState: state => statuses.push(state),
    schedule: (callback, delay) => {
      const item = { callback, delay };
      scheduled.push(item);
      return () => { const i = scheduled.indexOf(item); if (i >= 0) scheduled.splice(i, 1); };
    },
    acquire: async () => {
      acquired++;
      if (acquired === 1) throw new ApiError(503, "service_unavailable");
      return { accessToken: "token-" + acquired, accessExpiresAt: Date.now() + 900_000 };
    },
    confirmSession: () => undefined,
  });
  await connection.start();
  assert.deepEqual(statuses, ["connecting", "reconnecting"]);
  assert.equal(scheduled[0].delay, 10);
  scheduled.shift()?.callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(socket.auth.token, "token-2");
  socket.connected = true;
  socket.emit("connect");
  assert.equal(statuses.at(-1), "connected");
  socket.disconnect();
  assert.equal(statuses.at(-1), "reconnecting");
  scheduled.shift()?.callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(socket.auth.token, "token-3");
  assert.equal(socket.connections, 2);
  connection.stop();
  assert.equal(scheduled.length, 0);
});
