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

export function createReceiptLabeler(positions: ReadonlyMap<string, string>, reads: ConversationReadCursorView[],
  deliveries: DeliveryCursor[], participantIds: string[], group: boolean) {
  if (!reads.length && !deliveries.length) return () => "Sent";
  const peers = new Set(participantIds);
  const delivered = new Map(deliveries.filter(row => peers.has(row.userId)).map(row => [row.userId, row]));
  const deliveredPositions = [...delivered.values()].flatMap(row => row.lastDeliveredPosition ? [row.lastDeliveredPosition] : []);
  const readBoundaries = reads.flatMap(read => {
    if (!peers.has(read.userId) || !read.lastReadMessageId) return [];
    const delivery = delivered.get(read.userId);
    const position = positions.get(read.lastReadMessageId) ??
      (delivery?.lastDeliveredMessageId === read.lastReadMessageId ? delivery.lastDeliveredPosition : null);
    return [{ id: read.lastReadMessageId, position }];
  });
  return (message: PublicMessage) => {
    let readCount = 0;
    for (const { id, position } of readBoundaries) {
      if (id === message.id || position && comparePosition(position, message.position) >= 0) readCount++;
    }
    if (readCount) return group ? "Read by " + readCount : "Read";
    let deliveredCount = 0;
    for (const position of deliveredPositions) {
      if (comparePosition(position, message.position) >= 0) deliveredCount++;
    }
    return deliveredCount ? group ? "Delivered to " + deliveredCount : "Delivered" : "Sent";
  };
}

export function receiptLabel(message: PublicMessage, positions: ReadonlyMap<string, string>, reads: ConversationReadCursorView[],
  deliveries: DeliveryCursor[], participantIds: string[], group: boolean) {
  return createReceiptLabeler(positions, reads, deliveries, participantIds, group)(message);
}
