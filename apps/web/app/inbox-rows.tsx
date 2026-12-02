"use client";

import { memo } from "react";
import type { ConversationSummary, PublicMessage } from "@messaging/contracts";
import { timeLabel } from "./message-row";
import { Avatar } from "./ui";

export type InboxEntry = {
  id: string;
  type: ConversationSummary["type"];
  name: string;
  avatar?: string | null;
  createdAt: string;
  searchName: string;
  searchSubtitle: string;
};

export const InboxRows = memo(function InboxRows({ entries, selectedId, timelines, drafts, unread, onSelect }: {
  entries: InboxEntry[];
  selectedId: string | null;
  timelines: Record<string, PublicMessage[]>;
  drafts: Record<string, { content: string }>;
  unread: Record<string, number>;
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
      preview={preview} time={latest?.createdAt} draft={drafts[id]?.content.trim()} unread={unread[id]} onSelect={onSelect} />;
  });
});

const InboxRow = memo(function InboxRow({ id, name, avatar, selected, preview, time, draft, unread, onSelect }: {
  id: string;
  name: string;
  avatar?: string | null;
  selected: boolean;
  preview: string;
  time?: string;
  draft?: string;
  unread?: number;
  onSelect: (id: string) => void;
}) {
  return <div role="listitem"><button className={selected ? "conversation-row selected" : "conversation-row"} type="button"
    aria-current={selected ? "true" : undefined} onClick={() => onSelect(id)}>
    <Avatar name={name} src={avatar} size="lg" />
    <span className="conversation-copy">
      <span className="conversation-title">{name}</span>
      <span className={draft ? "conversation-preview is-draft" : "conversation-preview"}>{draft ? "Draft · " + draft : preview}</span>
    </span>
    <span className="conversation-meta">
      {time && <time dateTime={time}>{timeLabel(time)}</time>}
      {unread ? <b className="unread-count" aria-label={unread + " unread"}>{unread}</b> : null}
    </span>
  </button></div>;
});
