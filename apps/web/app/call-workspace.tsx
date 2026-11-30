"use client";

import { memo, useSyncExternalStore, type ComponentProps } from "react";
import type { ConversationSummary } from "@messaging/contracts";
import type { CallController } from "../lib/calls/use-direct-call";
import { CallPanel } from "./direct-call";
import { CallHistory } from "./call-history";
import { Icon } from "./ui";

const noCall = () => null;
const idle = () => false;
const initialHistory = () => 0;

export const CallStartButtons = memo(function CallStartButtons({ call, conversationId, online }: {
  call: CallController;
  conversationId: string;
  online: boolean;
}) {
  const busy = useSyncExternalStore(call.subscribe, call.isBusy, idle);
  return <>
    <button className="icon-button chat-tool" type="button" aria-label="Voice call" title="Voice call"
      disabled={!online || busy} onClick={() => call.start(conversationId, "voice")}><Icon name="phone" /></button>
    <button className="icon-button chat-tool" type="button" aria-label="Video call" title="Video call"
      disabled={!online || busy} onClick={() => call.start(conversationId, "video")}><Icon name="video" /></button>
  </>;
});

export const CallOverlay = memo(function CallOverlay({ call, conversations, userId }: {
  call: CallController;
  conversations: ConversationSummary[];
  userId: string;
}) {
  const view = useSyncExternalStore(call.subscribe, call.getView, noCall);
  if (!view) return null;
  const conversation = conversations.find(row => row.id === view.conversationId);
  const name = conversation?.participants.find(person => person.id !== userId)?.displayName ??
    (conversation ? "Deleted account" : "Chat contact");
  return <CallPanel key={view.callId} call={view} name={name} onAccept={call.accept}
    onEnd={call.end} onResume={call.resume} onCamera={call.camera} />;
});

export function CallHistoryView({ call, ...props }: Omit<ComponentProps<typeof CallHistory>, "calling" | "historyVersion" | "onCall"> & {
  call: CallController;
}) {
  const calling = useSyncExternalStore(call.subscribe, call.isBusy, idle);
  const historyVersion = useSyncExternalStore(call.subscribe, call.getHistoryVersion, initialHistory);
  return <CallHistory {...props} calling={calling} historyVersion={historyVersion} onCall={call.start} />;
}
