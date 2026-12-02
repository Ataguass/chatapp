import assert from "node:assert/strict";
import { test } from "node:test";
import type { PublicMessage } from "@messaging/contracts";
import { partitionTimeline } from "../../lib/timeline-chunks.ts";

function message(position: string, id = position): PublicMessage {
  return { id, position } as PublicMessage;
}

test("earlier pages leave complete timeline partitions stable and preserve their order", () => {
  const later = Array.from({ length: 250 }, (_, index) => message(String(index + 100)));
  const older = Array.from({ length: 50 }, (_, index) => message(String(index + 50)));
  const previous = partitionTimeline(later);
  const next = partitionTimeline([...older, ...later]);
  assert.deepEqual(next.slice(1).map(chunk => chunk.key), previous.map(chunk => chunk.key));
  assert.deepEqual(next.slice(1).map(chunk => chunk.messages), previous.map(chunk => chunk.messages));
  assert.equal(next[1].previous, older.at(-1));
  assert.equal(next[2].previous, later[99]);
  assert.deepEqual(next.flatMap(chunk => chunk.messages), [...older, ...later]);
});

test("positionless and mixed-order rows keep their natural order and distinct render keys", () => {
  const rows = [message("150"), message("", "legacy"), message("151"), message("99"), message("190")];
  const chunks = partitionTimeline(rows);
  assert.equal(new Set(chunks.map(chunk => chunk.key)).size, chunks.length);
  assert.deepEqual(chunks.flatMap(chunk => chunk.messages), rows);
  assert.equal(chunks[2].previous?.id, "legacy");
});
