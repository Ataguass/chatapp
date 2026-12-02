import type { PublicMessage } from "@messaging/contracts";

export type TimelineChunk = {
  key: string;
  messages: PublicMessage[];
  previous?: PublicMessage;
};

export function partitionTimeline(messages: PublicMessage[]) {
  const chunks: TimelineChunk[] = [];
  const occurrences = new Map<string, number>();
  let bucket: string | undefined;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    // A position-derived bucket does not shift when older history is prepended.
    const nextBucket = message.position ? "p:" + message.position.slice(0, -2) : "id:" + message.id;
    if (bucket !== nextBucket) {
      bucket = nextBucket;
      const occurrence = occurrences.get(bucket) ?? 0;
      occurrences.set(bucket, occurrence + 1);
      chunks.push({ key: bucket + ":" + occurrence, messages: [], previous: messages[index - 1] });
    }
    chunks[chunks.length - 1].messages.push(message);
  }
  return chunks;
}
