import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkSocketContract, rest, socketio } from "../helpers/check-contract.ts";
import { httpAction, socketSource } from "../../src/infrastructure/abuse-limits.ts";

const text = (name: string) => readFileSync(new URL("../../src/" + name, import.meta.url), "utf8");
const routes = {
  "app.ts": "",
  "modules/auth/router.ts": "/v1/auth",
  "modules/auth/google-router.ts": "/v1/auth/google",
  "modules/users/router.ts": "/v1/users",
  "modules/conversations/router.ts": "/v1/conversations",
  "modules/messages/router.ts": "/v1/conversations",
  "modules/stories/router.ts": "/v1/stories",
  "modules/notifications/router.ts": "/v1/push",
  "modules/calls/router.ts": "/v1/calls",
  "modules/group-calls/router.ts": "/v1/group-calls",
};

test("checked-in OpenAPI is regenerated from shared contracts and covers the REST router", () => {
  const result = spawnSync(process.execPath, ["scripts/contracts.mjs", "--check"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(rest.openapi, /^3\.1\./);
  const expected = new Set<string>();
  function collect(file: string, prefix: string, source = text(file)) {
    for (const [, verb, name] of source.matchAll(/\b(?:router|app)\.(get|post|put|patch|delete)\("([^"]+)"/g)) {
      expected.add(verb + " " + (prefix + name).replace(/\/$/, "").replace(/:(\w+)/g, "{$1}"));
    }
  }
  for (const [file, prefix] of Object.entries(routes)) collect(file, prefix);
  const admin = text("modules/admin/router.ts").split("export function createAdminRouter");
  collect("modules/admin/router.ts", "/v1/reports", admin[0]);
  collect("modules/admin/router.ts", "/v1/admin", admin[1]);
  const actual = new Set(Object.entries(rest.paths).flatMap(([path, item]) =>
    Object.keys(item as Record<string, unknown>).filter(verb => verb !== "head").map(verb => verb + " " + path)));
  assert.deepEqual([...actual].sort(), [...expected].sort());
  assert.equal(rest.components.securitySchemes.bearerAuth.scheme, "bearer");
  const ids = Object.values(rest.paths).flatMap(item => Object.values(item as Record<string, any>).map(operation => operation.operationId));
  assert.equal(ids.length, new Set(ids).size);
});

test("Socket.IO contract covers all client handlers and validates acknowledgement variants", () => {
  const realtime = text("realtime/gateway.ts") + text("realtime/calls.ts");
  const incoming = [...realtime.matchAll(/\bsocket\.on\("([^"]+)"/g)].map(match => match[1]).filter(event => event !== "disconnect");
  assert.deepEqual(Object.keys(socketio.clientEvents).sort(), [...new Set(incoming)].sort());
  checkSocketContract("clientEvents", "message:send", { ok: false, error: "rate_limited" }, true);
  checkSocketContract("clientEvents", "call:accept", { ok: true }, true);
  assert.throws(() => checkSocketContract("clientEvents", "message:send", { ok: true }, true), /violates message:send/);
  assert.throws(() => checkSocketContract("serverEvents", "call:ended", { callId: 23 }, true), /violates call:ended/);
});

test("rate budgets classify expensive routes and use forwarded sources only through a trusted proxy", () => {
  assert.equal(httpAction("POST", "/v1/conversations/x/messages/y/forward"), "upload");
  assert.equal(httpAction("POST", "/v1/stories/media"), "upload");
  assert.equal(httpAction("POST", "/v1/conversations/invites/preview"), "invite");
  assert.equal(httpAction("GET", "/v1/conversations/x/sync"), "sync");
  const request = { socket: { remoteAddress: "::ffff:127.0.0.1" }, headers: { "x-forwarded-for": "192.0.2.4" } };
  assert.equal(socketSource(request as never, []), "127.0.0.1");
  assert.equal(socketSource(request as never, ["127.0.0.1"]), "192.0.2.4");
});
