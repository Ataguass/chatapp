"use client";

import { Fragment, memo, useMemo } from "react";
import type { ConversationReadCursorView, ConversationSummary, DeliveryCursor, PublicMessage } from "@messaging/contracts";
import { createReceiptLabeler } from "../lib/conversation-signals";
import { formatMediaSize, privateMediaUrl } from "../lib/media";
import { Avatar, Icon } from "./ui";

const timeFormatter = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "long" });

export function timeLabel(value: string) {
  return timeFormatter.format(new Date(value));
}

export const TimelineMessages = memo(function TimelineMessages({ messages, conversation, userId, checkedIds, selecting, working, reads, deliveries, onToggle, onActions, onOpenMedia }: {
  messages: PublicMessage[];
  conversation: ConversationSummary;
  userId: string;
  checkedIds: string[];
  selecting: boolean;
  working: boolean;
  reads: ConversationReadCursorView[];
  deliveries: DeliveryCursor[];
  onToggle: (id: string) => void;
  onActions: (message: PublicMessage) => void;
  onOpenMedia: (id: string) => void;
}) {
  const participants = useMemo(() => new Map(conversation.participants.map(person => [person.id, person.displayName])),
    [conversation.participants]);
  const peers = useMemo(() => [...participants.keys()].filter(id => id !== userId), [participants, userId]);
  const positions = useMemo(() => new Map(messages.map(message => [message.id, message.position])), [messages]);
  const receipt = useMemo(() => createReceiptLabeler(positions, reads, deliveries, peers, conversation.type === "group"),
    [positions, reads, deliveries, peers, conversation.type]);
  const checked = useMemo(() => new Set(checkedIds), [checkedIds]);
  const grouping = useMemo(() => groupMessages(messages), [messages]);
  return messages.map((message, index) => {
    const { date, grouped } = grouping[index];
    const replySender = message.replyTo?.senderId;
    return <Fragment key={message.id}>
      {date && <div className="chat-date"><span>{date}</span></div>}
      <MessageRow message={message} mine={message.senderId === userId} author={participants.get(message.senderId) ?? "Deleted account"}
        receipt={message.senderId === userId ? receipt(message) : "Sent"}
        group={conversation.type === "group"} grouped={grouped} selecting={selecting} checked={checked.has(message.id)}
        working={working} replyAuthor={replySender === userId ? "You" : participants.get(replySender ?? "") ?? "Message"}
        onToggle={onToggle} onActions={onActions} onOpenMedia={onOpenMedia} />
    </Fragment>;
  });
});

function groupMessages(messages: PublicMessage[]) {
  let previousDay: number | undefined;
  let previousTime = 0;
  let previousSender: string | undefined;
  return messages.map(message => {
    const date = new Date(message.createdAt);
    const day = (date.getFullYear() * 12 + date.getMonth()) * 32 + date.getDate();
    const time = date.getTime();
    const newDay = day !== previousDay;
    const grouped = !newDay && previousSender === message.senderId && Math.abs(time - previousTime) < 5 * 60_000;
    previousDay = day;
    previousTime = time;
    previousSender = message.senderId;
    return { date: newDay ? dateFormatter.format(date) : null, grouped };
  });
}

const MessageRow = memo(function MessageRow({ message, mine, author, group, grouped, selecting, checked, working, replyAuthor, receipt, onToggle, onActions, onOpenMedia }: {
  message: PublicMessage;
  mine: boolean;
  author: string;
  group: boolean;
  grouped: boolean;
  selecting: boolean;
  checked: boolean;
  working: boolean;
  replyAuthor: string;
  receipt: string;
  onToggle: (id: string) => void;
  onActions: (message: PublicMessage) => void;
  onOpenMedia: (id: string) => void;
}) {
  const attachment = !message.deletedAt ? message.attachment : null;
  const download = attachment ? privateMediaUrl(attachment.downloadPath) : null;
  const time = timeLabel(message.createdAt);
  return <article className={`message-line ${mine ? "mine" : "theirs"}${checked ? " message-selected" : ""}${grouped ? " is-grouped" : ""}`}>
    {selecting && !message.deletedAt && <label className="message-checkbox"><input type="checkbox" checked={checked} onChange={() => onToggle(message.id)} aria-label={`Select message at ${time}`} /></label>}
    {!selecting && !message.deletedAt && <button className="icon-button message-menu" type="button" title="Message actions"
      aria-label={`Message actions at ${time}`} disabled={working} onClick={() => onActions(message)}><Icon name="more" size={17} /></button>}
    {!mine && <span className="message-avatar" aria-hidden={grouped || undefined}><Avatar name={author} size="sm" /></span>}
    <div className="message-stack">
      {!mine && group && !grouped && <span className="message-author">{author}</span>}
      <div className="message-bubble">
        {!message.deletedAt && message.forwarded && <span className="forwarded-label"><Icon name="forward" size={13} /> Forwarded</span>}
        {!message.deletedAt && message.replyTo && <blockquote className="message-reply">
          <strong>{replyAuthor}</strong><span>{message.replyTo.deletedAt ? "Message deleted" : message.replyTo.content || "Attachment"}</span>
        </blockquote>}
        {message.deletedAt ? <em>Message deleted</em> : message.content && <p>{message.content}</p>}
        {attachment && (download ? message.type === "image" || message.type === "video"
          ? <button type="button" className={`attachment-card${message.type === "image" ? " has-preview" : ""}`} aria-label={`View ${attachment.fileName}`}
              onClick={() => onOpenMedia(attachment.id)}>
              {message.type === "image" && <img className="attachment-preview" src={download} alt="" loading="lazy" decoding="async" onError={event => { event.currentTarget.hidden = true; }} />}
              <span className="attachment-icon"><Icon name={message.type === "image" ? "image" : "play"} /></span>
              <span><strong>{attachment.fileName}</strong><small>{formatMediaSize(attachment.sizeBytes)}</small></span>
            </button>
          : <a className="attachment-card" href={download} target="_blank" rel="noreferrer">
              <span className="attachment-icon"><Icon name="paperclip" /></span>
              <span><strong>{attachment.fileName}</strong><small>{attachment.contentType} · {formatMediaSize(attachment.sizeBytes)}</small></span>
            </a> : <small>Attachment unavailable</small>)}
        {!message.deletedAt && message.reactions?.length > 0 && <ul className="message-reactions" aria-label="Reactions">
          {message.reactions.map(({ emoji, count, reactedByMe }) => <li key={emoji} aria-label={`${emoji}, ${count}${reactedByMe ? ", including you" : ""}`}>{emoji} {count}</li>)}
        </ul>}
        <span className="message-time">{message.editedAt && !message.deletedAt && <span>Edited</span>}<time dateTime={message.createdAt}>{time}</time>{mine && <span className="message-check" role="img" title={receipt} aria-label={receipt}>{receipt === "Sent" ? "✓" : receipt}</span>}</span>
      </div>
    </div>
  </article>;
});
