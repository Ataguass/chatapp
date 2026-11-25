import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (name: string) => JSON.parse(readFileSync(new URL("../../contracts/" + name, import.meta.url), "utf8")) as Record<string, any>;
export const rest = read("openapi.json");
export const socketio = read("socketio.json");

function matches(root: Record<string, any>, entry: Record<string, any>, value: unknown): boolean {
  if (entry.$ref) {
    const target = entry.$ref.slice(2).split("/").reduce((at: any, key: string) => at?.[key], root);
    return !!target && matches(root, target, value);
  }
  if (entry.oneOf && entry.oneOf.filter((part: any) => matches(root, part, value)).length !== 1) return false;
  if (entry.anyOf && !entry.anyOf.some((part: any) => matches(root, part, value))) return false;
  if (entry.allOf && !entry.allOf.every((part: any) => matches(root, part, value))) return false;
  if (Object.hasOwn(entry, "const") && value !== entry.const) return false;
  if (entry.enum && !entry.enum.includes(value)) return false;
  switch (entry.type) {
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      const fields = value as Record<string, unknown>;
      return (!entry.required || entry.required.every((key: string) => Object.hasOwn(fields, key))) &&
        Object.entries(entry.properties ?? {}).every(([key, schema]) =>
          !Object.hasOwn(fields, key) || matches(root, schema as Record<string, any>, fields[key]));
    }
    case "array": return Array.isArray(value) && value.every(item => matches(root, entry.items, item));
    case "integer": return Number.isInteger(value);
    case "null": return value === null;
    case undefined: return true;
    default: return typeof value === entry.type;
  }
}

export function checkHttpContract(method: string, route: string, status: number, payload: unknown) {
  const response = rest.paths[route][method].responses[status];
  const schema = response.content["application/json"].schema;
  assert.ok(matches(rest, schema, payload), "REST response violates " + method + " " + route + " " + status);
}

export function checkSocketContract(direction: "clientEvents" | "serverEvents", event: string, payload: unknown, ack = false) {
  const spec = socketio[direction][event];
  const schema = direction === "serverEvents" ? spec : ack ? spec.acknowledgement : spec.payload;
  assert.ok(schema && matches(socketio, schema, payload), "Socket.IO payload violates " + event);
}
