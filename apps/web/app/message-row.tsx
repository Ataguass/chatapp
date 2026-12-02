"use client";

import { Fragment, memo, useMemo } from "react";
import type { ConversationReadCursorView, ConversationSummary, DeliveryCursor, PublicMessage } from "@messaging/contracts";
import { createReceiptLabeler } from "../lib/conversation-signals";
import { formatMediaSize, privateMediaUrl } from "../lib/media";
import { partitionTimeline, type TimelineChunk } from "../lib/timeline-chunks";
import { Avatar, Icon } from "./ui";

const timeFormatter = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "long" });

export function timeLabel(value: string) {
  return timeFormatter.format(new Date(value));
}

type TimelineProps = {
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
};

export const TimelineMessages = memo(function TimelineMessages({ messages, conversation, userId, checkedIds,
  selecting, working, reads, deliveries, onToggle, onActions, onOpenMedia }: TimelineProps) {
  const participants = useMemo(() => new Map(conversation.participants.map(person => [person.id, person.displayName])),
    [conversation.participants]);
  const peers = useMemo(() => [...participants.keys()].filter(id => id !== userId), [participants, userId]);
  const positions = useMemo(() => new Map(messages.map(message => [message.id, message.position])), [messages]);
  const receipt = useMemo(() => createReceiptLabeler(positions, reads, deliveries, peers, conversation.type === "group"),
    [positions, reads, deliveries, peers, conversation.type]);
  const checked = useMemo(() => new Set(checkedIds), [checkedIds]);
  const chunks = useMemo(() => partitionTimeline(messages), [messages]);
  return chunks.map(chunk => <TimelineChunkRows key={chunk.key} chunk={chunk} participants={participants}
    userId={userId} group={conversation.type === "group"} receipt={receipt} checked={checked} selecting={selecting}
    working={working} onToggle={onToggle} onActions={onActions} onOpenMedia={onOpenMedia} />);
});

type ChunkProps = Pick<TimelineProps, "userId" | "selecting" | "working" | "onToggle" | "onActions" | "onOpenMedia"> & {
  chunk: TimelineChunk;
  participants: ReadonlyMap<string, string>;
  receipt: (message: PublicMessage) => string;
  checked: ReadonlySet<string>;
  group: boolean;
};

function sameChunk(left: ChunkProps, right: ChunkProps) {
  if (left.participants !== right.participants || left.userId !== right.userId || left.group !== right.group ||
    left.selecting !== right.selecting || left.working !== right.working || left.onToggle !== right.onToggle ||
    left.onActions !== right.onActions || left.onOpenMedia !== right.onOpenMedia) return false;
  const before = left.chunk.previous;
  const after = right.chunk.previous;
  if (before?.createdAt !== after?.createdAt || before?.senderId !== after?.senderId) return false;
  const rows = left.chunk.messages;
  if (rows.length !== right.chunk.messages.length) return false;
  return rows.every((message, index) => message === right.chunk.messages[index] &&
    (left.checked === right.checked || left.checked.has(message.id) === right.checked.has(message.id)) &&
    (left.receipt === right.receipt || message.senderId !== left.userId || left.receipt(message) === right.receipt(message)));
}

const TimelineChunkRows = memo(function TimelineChunkRows({ chunk, participants, userId, group,
  receipt, checked, selecting, working, onToggle, onActions, onOpenMedia }: ChunkProps) {
  let previous = chunk.previous;
  let previousDate = previous ? new Date(previous.createdAt) : undefined;
  return <div className="timeline-chunk">{chunk.messages.map(message => {
    const current = new Date(message.createdAt);
    const newDay = !previousDate || current.getFullYear() !== previousDate.getFullYear() ||
      current.getMonth() !== previousDate.getMonth() || current.getDate() !== previousDate.getDate();
    const grouped = !newDay && previous?.senderId === message.senderId &&
      Math.abs(current.getTime() - previousDate!.getTime()) < 5 * 60_000;
    previous = message;
    previousDate = current;
    const replySender = message.replyTo?.senderId;
    return <Fragment key={message.id}>
      {newDay && <div className="chat-date"><span>{dateFormatter.format(current)}</span></div>}
      <MessageRow message={message} mine={message.senderId === userId} author={participants.get(message.senderId) ?? "Deleted account"}
        receipt={message.senderId === userId ? receipt(message) : "Sent"}
        group={group} grouped={grouped} selecting={selecting} checked={checked.has(message.id)}
        working={working} replyAuthor={replySender === userId ? "You" : participants.get(replySender ?? "") ?? "Message"}
        onToggle={onToggle} onActions={onActions} onOpenMedia={onOpenMedia} />
    </Fragment>;
  })}</div>;
}, sameChunk);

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
  const inlineTime = !attachment && !message.deletedAt && !message.replyTo && !message.forwarded &&
    !message.reactions?.length && !!message.content && message.content.length <= 96 && !message.content.includes("\n");
  return <article className={`message-line ${mine ? "mine" : "theirs"}${checked ? " message-selected" : ""}${grouped ? " is-grouped" : ""}`}
    onContextMenu={event => {
      if (selecting || working || message.deletedAt || window.getSelection()?.toString() ||
        event.target instanceof Element && event.target.closest("a")) return;
      event.preventDefault();
      event.currentTarget.querySelector<HTMLButtonElement>(".message-menu")?.focus();
      onActions(message);
    }}>
    {selecting && !message.deletedAt && <label className="message-checkbox"><input type="checkbox" checked={checked} onChange={() => onToggle(message.id)} aria-label={`Select message at ${time}`} /></label>}
    {!selecting && !message.deletedAt && <button className="icon-button message-menu" type="button" title="Message actions"
      aria-label={`Message actions at ${time}`} aria-haspopup="dialog" disabled={working} onClick={() => onActions(message)}><Icon name="more" size={17} /></button>}
    {!mine && group && <span className="message-avatar" aria-hidden={grouped || undefined}><Avatar name={author} size="sm" /></span>}
    <div className="message-stack">
      {!mine && group && !grouped && <span className="message-author">{author}</span>}
      <div className={`message-bubble${inlineTime ? " with-inline-time" : ""}`}>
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
        <span className="message-time">{message.editedAt && !message.deletedAt && <span>Edited</span>}<time dateTime={message.createdAt}>{time}</time>{mine && <ReceiptMark label={receipt} />}</span>
      </div>
    </div>
  </article>;
});

function ReceiptMark({ label }: { label: string }) {
  const read = label.startsWith("Read");
  const double = read || label.startsWith("Delivered");
  return <span className={`message-check${read ? " is-read" : ""}`} role="img" title={label} aria-label={label}>
    <svg aria-hidden="true" viewBox="0 0 20 14" width="17" height="13" fill="none" stroke="currentColor" strokeWidth="1.7"
      strokeLinecap="round" strokeLinejoin="round">
      <path d={double ? "m1.5 7 3 3 6-6m-2 3 3 3 6-6" : "m4.5 7 3 3 6-6"} />
      {read && <circle cx="17" cy="11" r="1.3" fill="currentColor" stroke="none" />}
    </svg>
  </span>;
}
