import { createServer } from "node:http";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

export async function startUpstream(origin) {
  const target = new URL(origin);
  if (target.hostname !== "127.0.0.1" || target.protocol !== "http:") throw new Error("Use a disposable loopback RC3 backend");
  const defaultFaults = { authUnavailable: false, refreshUnavailable: false, delayRefresh: false,
    loseMessageResponse: false, historyUnavailable: false, slowHistory: false, messageWriteUnavailable: false, holdUpload: false };
  const faults = { ...defaultFaults };
  const metrics = { refreshes: 0, lostResponses: 0, heldUploads: 0 };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, target);
      if (url.origin !== target.origin || !req.url.startsWith("/") || req.url.startsWith("//")) {
        res.writeHead(400).end();
        return;
      }
      const path = url.pathname;
      if (path === "/__control") {
        if (req.method === "POST") {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const data = JSON.parse(Buffer.concat(chunks).toString());
          for (const key of Object.keys(faults)) if (typeof data[key] === "boolean") faults[key] = data[key];
        }
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(metrics));
        return;
      }
      const history = /\/conversations\/[^/]+\/(messages|sync)$/.test(path) && req.method === "GET";
      const send = /\/conversations\/[^/]+\/(messages|attachments)$/.test(path) && req.method === "POST";
      if (faults.slowHistory && history) await delay(650);
      if (faults.holdUpload && req.method === "POST" && (/\/attachments$/.test(path) || path === "/v1/stories/media")) {
        metrics.heldUploads++;
        await delay(1500);
        if (!req.aborted && !res.destroyed) {
          req.resume();
          res.writeHead(503, { "Content-Type": "application/json" }).end('{"error":"temporarily_unavailable"}');
        }
        return;
      }
      if ((faults.authUnavailable && path === "/v1/auth/me") || (faults.refreshUnavailable && path === "/v1/auth/refresh") ||
          (faults.historyUnavailable && history) || (faults.messageWriteUnavailable && send)) {
        req.resume();
        res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "3", "X-Request-Id": "web-fixture" });
        res.end('{"error":"temporarily_unavailable"}');
        return;
      }
      if (path === "/v1/auth/refresh") metrics.refreshes++;
      const hasBody = req.method !== "GET" && req.method !== "HEAD" && (req.headers["content-length"] || req.headers["transfer-encoding"]);
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string" && !["host", "connection", "transfer-encoding", "accept-encoding"].includes(key)) headers.set(key, value);
      }
      headers.set("Accept-Encoding", "identity");
      const response = await fetch(url, {
        method: req.method, headers, ...(hasBody ? { body: Readable.toWeb(req), duplex: "half" } : {}),
        signal: AbortSignal.timeout(30_000),
      });
      if (faults.delayRefresh && path === "/v1/auth/refresh") await delay(250);
      if (faults.loseMessageResponse && req.method === "POST" && /\/conversations\/[^/]+\/messages$/.test(path) && response.status === 201) {
        faults.loseMessageResponse = false;
        metrics.lostResponses++;
        await response.arrayBuffer();
        res.destroy();
        return;
      }
      const forwarded = Object.fromEntries(response.headers);
      delete forwarded.connection;
      delete forwarded["transfer-encoding"];
      delete forwarded["content-encoding"];
      res.writeHead(response.status, forwarded);
      if (response.body) Readable.fromWeb(response.body).on("error", () => res.destroy()).pipe(res);
      else res.end();
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  return {
    origin: "http://127.0.0.1:" + server.address().port,
    resetFaults: () => Object.assign(faults, defaultFaults),
    close: () => server.close(),
  };
}
