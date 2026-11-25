import assert from "node:assert/strict";
import type { AuthSessionResponse, MessageSyncPage, PublicMessage, RealtimeAck } from "@messaging/contracts";

export class NativeApi {
  readonly origin: string;
  session?: AuthSessionResponse;
  #refresh?: Promise<AuthSessionResponse>;

  constructor(origin: string) { this.origin = origin; }

  request(path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) {
    return fetch(this.origin + "/v1" + path, {
      method,
      headers: { ...(this.session ? { Authorization: "Bearer " + this.session.accessToken } : {}),
        ...(body === undefined || body instanceof Uint8Array ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
  }

  async json<T = any>(path: string, method = "GET", body?: unknown, status = 200): Promise<T> {
    const response = await this.request(path, method, body);
    assert.equal(response.status, status, method + " " + path);
    return status === 204 ? undefined as T : response.json() as Promise<T>;
  }

  refresh() {
    assert.ok(this.session);
    const saved = this.session.refreshToken;
    this.#refresh ??= this.json<AuthSessionResponse>("/auth/refresh", "POST", { refreshToken: saved })
      .then(session => { this.session = session; return session; }).finally(() => { this.#refresh = undefined; });
    return this.#refresh;
  }

  connect() {
    assert.ok(this.session);
    return connectNative(this.origin, this.session.accessToken);
  }
}

export async function connectNative(origin: string, token: string) {
  const url = new URL("/socket.io/?EIO=4&transport=websocket", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url);
  const inbox: string[] = [];
  const changes = new EventTarget();
  let sequence = 0;
  socket.addEventListener("message", ({ data }) => {
    const frame = String(data);
    if (frame.startsWith("0")) socket.send("40" + JSON.stringify({ token }));
    else if (frame === "2") socket.send("3");
    else {
      inbox.push(frame);
      if (inbox.length > 256) inbox.shift();
      changes.dispatchEvent(new Event("frame"));
    }
  });
  function take(match: (frame: string) => boolean) {
    return new Promise<string>((resolve, reject) => {
      function cleanup() {
        clearTimeout(timer);
        changes.removeEventListener("frame", check);
        socket.removeEventListener("close", closed);
        socket.removeEventListener("error", closed);
      }
      function closed() { cleanup(); reject(new Error("Socket closed while waiting for frame")); }
      function check() {
        const found = inbox.findIndex(match);
        if (found >= 0) {
          cleanup();
          resolve(inbox.splice(found, 1)[0]);
        }
      }
      const timer = setTimeout(() => { cleanup(); reject(new Error("Timed out waiting for Socket.IO frame")); }, 3_000);
      changes.addEventListener("frame", check);
      socket.addEventListener("close", closed);
      socket.addEventListener("error", closed);
      check();
    });
  }
  try {
    const handshake = await take(frame => frame.startsWith("40") || frame.startsWith("44"));
    if (handshake.startsWith("44")) throw new Error(JSON.parse(handshake.slice(2)).message);
  } catch (error) {
    socket.close();
    throw error;
  }
  return {
    close() { socket.close(); },
    closed() {
      if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
      return new Promise<void>(resolve => socket.addEventListener("close", () => resolve(), { once: true }));
    },
    emit(event: string, payload: unknown) { socket.send("42" + JSON.stringify([event, payload])); },
    async ack<T = unknown>(event: string, payload: unknown): Promise<RealtimeAck<T>> {
      const id = String(++sequence);
      socket.send("42" + id + JSON.stringify([event, payload]));
      const frame = await take(value => value.startsWith("43" + id + "["));
      return JSON.parse(frame.slice(2 + id.length))[0];
    },
    async event<T = any>(name: string): Promise<T> {
      const prefix = "42[" + JSON.stringify(name) + ",";
      return JSON.parse((await take(frame => frame.startsWith(prefix))).slice(2))[1];
    },
  };
}

export class MessageProjection {
  #messages = new Map<string, PublicMessage>();

  sync(page: MessageSyncPage) {
    for (const message of page.messages) this.#messages.set(message.id, message);
    for (const id of page.removedMessageIds) this.#messages.delete(id);
  }

  observe(message: PublicMessage) {
    if (!this.#messages.has(message.id)) this.#messages.set(message.id, message);
  }

  ordered() {
    return [...this.#messages.values()].sort((a, b) => BigInt(a.position) < BigInt(b.position) ? -1 :
      BigInt(a.position) > BigInt(b.position) ? 1 : 0);
  }
}
