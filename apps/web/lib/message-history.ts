import type { PublicMessage } from "@messaging/contracts";

export function mergeMessages(current: PublicMessage[], incoming: PublicMessage[], deleted = new Map<string, string>()) {
  if (!incoming.length && !deleted.size) return current;
  const messages = new Map(current.map(message => [message.id, message]));
  for (const message of incoming) {
    const previous = messages.get(message.id);
    if (previous?.deletedAt && !message.deletedAt) continue;
    if (previous?.editedAt && !message.deletedAt && previous.editedAt > (message.editedAt ?? "")) continue;
    messages.set(message.id, message);
  }
  return [...messages.values()].map(message => {
    const deletion = deleted.get(message.id);
    if (deletion) return { ...message, content: "", attachment: null, reactions: [], deletedAt: deletion, replyTo: null };
    const quote = message.replyTo;
    const quoteDeletion = quote && deleted.get(quote.id);
    return quote && quoteDeletion ? { ...message, replyTo: { ...quote, content: "", deletedAt: quoteDeletion } } : message;
  }).sort((left, right) => {
    if (!left.position || !right.position) {
      if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    }
    if (left.position.length !== right.position.length) return left.position.length - right.position.length;
    return left.position < right.position ? -1 : left.position > right.position ? 1 : 0;
  });
}
