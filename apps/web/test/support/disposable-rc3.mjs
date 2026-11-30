import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { backend } from "./accounts.mjs";

const docker = promisify(execFile);

function container(service, fallback) {
  assert.equal(backend, "http://127.0.0.1:14480");
  const project = process.env.WEB_TEST_RC3_PROJECT ?? fallback;
  assert.match(project, /^chatapp-web(?:[567]-verification|-ci)$/);
  return project + "-" + service + "-1";
}

export function updateFixture(statement, fallback) {
  const database = container("postgres", fallback);
  if (process.env.WEB_TEST_DB_CONTAINER) {
    assert.match(process.env.WEB_TEST_DB_CONTAINER, /^chatapp-web(?:[567]-verification|-ci)-postgres-1$/);
  }
  return docker("docker", ["exec", process.env.WEB_TEST_DB_CONTAINER ?? database,
    "psql", "-U", "messaging", "-d", "messaging", "-v", "ON_ERROR_STOP=1", "-c", statement], { windowsHide: true });
}

export function restartFixtureApi(fallback) {
  return docker("docker", ["restart", container("api", fallback)], { windowsHide: true });
}
