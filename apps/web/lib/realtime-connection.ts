import { ApiError } from "./http-error.ts";

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "offline" | "unavailable";
export type SocketCredentials = { accessToken: string; accessExpiresAt: number };

type Transport = {
  connected: boolean;
  auth: unknown;
  connect(): unknown;
  disconnect(): unknown;
  on(event: "connect", listener: () => void): unknown;
  on(event: "disconnect", listener: () => void): unknown;
  on(event: "connect_error", listener: (error: Error) => void): unknown;
  off(event: "connect", listener: () => void): unknown;
  off(event: "disconnect", listener: () => void): unknown;
  off(event: "connect_error", listener: (error: Error) => void): unknown;
  timeout(ms: number): { emitWithAck(event: "session:authenticate", token: string): Promise<{ ok: boolean }> };
};

type Schedule = (job: () => void, delay: number) => () => void;
const scheduleTimeout: Schedule = (job, delay) => {
  const timer = setTimeout(job, delay);
  return () => clearTimeout(timer);
};

export const connectionLabel: Record<ConnectionState, string> = {
  connecting: "Connecting…", connected: "Connected", reconnecting: "Reconnecting…",
  offline: "Offline", unavailable: "Connection unavailable",
};

export function manageRealtime({ socket, acquire, onState, online, confirmSession,
  schedule = scheduleTimeout, attempts = [1000, 2000, 4000, 8000] }: {
  socket: Transport;
  acquire: (refresh: boolean, signal: AbortSignal) => Promise<SocketCredentials>;
  onState: (state: ConnectionState) => void;
  online: () => boolean;
  confirmSession: () => void;
  schedule?: Schedule;
  attempts?: number[];
}) {
  let active = true;
  let failures = 0;
  let inFlight: AbortController | undefined;
  let cancelRetry: (() => void) | undefined;
  let cancelRenewal: (() => void) | undefined;
  let hasConnected = false;

  function retry(error?: unknown) {
    if (!active) return;
    cancelRetry?.();
    if (!online()) { onState("offline"); return; }
    const delay = attempts[failures++];
    if (delay === undefined) {
      onState(socket.connected ? "connected" : "unavailable");
      return;
    }
    if (!socket.connected) onState("reconnecting");
    const retryAfter = error instanceof ApiError ? error.retryAfterMs ?? 0 : 0;
    cancelRetry = schedule(() => {
      cancelRetry = undefined;
      void connect(socket.connected);
    }, Math.min(60_000, Math.max(delay, retryAfter)));
  }

  async function connect(refresh = false) {
    if (!active || inFlight) return;
    if (!online()) { onState("offline"); return; }
    const controller = new AbortController();
    inFlight = controller;
    try {
      const credentials = await acquire(refresh, controller.signal);
      if (!active || controller.signal.aborted) return;
      socket.auth = { token: credentials.accessToken };
      if (socket.connected) {
        const ack = await socket.timeout(4000).emitWithAck("session:authenticate", credentials.accessToken).catch(() => null);
        if (!active || controller.signal.aborted) return;
        if (!ack?.ok) {
          socket.disconnect();
          cancelRetry?.();
          socket.connect();
        } else failures = 0;
      } else socket.connect();
      cancelRenewal?.();
      cancelRenewal = schedule(() => void connect(true), Math.max(1000, credentials.accessExpiresAt - Date.now() - 60_000));
    } catch (error) {
      if (!active || controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) confirmSession();
      retry(error);
    } finally {
      if (inFlight === controller) inFlight = undefined;
    }
  }

  function connected() {
    cancelRetry?.();
    failures = 0;
    hasConnected = true;
    onState("connected");
  }
  function disconnected() {
    cancelRenewal?.();
    retry();
  }
  function connectError(error: Error) {
    cancelRenewal?.();
    if (error.message === "unauthorized") confirmSession();
    retry(error);
  }
  socket.on("connect", connected);
  socket.on("disconnect", disconnected);
  socket.on("connect_error", connectError);

  return {
    start() { onState("connecting"); return connect(); },
    resume() {
      if (socket.connected || !active) return;
      failures = 0;
      cancelRetry?.();
      onState(hasConnected ? "reconnecting" : "connecting");
      void connect();
    },
    offline() {
      cancelRetry?.(); cancelRenewal?.();
      inFlight?.abort(); inFlight = undefined;
      socket.disconnect();
      onState("offline");
    },
    stop() {
      active = false;
      inFlight?.abort();
      cancelRetry?.(); cancelRenewal?.();
      socket.off("connect", connected);
      socket.off("disconnect", disconnected);
      socket.off("connect_error", connectError);
      socket.disconnect();
    },
  };
}
