import type { ConversationReadCursorView, DeliveryCursor, MessageReactionEvent, MessageReactionSummary, PublicMessage } from "@messaging/contracts";

export function applyReaction(previous: MessageReactionSummary[], event: Pick<MessageReactionEvent, "emoji" | "count" | "active" | "userId">, userId: string) {
  const next = previous.filter(item => item.emoji !== event.emoji);
  if (event.count <= 0) return next;
  const prior = previous.find(item => item.emoji === event.emoji);
  return [...next, { emoji: event.emoji, count: event.count,
    reactedByMe: event.userId === userId ? event.active : prior?.reactedByMe ?? false }];
}

export function comparePosition(left: string, right: string) {
  return left.length - right.length || left.localeCompare(right);
}

export function receiptLabel(message: PublicMessage, positions: Map<string, string>, reads: ConversationReadCursorView[],
  deliveries: DeliveryCursor[], participantIds: string[], group: boolean) {
  const peers = new Set(participantIds);
  const delivered = new Map(deliveries.filter(row => peers.has(row.userId)).map(row => [row.userId, row]));
  let readCount = 0;
  for (const read of reads) {
    if (!peers.has(read.userId) || !read.lastReadMessageId) continue;
    const delivery = delivered.get(read.userId);
    const position = positions.get(read.lastReadMessageId) ??
      (delivery?.lastDeliveredMessageId === read.lastReadMessageId ? delivery.lastDeliveredPosition : null);
    if (read.lastReadMessageId === message.id || position && comparePosition(position, message.position) >= 0) readCount++;
  }
  if (readCount) return group ? `Read by ${readCount}` : "Read";
  const deliveredCount = [...delivered.values()].filter(cursor => cursor.lastDeliveredPosition &&
    comparePosition(cursor.lastDeliveredPosition, message.position) >= 0).length;
  return deliveredCount ? group ? `Delivered to ${deliveredCount}` : "Delivered" : "Sent";
}
