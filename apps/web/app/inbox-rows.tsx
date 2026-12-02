"use client";

import { memo } from "react";
import type { ConversationSummary, PublicMessage } from "@messaging/contracts";
import { timeLabel } from "./message-row";
import { Avatar, Icon } from "./ui";

export type InboxEntry = {
  id: string;
  type: ConversationSummary["type"];
  name: string;
  avatar?: string | null;
  createdAt: string;
  searchName: string;
  searchSubtitle: string;
};

export const InboxRows = memo(function InboxRows({ entries, selectedId, timelines, drafts, unread, muted, typingId, typingText, onSelect }: {
  entries: InboxEntry[];
  selectedId: string | null;
  timelines: Record<string, PublicMessage[]>;
  drafts: Record<string, { content: string }>;
  unread: Record<string, number>;
  muted: Record<string, boolean>;
  typingId: string | null;
  typingText: string | null;
  onSelect: (id: string) => void;
}) {
  const ordered = entries.map(entry => {
    const latest = timelines[entry.id]?.at(-1);
    return { entry, latest, activity: Date.parse(latest?.createdAt ?? entry.createdAt) };
  }).sort((left, right) => right.activity - left.activity);

  return ordered.map(({ entry: { id, type, name, avatar }, latest }) => {
    const preview = latest?.deletedAt ? "Message deleted" : latest?.content || latest?.attachment?.fileName ||
      (type === "group" ? "Group conversation" : "Start a conversation");
    return <InboxRow key={id} id={id} name={name} avatar={avatar} selected={selectedId === id}
      preview={preview} time={latest?.createdAt} draft={drafts[id]?.content.trim()} unread={unread[id]}
      muted={muted[id]} typing={typingId === id ? typingText : null} onSelect={onSelect} />;
  });
});

const InboxRow = memo(function InboxRow({ id, name, avatar, selected, preview, time, draft, unread, muted, typing, onSelect }: {
  id: string;
  name: string;
  avatar?: string | null;
  selected: boolean;
  preview: string;
  time?: string;
  draft?: string;
  unread?: number;
  muted?: boolean;
  typing: string | null;
  onSelect: (id: string) => void;
}) {
  return <div role="listitem"><button className={selected ? "conversation-row selected" : "conversation-row"} type="button"
    aria-current={selected ? "true" : undefined} onClick={() => onSelect(id)}>
    <Avatar name={name} src={avatar} size="lg" />
    <span className="conversation-copy">
      <span className="conversation-title">{name}</span>
      <span className={`conversation-preview${draft ? " is-draft" : typing ? " is-typing" : ""}`}>{draft ? "Draft · " + draft : typing ?? preview}</span>
    </span>
    <span className="conversation-meta">
      <span className="conversation-meta-top">
        {muted && <span className="inbox-muted" role="img" aria-label="Notifications muted" title="Notifications muted"><Icon name="mute" size={14} /></span>}
        {time && <time dateTime={time}>{timeLabel(time)}</time>}
      </span>
      {unread ? <b className="unread-count" aria-label={unread + " unread"}>{unread}</b> : null}
    </span>
  </button></div>;
});
