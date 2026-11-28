import type { PublicMessage } from "@messaging/contracts";

type MessageInput = { conversationId: string; content: string; replyToMessageId?: string; file?: File };
export type MessageAttempt = MessageInput & { clientMessageId: string };
export type OutboxEntry =
  | (MessageAttempt & { status: "pending" | "failed" })
  | (MessageAttempt & { status: "sent"; message: PublicMessage });

export function createMessageAttempt(input: MessageInput): MessageAttempt {
  return { ...input, clientMessageId: crypto.randomUUID() };
}

export async function sendAttempt(attempt: MessageAttempt, sender: (attempt: MessageAttempt) => Promise<PublicMessage>,
  update: (entry: OutboxEntry) => void) {
  update({ ...attempt, status: "pending" });
  try {
    const message = await sender(attempt);
    update({ ...attempt, status: "sent", message });
    return message;
  } catch (error) {
    update({ ...attempt, status: "failed" });
    throw error;
  }
}
