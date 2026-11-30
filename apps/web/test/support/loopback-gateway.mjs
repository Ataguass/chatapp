import { once } from "node:events";
import { request } from "node:http";
import { createServer } from "node:https";

function assertOrigin(origin, protocol) {
  const url = new URL(origin);
  if (url.origin !== origin || url.protocol !== protocol || url.hostname !== "127.0.0.1" || Number(url.port) < 1024)
    throw new Error("Use explicit test ports on the IPv4 loopback interface");
  return url;
}

export async function startLoopbackGateway({ origin, backend, renderer, key, cert }) {
  const listener = assertOrigin(origin, "https:");
  const api = assertOrigin(backend, "http:");
  const next = assertOrigin(renderer, "http:");
  if (new Set([listener.port, api.port, next.port]).size !== 3) throw new Error("Fixture ports must differ");

  const options = (incoming, target) => ({ hostname: target.hostname, port: target.port,
    path: incoming.url, method: incoming.method, headers: incoming.headers });
  const isSocket = incoming => /^\/socket\.io(?:[/?]|$)/.test(incoming.url);
  const server = createServer({ key, cert }, (incoming, response) => {
    const upstream = request(options(incoming, isSocket(incoming) ? api : next), result => {
      response.writeHead(result.statusCode, result.headers);
      result.pipe(response);
    });
    upstream.on("error", () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    response.on("close", () => upstream.destroy());
    incoming.pipe(upstream);
  });
  const clients = new Set();
  server.on("connection", socket => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
  });
  server.on("upgrade", (incoming, socket, head) => {
    if (!isSocket(incoming)) { socket.destroy(); return; }
    const upstream = request(options(incoming, api));
    upstream.on("response", result => { result.destroy(); socket.destroy(); });
    upstream.on("error", () => socket.destroy());
    upstream.on("upgrade", (response, remote, extra) => {
      const headers = response.rawHeaders.reduce((rows, value, index, values) => {
        if (index % 2 === 0) rows.push(value + ": " + values[index + 1]);
        return rows;
      }, []);
      socket.write("HTTP/1.1 " + response.statusCode + " " + response.statusMessage + "\r\n" + headers.join("\r\n") + "\r\n\r\n");
      if (extra.length) socket.write(extra);
      if (head.length) remote.write(head);
      socket.pipe(remote).pipe(socket);
      socket.once("error", () => remote.destroy());
      remote.once("error", () => socket.destroy());
      socket.once("close", () => remote.destroy());
      remote.once("close", () => socket.destroy());
    });
    upstream.end();
  });
  server.listen(Number(listener.port), listener.hostname);
  await once(server, "listening");
  return {
    async close() {
      for (const socket of clients) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
