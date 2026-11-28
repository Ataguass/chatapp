import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export const web = process.env.WEB_TEST_ORIGIN;
export const upstream = process.env.WEB_TEST_UPSTREAM;
export const backend = process.env.RC3_API_URL;

export function account() {
  return { username: "web_" + randomUUID().replaceAll("-", "").slice(0, 16), password: "Audit-" + randomUUID() };
}

export async function control(data = {}) {
  const response = await fetch(upstream + "/__control", { method: "POST", body: JSON.stringify(data) });
  assert.equal(response.status, 200);
  return response.json();
}

async function jsonRequest(url, method, body, headers) {
  return fetch(url, {
    method, headers: { ...headers, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
}

export function gateway(path, method = "GET", body, cookie) {
  return jsonRequest(web + "/api/" + path, method, body, { Origin: web, ...(cookie ? { Cookie: cookie } : {}) });
}

export function native(path, method = "GET", body, token) {
  return jsonRequest(backend + "/v1/" + path, method, body, token ? { Authorization: "Bearer " + token } : {});
}

export async function registerNative(values = account()) {
  const res = await native("auth/register", "POST", { ...values, platform: "desktop", deviceName: "Disposable test" });
  assert.equal(res.status, 201);
  return res.json();
}

export async function registerWeb(values = account()) {
  const response = await gateway("session", "POST", { action: "register", ...values });
  assert.equal(response.status, 201);
  const cookies = Object.fromEntries(response.headers.getSetCookie().map(line => line.split(";", 1)[0].split("=")));
  return { user: await response.json(), cookies };
}

export const cookieHeader = cookies => Object.entries(cookies).map(([key, value]) => key + "=" + value).join("; ");
