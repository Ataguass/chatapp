"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent } from "react";
import { io, type Socket } from "socket.io-client";
import dynamic from "next/dynamic";
import type { ConversationPage, ConversationReadCursorEvent, ConversationSummary, MessageDeletedEvent, MessagePage, MessageReactionEvent, PublicMessage, PublicUser } from "@messaging/contracts";
import { ChatDialog } from "./chat-dialog";
import { ChatSettings, type ProfileFields } from "./chat-settings";
import { CallHistoryView, CallOverlay, CallStartButtons } from "./call-workspace";
import { ConversationDetails, InvitationDialog } from "./conversation-details";
import { useDirectCall } from "../lib/calls/use-direct-call";
import { mergeMessages } from "../lib/message-history";
import { api } from "../lib/client-api";
import { Avatar, ContextActions, Icon, SkeletonList } from "./ui";
import { ThemePicker } from "./appearance";
import { TimelineMessages } from "./message-row";
import { InboxRows, type InboxEntry } from "./inbox-rows";
import { InboxResize, useInboxWidth } from "./inbox-resize";
import { AuthScreen } from "./auth-screen";
import { authError } from "../lib/user-errors";
import { ApiError } from "../lib/http-error";
import { useSession } from "../lib/use-session";
import { acquireSocketToken, announceBrowserSessionChange, withSessionLock } from "../lib/browser-session";
import { connectionLabel, manageRealtime, type ConnectionState } from "../lib/realtime-connection";
import { createMessageAttempt } from "../lib/message-outbox";
import { useChatQueue } from "../lib/use-chat-queue";
import { applyReaction, comparePosition } from "../lib/conversation-signals";
import { useConversationSignals } from "../lib/use-conversation-signals";
import { syncTimeline } from "../lib/timeline-sync";
import { formatMediaSize, mediaSelectionError, privateMediaUrl } from "../lib/media";
import { UploadProgress, useFilePreview } from "./media-asset";

const noMessages: PublicMessage[] = [];
const acceptedAttachments = "image/jpeg,image/png,image/webp,video/mp4,audio/mpeg,audio/wav,application/pdf";
const StoriesDialog = dynamic(() => import("./stories").then(module => module.StoriesDialog), { ssr: false });
const MediaViewer = dynamic(() => import("./media-viewer").then(module => module.MediaViewer), { ssr: false });
const commonReactions = [["👍", "Thumbs up"], ["❤️", "Heart"], ["😂", "Laugh"], ["🎉", "Celebrate"]] as const;
type ModalMode = "chat" | "group" | null;
type Workspace = "chats" | "calls" | "settings";
const navigation = [
  { view: "chats", label: "Chats", icon: "message" },
  { view: "calls", label: "Calls", icon: "phone" },
  { view: "stories", label: "Stories", icon: "story" },
  { view: "settings", label: "Settings", icon: "settings" },
] as const;
const conversationLink = /^#chat\/([a-f0-9-]{36})$/i;

function conversationName(conversation: ConversationSummary, userId: string) {
  if (conversation.type === "group") return conversation.title || "Untitled group";
  return conversation.participants.find(person => person.id !== userId)?.displayName ?? "Deleted account";
}

function conversationSubtitle(conversation: ConversationSummary, userId: string) {
  if (conversation.type === "group") return `${conversation.participants.length} members`;
  const peer = conversation.participants.find(person => person.id !== userId);
  return peer ? `@${peer.username}` : "Read-only conversation";
}

export default function Home() {
  const session = useSession();
  if (session.status === "checking") return <main className="boot-screen" role="status">
    <span className="brand-mark"><Icon name="message" /></span><span>Checking your session…</span>
  </main>;
  if (!session.user) {
    if (session.status === "unavailable") return <main className="boot-screen">
      <p role="alert">The chat service is temporarily unavailable.</p>
      <button className="primary-button" onClick={() => session.check()}>Try again</button>
    </main>;
    return <AuthScreen notice={session.notice} onAuthenticated={account => {
      session.authenticate(account);
      announceBrowserSessionChange();
    }} />;
  }
  return <ChatWorkspace key={session.user.id} user={session.user} onProfile={session.setUser}
    onSignedOut={session.signOut} sessionUnavailable={session.status === "unavailable"} checkSession={session.check} />;
}

function ChatWorkspace({ user, onProfile, onSignedOut, sessionUnavailable, checkSession }: {
  user: PublicUser; onProfile: (user: PublicUser) => void; onSignedOut: (message?: string) => void;
  sessionUnavailable: boolean; checkSession: () => void;
}) {
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [timelines, setTimelines] = useState<Record<string, PublicMessage[]>>({});
  const [unread, setUnread] = useState<Record<string, number>>({});
  const [membershipVersions, setMembershipVersions] = useState<Record<string, number>>({});
  const unreadIds = useRef(new Map<string, Map<string, string>>());
  const deliveryAttempts = useRef(new Map<string, string>());
  const observedPositions = useRef(new Map<string, string>());
  const [sidebarQuery, setSidebarQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "unread" | "groups">("all");
  const [mutedChats, setMutedChats] = useState<Record<string, boolean>>({});
  const rememberMute = useCallback((id: string, muted: boolean) => {
    setMutedChats(current => current[id] === muted ? current : { ...current, [id]: muted });
  }, []);
  const [inboxWidth, setInboxWidth] = useInboxWidth();
  const [modal, setModal] = useState<ModalMode>(null);
  const [mobileChatOpen, setMobileChatOpen] = useState(false);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState("");
  const [connectionState, setConnectionState] = useState<ConnectionState>("connecting");
  const socketOnline = connectionState === "connected";
  const retryConnection = useRef<() => void>(() => undefined);
  const retryInbox = useRef<() => void>(() => undefined);
  const [inboxState, setInboxState] = useState<"loading" | "ready" | "failed">("loading");
  const [liveSocket, setLiveSocket] = useState<Socket | null>(null);
  const [connectionVersion, setConnectionVersion] = useState(0);
  const [history, setHistory] = useState<Record<string, "loading" | "ready" | "failed" | "unavailable" | "denied">>({});
  const [historyRetry, setHistoryRetry] = useState(0);
  const [workspace, setWorkspace] = useState<Workspace>("chats");
  const [compact, setCompact] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [selectedMessages, setSelectedMessages] = useState<string[]>([]);
  const [deleteTargets, setDeleteTargets] = useState<PublicMessage[]>([]);
  const [messageAction, setMessageAction] = useState<PublicMessage | null>(null);
  const [replyTarget, setReplyTarget] = useState<PublicMessage | null>(null);
  const [forwardTargets, setForwardTargets] = useState<PublicMessage[]>([]);
  const [forwardDestination, setForwardDestination] = useState("");
  const [forwardError, setForwardError] = useState("");
  const [editTarget, setEditTarget] = useState<PublicMessage | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [actionError, setActionError] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [mediaSelection, setMediaSelection] = useState<string | null>(null);
  const [storiesOpen, setStoriesOpen] = useState(false);
  const [invitation, setInvitation] = useState<string | null>(null);
  const [olderCursors, setOlderCursors] = useState<Record<string, string | null>>({});
  const [olderLoading, setOlderLoading] = useState(false);
  const [awayFromTail, setAwayFromTail] = useState(false);
  const [chosenFiles, setChosenFiles] = useState<Record<string, File>>({});
  const [attachmentError, setAttachmentError] = useState("");
  const [preparingFile, setPreparingFile] = useState<string | null>(null);
  const queueing = useRef(new Set<string>());
  const socketRef = useRef<Socket | null>(null);
  const syncCursors = useRef(new Map<string, string>());
  const hiddenMessages = useRef(new Map<string, Set<string>>());
  const deletedMessages = useRef(new Map<string, Map<string, string>>());
  const revisions = useRef(new Map<string, number>());
  const scope = useRef(true);
  const forwardAttempts = useRef(new Map<string, string>());
  const mainContentRef = useRef<HTMLElement>(null);
  const conversationsLoading = useRef<Map<string, ConversationSummary> | null>(null);
  const knownConversations = useRef(new Set<string>());
  const selectedRef = useRef(selectedId);
  const fileRef = useRef<HTMLInputElement>(null);
  const recoveryRef = useRef<HTMLInputElement>(null);
  const recoveryId = useRef<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollAnchor = useRef<{ id: string; height: number; top: number } | null>(null);
  const followTail = useRef(true);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const visibleChatRef = useRef<string | null>(null);
  const userId = user.id;
  const receiveConfirmed = useRef<(conversationId: string, messages: PublicMessage[]) => void>(() => undefined);
  const canSend = useCallback((id: string) => scope.current && knownConversations.current.has(id), []);
  const queue = useChatQueue(userId, !sessionUnavailable && inboxState === "ready", canSend,
    message => receiveConfirmed.current(message.conversationId, [message]));
  const { drafts, sends: outbox, confirm: confirmSends, invalidate: invalidateQueue } = queue;
  const draftRecord = selectedId ? drafts[selectedId] : undefined;
  const draft = draftRecord?.content ?? "";
  const historyState = selectedId ? history[selectedId] ?? "loading" : "loading";
  const historyLoading = historyState === "loading";
  useEffect(() => { scope.current = true; return () => { scope.current = false; }; }, []);

  const currentRevision = useCallback((id: string) => revisions.current.get(id) ?? 0, []);
  const invalidate = useCallback((id: string) => {
    revisions.current.set(id, (revisions.current.get(id) ?? 0) + 1);
    syncCursors.current.delete(id);
    hiddenMessages.current.delete(id);
    deletedMessages.current.delete(id);
    setTimelines(current => ({ ...current, [id]: [] }));
    setOlderCursors(current => ({ ...current, [id]: null }));
    setHistory(current => ({ ...current, [id]: "loading" }));
    unreadIds.current.delete(id);
    deliveryAttempts.current.delete(id);
    observedPositions.current.delete(id);
    setUnread(current => ({ ...current, [id]: 0 }));
    invalidateQueue(id);
    setChosenFiles(current => {
      if (!current[id]) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    if (selectedRef.current === id) {
      setConnectionVersion(version => version + 1);
      setDetailsOpen(false); setMediaSelection(null); setMessageAction(null); setReplyTarget(null); setEditTarget(null);
      setSelecting(false); setSelectedMessages([]); setDeleteTargets([]); setForwardTargets([]);
    }
  }, [invalidateQueue]);
  const call = useDirectCall(liveSocket, userId, setNotice);
  const messages = selectedId ? timelines[selectedId] ?? noMessages : noMessages;

  useEffect(() => {
    selectedRef.current = selectedId;
    const viewport = window.matchMedia("(max-width: 760px)");
    const updateVisibility = () => {
      visibleChatRef.current = workspace === "chats" && (mobileChatOpen || !viewport.matches) ? selectedId : null;
    };
    updateVisibility();
    viewport.addEventListener("change", updateVisibility);
    return () => viewport.removeEventListener("change", updateVisibility);
  }, [mobileChatOpen, selectedId, workspace]);

  useEffect(() => {
    function readLocation() {
      const hash = window.location.hash;
      const direct = conversationLink.exec(hash);
      const invite = /^#join\/([a-z\d_-]{43})$/i.exec(hash);
      setWorkspace(hash === "#calls" ? "calls" : hash === "#settings" ? "settings" : "chats");
      setMobileChatOpen(Boolean(direct));
      if (direct) setSelectedId(direct[1].toLowerCase());
      if (invite) setInvitation(invite[1]);
    }
    readLocation();
    window.addEventListener("hashchange", readLocation);
    return () => window.removeEventListener("hashchange", readLocation);
  }, []);

  const selected = conversations.find(item => item.id === selectedId) ?? null;
  const signals = useConversationSignals(workspace === "chats" && historyState !== "denied" && selected ? selected.id : null,
    userId, liveSocket, socketOnline, connectionVersion);
  const inboxEntries = useMemo<InboxEntry[]>(() => conversations.map(conversation => {
    const name = conversationName(conversation, userId);
    const peer = conversation.type === "direct" ? conversation.participants.find(person => person.id !== userId) : undefined;
    return { id: conversation.id, type: conversation.type, name, avatar: peer?.avatarUrl, createdAt: conversation.createdAt,
      searchName: name.toLowerCase(), searchSubtitle: conversationSubtitle(conversation, userId).toLowerCase() };
  }), [conversations, userId]);
  const visibleConversations = useMemo(() => {
    const query = sidebarQuery.trim().toLowerCase();
    if (filter === "all" && !query) return inboxEntries;
    return inboxEntries.filter(entry => (filter === "all" || (filter === "groups" ? entry.type === "group" : Boolean(unread[entry.id]))) &&
      (entry.searchName.includes(query) || entry.searchSubtitle.includes(query)));
  }, [inboxEntries, filter, sidebarQuery, unread]);

  const addConversation = useCallback((conversation: ConversationSummary) => {
    knownConversations.current.add(conversation.id);
    conversationsLoading.current?.set(conversation.id, conversation);
    setConversations(current => current.some(row => row.id === conversation.id)
      ? current.map(row => row.id === conversation.id ? conversation : row) : [conversation, ...current]);
  }, []);

  const addMessages = useCallback((conversationId: string, incoming: PublicMessage[]) => {
    if (!incoming.length) return;
    confirmSends(conversationId, incoming);
    let latest = observedPositions.current.get(conversationId) ?? "";
    for (const message of incoming) if (comparePosition(message.position, latest) > 0) latest = message.position;
    observedPositions.current.set(conversationId, latest);
    setTimelines(current => {
      const hidden = hiddenMessages.current.get(conversationId);
      const updated = mergeMessages(current[conversationId] ?? [], incoming.filter(message => !hidden?.has(message.id)),
        deletedMessages.current.get(conversationId));
      const byId = new Map(updated.map(message => [message.id, message]));
      return { ...current, [conversationId]: updated.map(message => {
        if (!message.replyToMessageId) return message;
        const quote = message.replyTo;
        if (hidden?.has(message.replyToMessageId)) return quote ? { ...message, replyTo: null } : message;
        const target = byId.get(message.replyToMessageId);
        if (!target || quote?.id === target.id && quote.senderId === target.senderId &&
          quote.content === target.content && quote.deletedAt === target.deletedAt) return message;
        return { ...message, replyTo: { id: target.id, senderId: target.senderId, content: target.content,
          deletedAt: target.deletedAt } };
      }) };
    });
  }, [confirmSends]);
  receiveConfirmed.current = addMessages;

  const clearUnread = useCallback((id: string) => {
    unreadIds.current.delete(id);
    setUnread(current => current[id] ? { ...current, [id]: 0 } : current);
  }, []);

  const observeUnread = useCallback((id: string, messages: PublicMessage[]) => {
    const ids = unreadIds.current.get(id) ?? new Map<string, string>();
    const incoming = messages.filter(message => message.senderId !== userId && !message.deletedAt && !ids.has(message.id));
    if (!incoming.length) return;
    for (const message of incoming) if (ids.size < 1000) ids.set(message.id, message.position);
    unreadIds.current.set(id, ids);
    setUnread(current => ({ ...current, [id]: ids.size }));
  }, [userId]);

  const updateReaction = useCallback((event: MessageReactionEvent) => {
    if (!knownConversations.current.has(event.conversationId)) return;
    setTimelines(current => {
      const rows = current[event.conversationId];
      if (!rows?.some(message => message.id === event.messageId && !message.deletedAt)) return current;
      return { ...current, [event.conversationId]: rows.map(message =>
        message.id === event.messageId && !message.deletedAt
          ? { ...message, reactions: applyReaction(message.reactions ?? [], event, userId) } : message) };
    });
  }, [userId]);

  const membershipChanged = useCallback((id: string) => {
    setMembershipVersions(current => ({ ...current, [id]: (current[id] ?? 0) + 1 }));
  }, []);

  const removeHidden = useCallback((conversationId: string, ids: string[]) => {
    if (!ids.length) return;
    const hidden = hiddenMessages.current.get(conversationId) ?? new Set<string>();
    ids.forEach(id => hidden.add(id));
    hiddenMessages.current.set(conversationId, hidden);
    setTimelines(current => ({ ...current, [conversationId]: (current[conversationId] ?? []).filter(item => !hidden.has(item.id))
      .map(item => item.replyTo && item.replyToMessageId && hidden.has(item.replyToMessageId) ? { ...item, replyTo: null } : item) }));
    setReplyTarget(current => current && current.conversationId === conversationId && hidden.has(current.id) ? null : current);
  }, []);

  const clearAccount = useCallback((feedback = "") => {
    scope.current = false;
    window.history.replaceState(null, "", window.location.pathname + window.location.search + "#chats");
    onSignedOut(feedback);
  }, [onSignedOut]);

  useEffect(() => {
    try { setCompact(localStorage.getItem("chatapp.compactMessages") === "1"); } catch { /* Storage may be disabled. */ }
  }, []);

  function changeDensity(value: boolean) {
    setCompact(value);
    try { localStorage.setItem("chatapp.compactMessages", value ? "1" : "0"); } catch { /* Storage may be disabled. */ }
  }

  useEffect(() => {
    let active = true;
    const separateSocketUrl = process.env.NEXT_PUBLIC_SOCKET_URL;
    const socket = io(separateSocketUrl || window.location.origin, {
      addTrailingSlash: process.env.NODE_ENV !== "development" || Boolean(separateSocketUrl),
      autoConnect: false,
      reconnection: false,
      timeout: 5000,
    });
    socketRef.current = socket;
    setLiveSocket(socket);
    const subscriptions = new Set<string>();
    function subscribe(ids: Iterable<string>) {
      for (const conversationId of ids) {
        if (!socket.connected || subscriptions.has(conversationId)) continue;
        subscriptions.add(conversationId);
        void socket.timeout(5000).emitWithAck("conversation:join", { conversationId })
          .then(result => { if (!result?.ok) subscriptions.delete(conversationId); })
          .catch(() => subscriptions.delete(conversationId));
      }
    }
    async function loadConversations() {
      const additions = new Map<string, ConversationSummary>();
      conversationsLoading.current = additions;
      setInboxState("loading");
      try {
        const rows: ConversationSummary[] = [];
        let cursor: string | null = null;
        do {
          const page: ConversationPage = await api<ConversationPage>(`conversations/page?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
          if (!active || conversationsLoading.current !== additions) return;
          rows.push(...page.conversations);
          cursor = page.nextCursor;
        } while (cursor);
        if (!active || conversationsLoading.current !== additions) return;
        const newChats = [...additions.values()].reverse();
        const chats = [...newChats, ...rows.filter(row => !additions.has(row.id))];
        const nextIds = new Set(chats.map(chat => chat.id));
        for (const id of knownConversations.current) if (!nextIds.has(id)) invalidate(id);
        knownConversations.current = nextIds;
        setConversations(chats);
        setInboxState("ready");
        setSelectedId(current => current && chats.some(row => row.id === current) ? current : chats[0]?.id ?? null);
        subscribe(knownConversations.current);
      } catch (error) {
        if (active && conversationsLoading.current === additions) {
          setInboxState("failed");
        }
      } finally {
        if (conversationsLoading.current === additions) conversationsLoading.current = null;
      }
    }
    retryInbox.current = () => { void loadConversations(); };
    void loadConversations();
    socket.on("connect", () => {
      subscriptions.clear();
      subscribe(knownConversations.current);
      setConnectionVersion(version => version + 1);
      void loadConversations();
    });
    socket.on("conversation:created", addConversation);
    socket.on("conversation:invalidated", ({ conversationId }: { conversationId: string }) => {
      subscriptions.delete(conversationId);
      invalidate(conversationId);
      void loadConversations();
    });
    socket.on("message:new", (message: PublicMessage) => {
      if (!knownConversations.current.has(message.conversationId)) return;
      addMessages(message.conversationId, [message]);
      if (visibleChatRef.current === message.conversationId && document.visibilityState === "visible" && followTail.current) {
        void api("conversations/" + message.conversationId + "/read", {
          method: "POST", body: JSON.stringify({ messageId: message.id }),
        }).catch(() => undefined);
      } else observeUnread(message.conversationId, [message]);
    });
    socket.on("message:reaction", updateReaction);
    socket.on("conversation:read", (event: ConversationReadCursorEvent) => {
      if (event.userId !== userId) return;
      const ids = unreadIds.current.get(event.conversationId);
      const position = ids?.get(event.lastReadMessageId);
      if (!ids || !position) return;
      for (const [id, pending] of ids) if (comparePosition(pending, position) <= 0) ids.delete(id);
      setUnread(current => ({ ...current, [event.conversationId]: ids.size }));
    });
    socket.on("message:deleted", (event: MessageDeletedEvent) => {
      const tombstones = deletedMessages.current.get(event.conversationId) ?? new Map<string, string>();
      tombstones.set(event.messageId, event.deletedAt);
      deletedMessages.current.set(event.conversationId, tombstones);
      setTimelines(current => ({ ...current, [event.conversationId]: mergeMessages(
        current[event.conversationId] ?? [], [], tombstones) }));
    });
    socket.on("message:updated", ({ message }: { message: PublicMessage }) => addMessages(message.conversationId, [message]));
    socket.on("message:hidden", ({ conversationId, messageIds }: { conversationId: string; messageIds: string[] }) =>
      removeHidden(conversationId, messageIds));
    socket.on("group:updated", ({ conversation }: { conversation: ConversationSummary }) => addConversation(conversation));
    socket.on("group:role_changed", ({ conversationId }: { conversationId: string }) => membershipChanged(conversationId));
    socket.on("group:member_added", ({ conversationId }: { conversationId: string }) => {
      membershipChanged(conversationId); void loadConversations();
    });
    socket.on("group:member_removed", ({ conversationId, userId: removed }: { conversationId: string; userId: string }) => {
      if (removed === userId) {
        subscriptions.delete(conversationId);
        knownConversations.current.delete(conversationId);
        invalidate(conversationId);
        setConversations(current => current.filter(chat => chat.id !== conversationId));
      }
      membershipChanged(conversationId);
      void loadConversations();
    });
    const connection = manageRealtime({
      socket, acquire: acquireSocketToken, onState: setConnectionState, online: () => navigator.onLine,
      confirmSession: checkSession,
    });
    retryConnection.current = connection.resume;
    window.addEventListener("online", connection.resume);
    window.addEventListener("offline", connection.offline);
    void connection.start();
    return () => {
      active = false;
      conversationsLoading.current = null;
      connection.stop();
      socket.removeAllListeners();
      window.removeEventListener("online", connection.resume);
      window.removeEventListener("offline", connection.offline);
      socketRef.current = null;
      retryInbox.current = () => undefined;
      retryConnection.current = () => undefined;
    };
  }, [addConversation, addMessages, checkSession, clearUnread, invalidate, membershipChanged, observeUnread, removeHidden, updateReaction, userId]);

  useEffect(() => {
    if (!selectedId || workspace !== "chats") return;
    const controller = new AbortController();
    const { signal } = controller;
    const id = selectedId;
    const revision = currentRevision(id);
    function current() { return !signal.aborted && scope.current && currentRevision(id) === revision; }
    async function refreshHistory() {
      setHistory(value => ({ ...value, [id]: "loading" }));
      try {
        const socket = socketRef.current;
        if (socket?.connected) {
          const result = await socket.timeout(5000).emitWithAck("conversation:join", { conversationId: id });
          if (result?.error === "conversation_access_denied" || result?.error === "messaging_blocked") {
            throw new ApiError(403, result.error);
          }
          if (result && !result.ok) throw new ApiError(503, "temporarily_unavailable");
        }
        if (!current()) return;
        const previousCursor = syncCursors.current.get(id);
        await syncTimeline({
          conversationId: id, cursor: previousCursor, signal, request: api,
          onPage: page => {
            if (!current()) return;
            addMessages(id, page.messages);
            setOlderCursors(value => ({ ...value, [id]: page.nextCursor }));
          },
          onChanges: changes => {
            if (!current()) return;
            removeHidden(id, changes.removedMessageIds);
            addMessages(id, changes.messages);
            syncCursors.current.set(id, changes.cursor);
          },
        });
        if (current() && socket?.connected && previousCursor !== undefined) {
          // Reaction mutations are broadcast without creating an incremental sync change.
          const recent = await api<MessagePage>(`conversations/${id}/messages?limit=50`, { signal }).catch(() => null);
          if (current() && recent) addMessages(id, recent.messages);
        }
        if (current()) setHistory(value => ({ ...value, [id]: "ready" }));
      } catch (error) {
        if (!current()) return;
        if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
          invalidateQueue(id);
          syncCursors.current.delete(id);
          setTimelines(value => ({ ...value, [id]: [] }));
          setOlderCursors(value => ({ ...value, [id]: null }));
          setHistory(value => ({ ...value, [id]: "denied" }));
        } else {
          setHistory(value => ({ ...value, [id]: error instanceof ApiError && error.retryable ? "unavailable" : "failed" }));
        }
      }
    }
    void refreshHistory();
    return () => controller.abort();
  }, [addMessages, connectionVersion, currentRevision, historyRetry, invalidateQueue, removeHidden, selectedId, workspace]);

  useEffect(() => {
    if (!socketOnline) return;
    const controller = new AbortController();
    const { signal } = controller;
    // Replay visited, inactive chats sequentially. The visible chat owns its own replay and loading state.
    async function catchUp() {
      for (const [id, cursor] of Array.from(syncCursors.current)) {
        if (signal.aborted) return;
        if (workspace === "chats" && id === selectedId) continue;
        const revision = currentRevision(id);
        const current = () => !signal.aborted && scope.current && currentRevision(id) === revision;
        try {
          await syncTimeline({
            conversationId: id, cursor, signal, request: api,
            onPage: page => {
              if (!current()) return;
              addMessages(id, page.messages);
              setOlderCursors(value => ({ ...value, [id]: page.nextCursor }));
            },
            onChanges: changes => {
              if (!current()) return;
              const knownPosition = observedPositions.current.get(id) ?? "";
              removeHidden(id, changes.removedMessageIds);
              addMessages(id, changes.messages);
              observeUnread(id, changes.messages.filter(message => comparePosition(message.position, knownPosition) > 0));
              syncCursors.current.set(id, changes.cursor);
            },
          });
        } catch (error) {
          if (current() && error instanceof ApiError && (error.status === 403 || error.status === 404)) invalidate(id);
        }
      }
    }
    void catchUp();
    return () => controller.abort();
  }, [addMessages, connectionVersion, currentRevision, invalidate, observeUnread, removeHidden, selectedId, socketOnline, workspace]);

  useEffect(() => {
    if (!socketOnline) return;
    const timer = setTimeout(() => {
      for (const [id, rows] of Object.entries(timelines)) {
        if (!knownConversations.current.has(id)) continue;
        const message = rows.findLast(item => item.senderId !== userId && !item.deletedAt);
        if (!message || deliveryAttempts.current.get(id) === message.id) continue;
        deliveryAttempts.current.set(id, message.id);
        void api(`conversations/${id}/delivered`, { method: "POST", body: JSON.stringify({ messageId: message.id }) })
          .catch(() => {
            if (deliveryAttempts.current.get(id) === message.id) deliveryAttempts.current.delete(id);
          });
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [socketOnline, timelines, userId]);

  const newestMessageId = messages.at(-1)?.id;
  const pendingCount = Object.values(outbox).filter(entry => entry.conversationId === selectedId).length;
  useEffect(() => {
    if (!userId || !selectedId || !newestMessageId || workspace !== "chats" || awayFromTail ||
        (!mobileChatOpen && window.matchMedia("(max-width: 760px)").matches)) return;
    const markRead = () => {
      if (document.visibilityState !== "visible") return;
      void api(`conversations/${selectedId}/read`, { method: "POST", body: JSON.stringify({ messageId: newestMessageId }) }).catch(() => undefined);
    };
    markRead();
    document.addEventListener("visibilitychange", markRead);
    return () => document.removeEventListener("visibilitychange", markRead);
  }, [awayFromTail, mobileChatOpen, newestMessageId, selectedId, userId, workspace]);

  useEffect(() => {
    setSelecting(false); setSelectedMessages([]); setDeleteTargets([]); setMessageAction(null);
    setReplyTarget(null); setForwardTargets([]); setEditTarget(null); setDetailsOpen(false); setMediaSelection(null); setAttachmentError("");
    followTail.current = true;
    setAwayFromTail(false);
  }, [selectedId, userId]);

  useLayoutEffect(() => {
    const anchor = scrollAnchor.current;
    const scroller = scrollRef.current;
    if (scroller && anchor?.id === selectedId) {
      scroller.scrollTop = anchor.top + scroller.scrollHeight - anchor.height;
      scrollAnchor.current = null;
    }
  }, [messages, selectedId]);

  useEffect(() => {
    if (followTail.current) bottomRef.current?.scrollIntoView({ block: "end", behavior: "instant" });
  }, [mobileChatOpen, newestMessageId, pendingCount, selectedId, workspace]);

  const navigate = useCallback((view: Workspace, conversationId?: string) => {
    const hash = conversationId ? `#chat/${conversationId}` : `#${view}`;
    if (window.location.hash !== hash) window.location.hash = hash;
    setWorkspace(view);
    setMobileChatOpen(Boolean(conversationId));
  }, []);

  async function loadOlder() {
    const id = selectedId;
    if (!id || olderLoading) return;
    const before = olderCursors[id];
    if (!before) return;
    const revision = currentRevision(id);
    setOlderLoading(true);
    try {
      const page = await api<MessagePage>(`conversations/${id}/messages?before=${encodeURIComponent(before)}`);
      if (!scope.current || currentRevision(id) !== revision) return;
      const scroller = scrollRef.current;
      if (scroller && selectedRef.current === id) scrollAnchor.current = { id, top: scroller.scrollTop, height: scroller.scrollHeight };
      addMessages(id, page.messages);
      setOlderCursors(current => ({ ...current, [id]: page.nextCursor }));
    } catch { setNotice("Couldn't load older messages."); }
    finally { setOlderLoading(false); }
  }

  async function startConversation(person: PublicUser) {
    setWorking(true);
    try {
      const conversation = await api<ConversationSummary>("conversations/direct", {
        method: "POST", body: JSON.stringify({ userId: person.id }),
      });
      if (!scope.current) return;
      addConversation(conversation);
      setSelectedId(conversation.id);
      navigate("chats", conversation.id);
      setModal(null);
      socketRef.current?.emit("conversation:join", { conversationId: conversation.id });
    } catch (error) { setNotice(error instanceof Error ? authError(error.message) : "Couldn't start that chat."); }
    finally { setWorking(false); }
  }

  async function createGroup(title: string, people: PublicUser[]) {
    setWorking(true);
    try {
      const conversation = await api<ConversationSummary>("conversations/groups", {
        method: "POST", body: JSON.stringify({ title, userIds: people.map(person => person.id) }),
      });
      if (!scope.current) return;
      addConversation(conversation);
      setSelectedId(conversation.id);
      navigate("chats", conversation.id);
      setModal(null);
      socketRef.current?.emit("conversation:join", { conversationId: conversation.id });
    } catch (error) { setNotice(error instanceof Error ? authError(error.message) : "Couldn't create the group."); }
    finally { setWorking(false); }
  }

  async function sendMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedId || working || queueing.current.has(selectedId)) return;
    const file = chosenFiles[selectedId];
    if (!file && (!draftRecord || !draft.trim())) return;
    queueing.current.add(selectedId);
    if (file) setPreparingFile(selectedId);
    try {
      const added = await queue.enqueue(createMessageAttempt({
        conversationId: selectedId, content: file ? "" : draft.trim(), file, replyToMessageId: replyTarget?.id,
      }), file ? undefined : draftRecord?.version);
      if (!added) { setNotice("The send queue is full. Retry or discard a queued message."); return; }
      if (file) removeChosenFile(selectedId, file);
      signals.stopTyping();
      setReplyTarget(null);
    } catch {
      if (scope.current) setNotice("Couldn't queue this send. Your draft is still available.");
    } finally {
      queueing.current.delete(selectedId);
      if (file) setPreparingFile(current => current === selectedId ? null : current);
    }
  }

  function removeChosenFile(conversationId: string, expected?: File) {
    setChosenFiles(current => {
      if (expected && current[conversationId] !== expected) return current;
      const next = { ...current };
      delete next[conversationId];
      return next;
    });
  }

  async function logout(everywhere: boolean) {
    const response = await withSessionLock(() => fetch(everywhere ? "/api/session?all=1" : "/api/session", { method: "DELETE" }));
    if (!response.ok) throw new Error("sign_out_failed");
    queue.clear();
    announceBrowserSessionChange();
    socketRef.current?.disconnect();
    clearAccount();
  }

  async function saveProfile(values: ProfileFields) {
    const profile = await api<PublicUser>("users/me", { method: "PATCH", body: JSON.stringify(values) });
    if (scope.current) onProfile(profile);
  }

  const toggleMessage = useCallback((id: string) => {
    setSelectedMessages(current => current.includes(id) ? current.filter(value => value !== id) :
      current.length >= 100 ? current : [...current, id]);
  }, []);

  const pickedMessages = useMemo(() => {
    if (!selectedMessages.length) return noMessages;
    const ids = new Set(selectedMessages);
    return messages.filter(message => ids.has(message.id) && !message.deletedAt);
  }, [messages, selectedMessages]);

  async function copyText(text: string, success: string) {
    if (!text) return;
    try { await navigator.clipboard.writeText(text); setNotice(success); }
    catch { setNotice("Couldn't copy text. Check your browser permissions."); }
  }

  function copySelected() {
    return copyText(pickedMessages.map(message => message.content).filter(Boolean).join("\n"), "Selected text copied.");
  }

  async function deleteMessages(scope: "mine" | "everyone") {
    if (working || !deleteTargets.length || !selectedId) return;
    const id = selectedId;
    const revision = currentRevision(id);
    if (scope === "everyone" && deleteTargets.some(message => message.senderId !== userId)) return;
    setWorking(true);
    setActionError("");
    if (scope === "mine") {
      try {
        const result = await api<{ messageIds: string[] }>(`conversations/${selectedId}/messages/hide`, {
          method: "POST", body: JSON.stringify({ messageIds: deleteTargets.map(message => message.id) }),
        });
        if (currentRevision(id) !== revision) return;
        removeHidden(id, result.messageIds);
        setSelectedMessages(current => current.filter(id => !result.messageIds.includes(id)));
        setDeleteTargets([]);
        setNotice(result.messageIds.length === 1 ? "Message removed from your view." : "Messages removed from your view.");
      } catch { setActionError("Couldn't delete the selected messages. Try again."); }
      finally { setWorking(false); }
      return;
    }
    const results = await Promise.allSettled(deleteTargets.map(async message => {
      const deleted = await api<PublicMessage>(`conversations/${message.conversationId}/messages/${message.id}`, { method: "DELETE" });
      if (currentRevision(id) === revision) addMessages(message.conversationId, [deleted]);
      return message.id;
    }));
    const removed = new Set(results.flatMap(result => result.status === "fulfilled" ? [result.value] : []));
    const failed = results.length - removed.size;
    setSelectedMessages(current => current.filter(id => !removed.has(id)));
    setDeleteTargets([]);
    setWorking(false);
    setNotice(failed ? `${removed.size} deleted. ${failed} couldn't be deleted. Try again.` :
      removed.size === 1 ? "Message deleted." : `${removed.size} messages deleted.`);
  }

  function chooseReply(message: PublicMessage) {
    setEditTarget(null); setActionError("");
    setReplyTarget(message); setMessageAction(null); setSelecting(false); setSelectedMessages([]);
    requestAnimationFrame(() => composerRef.current?.focus());
  }

  function openForward(targets: PublicMessage[]) {
    setForwardTargets(targets); setMessageAction(null); setForwardDestination(""); setForwardError("");
    forwardAttempts.current.clear();
  }

  async function forwardMessages(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (working || !forwardDestination || !forwardTargets.length) return;
    setWorking(true); setForwardError("");
    const count = forwardTargets.length;
    const revision = currentRevision(forwardDestination);
    try {
      for (const message of forwardTargets) {
        const key = `${forwardDestination}:${message.id}`;
        const clientMessageId = forwardAttempts.current.get(key) ?? crypto.randomUUID();
        forwardAttempts.current.set(key, clientMessageId);
        const copy = await api<PublicMessage>(`conversations/${message.conversationId}/messages/${message.id}/forward`, {
          method: "POST", body: JSON.stringify({ conversationId: forwardDestination, clientMessageId }),
        });
        if (!scope.current || currentRevision(forwardDestination) !== revision) return;
        addMessages(forwardDestination, [copy]);
      }
      setForwardTargets([]); setSelecting(false); setSelectedMessages([]);
      setNotice(count === 1 ? "Message forwarded." : `${count} messages forwarded.`);
    } catch { setForwardError("Couldn't finish forwarding. Retrying to this chat keeps copies already sent."); }
    finally { setWorking(false); }
  }

  async function saveEditedMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editTarget || !editDraft.trim() || working) return;
    setWorking(true); setActionError("");
    const revision = currentRevision(editTarget.conversationId);
    try {
      const updated = await api<PublicMessage>(`conversations/${editTarget.conversationId}/messages/${editTarget.id}`, {
        method: "PUT", body: JSON.stringify({ content: editDraft.trim() }),
      });
      if (currentRevision(updated.conversationId) !== revision) return;
      addMessages(updated.conversationId, [updated]);
      setEditTarget(null);
    } catch { setActionError("Couldn't save this edit. Try again."); }
    finally { setWorking(false); }
  }

  const selectConversation = useCallback((conversationId: string) => {
    if (selectedRef.current === conversationId) setConnectionVersion(version => version + 1);
    setSelectedId(conversationId);
    clearUnread(conversationId);
    navigate("chats", conversationId);
  }, [clearUnread, navigate]);

  function handleComposerKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing &&
        !window.matchMedia("(pointer: coarse)").matches) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); }
  }

  const closedChat = historyState === "denied" || selected?.type === "direct" && selected.participants.length < 2;
  const pendingMessages = Object.values(outbox).filter(entry => entry.conversationId === selectedId)
    .sort((a, b) => a.at - b.at);
  const actionMessage = messages.find(message => message.id === messageAction?.id);
  const actionDownload = actionMessage?.attachment && !actionMessage.deletedAt
    ? privateMediaUrl(actionMessage.attachment.downloadPath) : null;
  const typingMembers = selected?.participants.filter(person => signals.typing.includes(person.id)) ?? [];
  const typingText = typingMembers.length > 1 ? `${typingMembers.length} people typing…`
    : typingMembers[0] ? `${typingMembers[0].displayName} is typing…` : null;
  const draftQueued = !!draftRecord && pendingMessages.some(entry => entry.draftVersion === draftRecord.version);
  const attachmentDraft = selectedId ? chosenFiles[selectedId] : undefined;
  const filePreview = useFilePreview(attachmentDraft);
  const viewerAttachments = useMemo(() => mediaSelection ? messages.flatMap(message =>
    !message.deletedAt && message.attachment && (message.attachment.category === "image" || message.attachment.category === "video")
      ? [message.attachment] : []).reverse() : [], [mediaSelection, messages]);
  const connectionText = connectionLabel[connectionState];
  const canRetryConnection = connectionState === "offline" || connectionState === "unavailable";

  const unreadChats = inboxEntries.filter(entry => unread[entry.id] > 0).length;

  return <main style={{ "--inbox-width": `${inboxWidth}px` } as CSSProperties} className={`messenger workspace-${workspace}${selected && workspace === "chats" ? " workspace-has-chat" : ""}${mobileChatOpen ? " mobile-chat-open" : ""}${compact ? " compact-messages" : ""}`}>
    <a className="skip-link" href="#main-content" onClick={event => {
      event.preventDefault();
      if (workspace === "chats" && !mobileChatOpen && window.matchMedia("(max-width: 760px)").matches) {
        document.getElementById("inbox-content")?.focus();
      } else mainContentRef.current?.focus();
    }}>Skip to main content</a>
    <div className="workspace-rail">
      <a className="rail-brand brand-mark" href="#chats" aria-label="Chatapp"><Icon name="message" size={20} /></a>
      <nav className="workspace-nav" aria-label="Chatapp">
        {navigation.map(item => item.view === "stories"
          ? <button className="workspace-nav-link" key={item.view} type="button" title={item.label} aria-haspopup="dialog" onClick={() => setStoriesOpen(true)}>
            <Icon name={item.icon} size={20} /><span>{item.label}</span>
          </button>
          : <a className={`workspace-nav-link nav-${item.view}`} key={item.view} href={`#${item.view}`} title={item.label}
            aria-current={workspace === item.view ? "page" : undefined} onClick={event => {
              event.preventDefault(); navigate(item.view as Workspace);
            }}><Icon name={item.icon} size={20} /><span>{item.label}</span>
            {item.view === "chats" && unreadChats > 0 && <b className="nav-badge" aria-label={`${unreadChats} unread chats`}>{unreadChats > 99 ? "99+" : unreadChats}</b>}
          </a>)}
      </nav>
      <div className="rail-utility">
        <ThemePicker compact />
        <button className="icon-button rail-profile" type="button" aria-label="Open profile settings" title="Open profile settings" onClick={() => navigate("settings")}><Avatar name={user.displayName} src={user.avatarUrl} size="sm" /></button>
      </div>
    </div>
    {workspace === "chats" && <aside className="chat-sidebar" id="inbox-content" tabIndex={-1} aria-label="Chats">
      <div className="sidebar-top">
        <div className="inbox-heading"><h1>Chats</h1><span className="inbox-count" aria-label={`${conversations.length} chats`}>{conversations.length}</span></div>
        <div className="chat-creation">
          <button className="icon-button new-chat-button" type="button" aria-label="Start a new chat" title="Start a new chat" onClick={() => setModal("chat")}><Icon name="plus" /></button>
          <ContextActions label="More ways to start a chat" icon="down">{close => <>
            <button type="button" onClick={() => { close(); setModal("group"); }}><Icon name="users" size={17} /> New group</button>
            <button type="button" onClick={() => { close(); setInvitation(""); }}><Icon name="message" size={17} /> Join group</button>
          </>}</ContextActions>
        </div>
      </div>
      <div className="sidebar-actions">
        <label className="search-box"><Icon name="search" size={18} /><input value={sidebarQuery} onChange={event => setSidebarQuery(event.target.value)} placeholder="Search conversations" aria-label="Search conversations" /></label>
      </div>
      <div className="inbox-filters" aria-label="Filter conversations">
        <button className="quiet-button" type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>All chats</button>
        <button className="quiet-button" type="button" aria-pressed={filter === "unread"} onClick={() => setFilter("unread")}>Unread</button>
        <button className="quiet-button" type="button" aria-pressed={filter === "groups"} onClick={() => setFilter("groups")}>Groups</button>
      </div>
      <div className="conversation-list" role="list" aria-label="Conversations">
        <InboxRows entries={visibleConversations} selectedId={selectedId} timelines={timelines}
          drafts={drafts} unread={unread} muted={mutedChats} typingId={typingText ? selectedId : null}
          typingText={typingText} onSelect={selectConversation} />
        {!visibleConversations.length && inboxState === "loading" && <SkeletonList label="Loading conversations…" />}
        {inboxState === "failed" && <div className="empty-list" role="status"><strong>Conversations couldn't load.</strong><button type="button" className="text-button" onClick={() => retryInbox.current()}>Retry conversations</button></div>}
        {!visibleConversations.length && inboxState === "ready" && <div className="empty-list"><span className="empty-icon"><Icon name={filter === "groups" ? "users" : "search"} size={22} /></span><strong>{sidebarQuery ? "No matches" : filter === "groups" ? "No groups yet" : filter === "unread" ? "You’re all caught up" : "Your chats will show up here"}</strong><p>{sidebarQuery ? "Try another name or username." : filter === "groups" ? "Create a group or join with an invite." : filter === "unread" ? "New messages will appear here." : "Start a chat and say hello."}</p>{!sidebarQuery && filter !== "unread" && <button type="button" className="text-button" onClick={() => setModal(filter === "groups" ? "group" : "chat")}>{filter === "groups" ? "Create a group" : "Find someone"}</button>}</div>}
      </div>
      <div className="sidebar-bottom"><div role="status" className={`sidebar-state connection-indicator ${socketOnline && !sessionUnavailable ? "is-online" : ""}`}><span />{sessionUnavailable ? "Session check unavailable" : connectionText}</div>
        {sessionUnavailable ? <button type="button" className="sidebar-state text-button" onClick={checkSession}>Retry session</button>
          : canRetryConnection ? <button type="button" className="sidebar-state text-button" onClick={() => retryConnection.current()}>Retry connection</button>
          : <span className="sidebar-user">Signed in as <strong>{user.displayName}</strong></span>}</div>
      <InboxResize width={inboxWidth} onWidth={setInboxWidth} />
    </aside>}

    <section ref={mainContentRef} className={workspace === "chats" ? `chat-panel ${selected ? "has-chat" : ""}` : "workspace-panel"} aria-label={workspace === "chats" ? "Conversation" : workspace === "calls" ? "Calls" : "Settings"} id="main-content" tabIndex={-1}>
      {workspace !== "chats" && <div className="workspace-connectivity">
        <span role="status" className={`connection-indicator ${socketOnline && !sessionUnavailable ? "is-online" : ""}`}><span />{sessionUnavailable ? "Session check unavailable" : connectionText}</span>
        {sessionUnavailable ? <button type="button" className="text-button" onClick={checkSession}>Retry session</button>
          : canRetryConnection && <button type="button" className="text-button" onClick={() => retryConnection.current()}>Retry connection</button>}
      </div>}
      {workspace === "calls" ? <CallHistoryView call={call} userId={user.id} online={socketOnline}
        contactName={id => { const chat = conversations.find(row => row.id === id); return chat && chat.participants.length > 1 ? conversationName(chat, user.id) : undefined; }}
        onOpenChat={selectConversation} />
      : workspace === "settings" ? <ChatSettings user={user} compact={compact} onDensityChange={changeDensity} onSave={saveProfile} onSignOut={logout}
        onDeleted={() => { queue.clear(); announceBrowserSessionChange(); clearAccount("Your account was deleted."); }}
        onPasswordChanged={() => { announceBrowserSessionChange(); clearAccount("Password changed. Sign in again to continue."); }} />
      : selected ? <>
        <header className="chat-header">
          <button className="icon-button mobile-back" type="button" aria-label="Back to chats" onClick={() => { navigate("chats"); requestAnimationFrame(() => document.getElementById("inbox-content")?.focus()); }}><Icon name="back" /></button>
          <div className="chat-identity">
            <Avatar name={conversationName(selected, user.id)} src={selected.type === "direct" ? selected.participants.find(person => person.id !== user.id)?.avatarUrl : undefined} size="md" />
            <div className="chat-heading"><h2>{conversationName(selected, user.id)}</h2>
            <span className={typingMembers.length ? "is-typing" : undefined} aria-live="polite">{typingText ?? conversationSubtitle(selected, user.id)}</span>
            </div>
            <button className="identity-action" type="button" aria-label="Open conversation profile" onClick={() => setDetailsOpen(true)} />
          </div>
          <div className="header-tools">
            {selected.type === "direct" && !closedChat && <>
              <CallStartButtons call={call} conversationId={selected.id} online={socketOnline} />
            </>}
            <button className="icon-button chat-tool" type="button" aria-label="Select messages" title="Select messages" aria-pressed={selecting} disabled={!messages.some(message => !message.deletedAt)} onClick={() => { setSelecting(!selecting); setSelectedMessages([]); }}><Icon name="select" /></button>
            <button className="icon-button chat-tool details-button" type="button" aria-label="Conversation details" title="Conversation details" onClick={() => setDetailsOpen(true)}><Icon name="more" /></button>
          </div>
        </header>
        <div className="chat-connection">
          <span role="status" className={`connection-indicator ${socketOnline && !sessionUnavailable && !historyLoading ? "is-online" : ""}`}><span />{sessionUnavailable ? "Session check unavailable" : socketOnline && historyLoading ? "Catching up…" : connectionText}</span>
          {sessionUnavailable && <button type="button" className="text-button" onClick={() => checkSession()}>Retry session</button>}
          {!sessionUnavailable && canRetryConnection && <button type="button" className="text-button" onClick={() => retryConnection.current()}>Retry connection</button>}
        </div>
        {selecting && <div className="message-selection" aria-label="Message selection actions">
          <span role="status">{pickedMessages.length} selected</span>
          <button className="quiet-button" type="button" disabled={pickedMessages.length !== 1 || !!closedChat} onClick={() => chooseReply(pickedMessages[0])}>Reply</button>
          <button className="quiet-button" type="button" disabled={!pickedMessages.length || working} onClick={() => openForward(pickedMessages)}>Forward</button>
          <button className="quiet-button copy-selection" type="button" disabled={!pickedMessages.some(message => message.content)} onClick={() => void copySelected()}>Copy</button>
          <button className="danger-button" type="button" disabled={!pickedMessages.length || working} onClick={() => { setActionError(""); setDeleteTargets(pickedMessages); }}>Delete</button>
          <button className="quiet-button" type="button" onClick={() => { setSelecting(false); setSelectedMessages([]); }}>Done</button>
        </div>}
        <div className="transcript"><div ref={scrollRef} className="message-scroll" tabIndex={0} aria-label="Messages" aria-busy={historyLoading || olderLoading} onScroll={event => {
          const list = event.currentTarget;
          const nearTail = list.scrollHeight - list.scrollTop - list.clientHeight < 96;
          if (followTail.current === nearTail) return;
          followTail.current = nearTail;
          setAwayFromTail(!nearTail);
        }}>
          {!!olderCursors[selected.id] && <div className="chat-date"><button className="quiet-button" type="button" disabled={olderLoading} onClick={() => void loadOlder()}>{olderLoading ? "Loading…" : "Load earlier messages"}</button></div>}
          {!messages.length && historyLoading && <SkeletonList label="Loading messages…" history />}
          {historyState === "denied" && <div className="chat-date" role="status"><span>You no longer have access to these messages.</span></div>}
          {(historyState === "unavailable" || historyState === "failed") && <div className="history-feedback" role="status">
            <span>{historyState === "unavailable" ? "Message history is temporarily unavailable." : "Messages couldn't load."}{messages.length > 0 && " Showing previously loaded messages."}</span>
            <button type="button" className="quiet-button" onClick={() => setHistoryRetry(value => value + 1)}>Retry messages</button>
          </div>}
          {!messages.length && !pendingMessages.length && historyState === "ready" && <div className="chat-date"><span>No messages yet</span></div>}
          {(messages.length > 0 || pendingMessages.length > 0) && <div className="message-spacer" aria-hidden="true" />}
          <TimelineMessages messages={messages} conversation={selected} userId={user.id} checkedIds={selectedMessages}
            selecting={selecting} working={working} reads={signals.reads} deliveries={signals.deliveries} onToggle={toggleMessage} onActions={setMessageAction} onOpenMedia={setMediaSelection} />
          {pendingMessages.map(entry => {
            const missing = !!entry.fileName && !queue.attachment(entry.clientMessageId);
            const sending = entry.status === "sending" && !missing;
            const failed = entry.status === "failed" || missing;
            const upload = queue.upload?.id === entry.clientMessageId ? queue.upload : null;
            return <article className="message-line mine pending-line" key={entry.clientMessageId}>
            <div className="message-stack"><div className="message-bubble">
              <p>{entry.fileName ?? entry.content}</p>
              <span className={`message-time${failed ? " failed" : ""}`} role="status">
                <Icon name={failed ? "alert" : "history"} size={14} />
                {missing ? "Attachment unavailable in this tab" : entry.blocked ? "Conversation unavailable" :
                  entry.error === "upload_cancelled" ? "Upload cancelled" :
                  entry.status === "failed" ? entry.fileName ? "Attachment send failed" : "Send failed" :
                    sending ? entry.fileName ? "Sending attachment…" : "Sending…" : "Queued"}
              </span>
              {missing && <small>{entry.fingerprint ? "Reselect the original file to retry." : "Choose the file again to send a new attachment."}</small>}
              {upload && <UploadProgress value={upload.percentage} />}
              {entry.permanent && !entry.blocked && entry.error && <small>{authError(entry.error)}</small>}
            </div>
            {(!sending || upload) && !closedChat && <div className="outbox-actions">
              {upload && <button type="button" className="icon-button" title="Cancel upload" onClick={() => queue.cancelUpload(entry.clientMessageId)}><Icon name="close" size={17} /><span className="visually-hidden">Cancel upload</span></button>}
              {missing && entry.fingerprint && !entry.blocked && <button type="button" className="icon-button" title="Reselect attachment" onClick={() => {
                recoveryId.current = entry.clientMessageId;
                recoveryRef.current?.click();
              }}><Icon name="paperclip" size={17} /><span className="visually-hidden">Reselect attachment</span></button>}
              {(entry.status === "failed" || entry.error) && !missing && !entry.permanent && <button type="button" className="icon-button" title="Retry send" onClick={() => queue.retry(entry.clientMessageId)}><Icon name="retry" size={17} /><span className="visually-hidden">Retry send</span></button>}
              {!sending && <button type="button" className="icon-button" title={failed ? "Dismiss failed send" : "Cancel queued send"} onClick={() => queue.discard(entry.clientMessageId)}><Icon name="close" size={17} /><span className="visually-hidden">{failed ? "Dismiss failed send" : "Cancel queued send"}</span></button>}
            </div>}</div>
          </article>; })}
          <div ref={bottomRef} />
        </div>{awayFromTail && <button className="quiet-button jump-latest" type="button" onClick={() => {
          followTail.current = true;
          setAwayFromTail(false);
          bottomRef.current?.scrollIntoView({ block: "end", behavior: "instant" });
          scrollRef.current?.focus({ preventScroll: true });
        }}><Icon name="down" size={16} /> Latest messages</button>}</div>
        {closedChat ? <p className="chat-closed">This chat is read-only.</p> : <form className="composer" onSubmit={editTarget ? saveEditedMessage : sendMessage}>
          {queue.volatile && <div className="composer-storage" role="status">Browser storage is unavailable. Drafts and queued sends may be lost when this tab closes.</div>}
          {attachmentError && <p className="form-error" role="alert">{attachmentError}</p>}
          {editTarget && <div className="composer-reply"><div><strong>Editing message</strong><span>{editTarget.content}</span></div>
            <button className="icon-button" type="button" aria-label="Cancel edit" disabled={working} onClick={() => { setEditTarget(null); setActionError(""); }}><Icon name="close" size={17} /></button></div>}
          {editTarget && actionError && <p className="form-error" role="alert">{actionError}</p>}
          {!editTarget && replyTarget && <div className="composer-reply"><div><strong>Replying to {replyTarget.senderId === user.id ? "yourself" : selected.participants.find(person => person.id === replyTarget.senderId)?.displayName ?? "a message"}</strong><span>{replyTarget.content || replyTarget.attachment?.fileName || "Message"}</span></div>
            <button className="icon-button" type="button" aria-label="Cancel reply" onClick={() => setReplyTarget(null)}><Icon name="close" size={17} /></button></div>}
          {!editTarget && attachmentDraft && <div className="composer-attachment" role="group" aria-label="Attachment preview">
            {filePreview && attachmentDraft.type.startsWith("image/") ? <img className="composer-preview" src={filePreview} alt="" />
              : filePreview ? <video className="composer-preview" src={filePreview} aria-label="Attached video preview" preload="metadata" muted playsInline />
                : <span className="attachment-icon"><Icon name="paperclip" size={17} /></span>}
            <div className="composer-file-info"><strong>{attachmentDraft.name}</strong><small>{formatMediaSize(attachmentDraft.size)}{preparingFile === selected.id ? " · Preparing…" : ""}</small></div>
            <button className="icon-button" type="button" aria-label="Remove attachment" disabled={preparingFile === selected.id} onClick={() => {
              removeChosenFile(selected.id);
              composerRef.current?.focus();
            }}><Icon name="close" size={17} /></button>
          </div>}
          <input ref={fileRef} className="visually-hidden" type="file" tabIndex={-1} aria-hidden="true" accept={acceptedAttachments} onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (!file) return;
            const problem = mediaSelectionError(file, "message");
            setAttachmentError(problem ?? "");
            if (!problem) setChosenFiles(current => ({ ...current, [selected.id]: file }));
          }} />
          <input ref={recoveryRef} className="visually-hidden" type="file" tabIndex={-1} aria-hidden="true" accept={acceptedAttachments} onChange={event => {
            const file = event.currentTarget.files?.[0];
            const id = recoveryId.current;
            recoveryId.current = null;
            event.currentTarget.value = "";
            if (file && id) void queue.reselect(id, file).then(valid =>
              setNotice(valid ? "Original attachment restored. Retry when ready." : "That file does not match the original attachment."),
            () => setNotice("Couldn't restore that attachment."));
          }} />
          <div className="composer-controls">
            <button className="icon-button attach-button" type="button" aria-label="Attach a file" title="Attach a file" disabled={working || !!editTarget || preparingFile === selected.id} onClick={() => fileRef.current?.click()}><Icon name="paperclip" /></button>
            <textarea ref={composerRef} value={editTarget ? editDraft : draft} onChange={event => {
              if (editTarget) setEditDraft(event.target.value);
              else { queue.writeDraft(selected.id, event.target.value); signals.sendTyping(event.target.value); }
            }} onBlur={signals.stopTyping} onKeyDown={handleComposerKey} placeholder="Write a message…" aria-label="Write a message" aria-keyshortcuts="Enter Shift+Enter" maxLength={4000} rows={1} />
            <ContextActions label="Add emoji" icon="smile" className="composer-emoji">{close => commonReactions.map(([emoji, label]) =>
              <button type="button" aria-label={`Insert ${label.toLowerCase()} emoji`} key={emoji} onClick={() => {
                const field = composerRef.current;
                const value = editTarget ? editDraft : draft;
                const start = field?.selectionStart ?? value.length;
                const end = field?.selectionEnd ?? start;
                const next = value.slice(0, start) + emoji + value.slice(end);
                if (next.length <= 4000) {
                  if (editTarget) setEditDraft(next);
                  else queue.writeDraft(selected.id, next);
                }
                close();
                requestAnimationFrame(() => { field?.focus(); field?.setSelectionRange(start + emoji.length, start + emoji.length); });
              }}>{emoji}</button>)}</ContextActions>
            <button className="send-button" type="submit" aria-label={editTarget ? "Save edit" : attachmentDraft ? "Send attachment" : "Send message"} title={editTarget ? "Save edit" : attachmentDraft ? "Send attachment" : "Send message"}
              disabled={(editTarget ? !editDraft.trim() : !attachmentDraft && (!draft.trim() || draftQueued)) || working || preparingFile === selected.id}><Icon name={editTarget ? "check" : "send"} size={18} /></button>
          </div>
          {draftQueued && !editTarget && !attachmentDraft && <span className="composer-queued" role="status">This draft is in the outbox.</span>}
        </form>}
      </> : <div className="welcome-panel">
        <div className="welcome-art"><span className="welcome-center"><Icon name="message" size={32} /></span></div>
        <h2>No chat selected</h2><p>Choose a conversation or start a new one.</p><button className="primary-button" type="button" onClick={() => setModal("chat")}><Icon name="plus" size={18} /> Start a chat</button>
      </div>}
    </section>

    {notice && <div className="app-toast" role="status"><span>{notice}</span><button className="icon-button" type="button" aria-label="Dismiss message" onClick={() => setNotice("")}><Icon name="close" size={16} /></button></div>}
    <CallOverlay call={call} conversations={conversations} userId={user.id} />
    {detailsOpen && selected && <ConversationDetails conversation={selected} userId={user.id} onNotificationChange={rememberMute} onClose={() => setDetailsOpen(false)}
      membershipVersion={`${membershipVersions[selected.id] ?? 0}:${connectionVersion}`} messages={messages}
      hasOlder={!!olderCursors[selected.id]} olderLoading={olderLoading} onLoadOlder={loadOlder} historyLoading={historyLoading}
      onOpenMedia={setMediaSelection}
      onUpdated={addConversation} onLeft={() => {
        invalidate(selected.id); knownConversations.current.delete(selected.id);
        setDetailsOpen(false); setConversations(current => current.filter(item => item.id !== selected.id)); setSelectedId(null); navigate("chats");
      }} />}
    {mediaSelection && selected && !closedChat && <MediaViewer attachments={viewerAttachments} selectedId={mediaSelection}
      onSelect={setMediaSelection} onClose={() => setMediaSelection(null)} />}
    {storiesOpen && <StoriesDialog userId={user.id} onClose={() => setStoriesOpen(false)} />}
    {invitation !== null && <InvitationDialog initialToken={invitation} onClose={() => { setInvitation(null); navigate("chats"); }}
      onJoined={chat => { addConversation(chat); setInvitation(null); selectConversation(chat.id); }} />}
    {messageAction && <ChatDialog title="Message actions" presentation="actions" onClose={() => setMessageAction(null)}>
      {actionMessage && !closedChat && <div className="action-message-preview">
        <strong>{actionMessage.senderId === user.id ? "You" :
          selected?.participants.find(person => person.id === actionMessage.senderId)?.displayName ?? "Message"}</strong>
        <p>{actionMessage.deletedAt ? "Message deleted" :
          actionMessage.content || actionMessage.attachment?.fileName || "Attachment"}</p>
      </div>}
      {!closedChat && actionMessage && !actionMessage.deletedAt && <div className="reaction-picker" role="group" aria-label="Reactions">
        {commonReactions.map(([emoji, label]) => {
          const active = actionMessage.reactions?.some(item => item.emoji === emoji && item.reactedByMe) ?? false;
          return <button className="quiet-button" key={emoji} type="button" aria-label={label} aria-pressed={active} disabled={working}
            onClick={async () => {
              setWorking(true);
              try {
                const result = await api<MessageReactionEvent>(`conversations/${actionMessage.conversationId}/messages/${actionMessage.id}/reactions`, {
                  method: active ? "DELETE" : "POST", body: JSON.stringify({ emoji }),
                });
                updateReaction(result);
              } catch { setNotice("Couldn't update your reaction. Try again."); }
              finally { setWorking(false); }
            }}>{emoji}</button>;
        })}
      </div>}
      <div className="action-stack" role="group" aria-label="Available actions">
        {!closedChat && <button className="quiet-button" type="button" onClick={() => chooseReply(messageAction)}><Icon name="reply" size={17} /> Reply</button>}
        <button className="quiet-button" type="button" onClick={() => openForward([messageAction])}><Icon name="forward" size={17} /> Forward</button>
        {actionMessage?.content && !actionMessage.deletedAt && <button className="quiet-button" type="button" onClick={() => {
          setMessageAction(null); void copyText(actionMessage.content ?? "", "Message copied.");
        }}><Icon name="copy" size={17} /> Copy</button>}
        {actionDownload && <a className="quiet-button message-download" href={actionDownload} target="_blank" rel="noreferrer" download>
          <Icon name="download" size={17} /> Download
        </a>}
        {actionMessage && !actionMessage.deletedAt && <button className="quiet-button" type="button" onClick={() => {
          setSelecting(true); setSelectedMessages([actionMessage.id]); setMessageAction(null);
          requestAnimationFrame(() => scrollRef.current?.focus({ preventScroll: true }));
        }}><Icon name="select" size={17} /> Select</button>}
        {messageAction.senderId === user.id && !!messageAction.content && <button className="quiet-button" type="button" onClick={() => {
          setEditDraft(messageAction.content); setEditTarget(messageAction); setActionError(""); setMessageAction(null); setReplyTarget(null);
          requestAnimationFrame(() => composerRef.current?.focus());
        }}><Icon name="edit" size={17} /> Edit</button>}
        <button className="quiet-button action-delete" type="button" onClick={() => { setActionError(""); setDeleteTargets([messageAction]); setMessageAction(null); }}><Icon name="trash" size={17} /> Delete</button>
      </div>
    </ChatDialog>}
    {!!forwardTargets.length && <ChatDialog title={forwardTargets.length === 1 ? "Forward message" : `Forward ${forwardTargets.length} messages`} onClose={() => { if (!working) setForwardTargets([]); }}>
      <form className="account-form" aria-busy={working} onSubmit={forwardMessages}>
        <label>Send to<select value={forwardDestination} onChange={event => setForwardDestination(event.target.value)} disabled={working} required>
          <option value="">Choose a chat</option>{conversations.filter(chat => chat.type === "group" || chat.participants.length > 1).map(chat => <option key={chat.id} value={chat.id}>{conversationName(chat, user.id)}</option>)}
        </select></label>
        {forwardError && <p className="form-error" role="alert">{forwardError}</p>}
        <button className="primary-button" disabled={!forwardDestination || working}>{working ? "Forwarding…" : "Forward"}</button>
      </form>
    </ChatDialog>}
    {!!deleteTargets.length && <ChatDialog title={deleteTargets.length === 1 ? "Delete message?" : `Delete ${deleteTargets.length} messages?`} onClose={() => { if (!working) setDeleteTargets([]); }}>
      <p className="dialog-description">Delete from your own history{deleteTargets.every(message => message.senderId === user.id) ? " or remove messages you sent for everyone in this chat" : ""}.</p>
      {actionError && <p className="form-error" role="alert">{actionError}</p>}
      <div className="dialog-actions"><button className="quiet-button" type="button" disabled={working} onClick={() => setDeleteTargets([])}>Cancel</button>
        <button className="quiet-button" type="button" disabled={working} onClick={() => void deleteMessages("mine")}>Delete for me</button>
        {deleteTargets.every(message => message.senderId === user.id) && <button className="danger-button" type="button" disabled={working} onClick={() => void deleteMessages("everyone")}>{working ? "Deleting…" : "Delete for everyone"}</button>}</div>
    </ChatDialog>}
    {modal && <PeopleModal mode={modal} onClose={() => setModal(null)} onStart={startConversation} onCreateGroup={createGroup} busy={working} />}
  </main>;
}

function PeopleModal({ mode, onClose, onStart, onCreateGroup, busy }: {
  mode: Exclude<ModalMode, null>;
  onClose: () => void;
  onStart: (person: PublicUser) => void;
  onCreateGroup: (title: string, people: PublicUser[]) => void;
  busy: boolean;
}) {
  const [query, setQuery] = useState("");
  const [people, setPeople] = useState<PublicUser[]>([]);
  const [picked, setPicked] = useState<PublicUser[]>([]);
  const [title, setTitle] = useState("");
  const [error, setError] = useState("");
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    const value = query.trim();
    if (value.length < 2) { setPeople([]); setSearching(false); setError(""); return; }
    let active = true;
    const timer = setTimeout(() => {
      setSearching(true);
      void api<PublicUser[]>(`users/search?q=${encodeURIComponent(value)}`).then(results => {
        if (active) { setPeople(results); setError(""); }
      }).catch(caught => { if (active) setError(caught instanceof Error ? authError(caught.message) : "Search isn't available."); })
        .finally(() => { if (active) setSearching(false); });
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [query]);

  function toggle(person: PublicUser) {
    setPicked(current => current.some(item => item.id === person.id) ? current.filter(item => item.id !== person.id) : [...current, person]);
  }

  return <ChatDialog title={mode === "chat" ? "Find a person" : "Create a group"} onClose={() => { if (!busy) onClose(); }}>
    <section className="people-modal-content">
      {mode === "group" && <label className="group-title-field">Group name<input value={title} onChange={event => setTitle(event.target.value)} maxLength={120} placeholder="Weekend plans" /></label>}
      <label className="search-box modal-search"><Icon name="search" size={18} /><input autoFocus value={query} onChange={event => setQuery(event.target.value)} placeholder="Search by username" aria-label="Search by username" /></label>
      <p className="field-hint">Enter at least 2 letters of a username.</p>
      {picked.length > 0 && <div className="selected-people" aria-label="Selected members">{picked.map(person => <button type="button" key={person.id} onClick={() => toggle(person)}>{person.displayName}<span>×</span></button>)}</div>}
      <div className="people-results" aria-live="polite">
        {searching && <div className="search-state"><span className="spinner spinner-dark" /> Searching…</div>}
        {error && <p className="form-error">{error}</p>}
        {!searching && query.trim().length >= 2 && !people.length && !error && <div className="search-state">No people found for that username.</div>}
        {people.map(person => {
          const isPicked = picked.some(item => item.id === person.id);
          return <button key={person.id} className={`person-row ${isPicked ? "picked" : ""}`} type="button" onClick={() => mode === "chat" ? onStart(person) : toggle(person)} disabled={busy}>
            <Avatar name={person.displayName} size="md" /><span className="person-copy"><strong>{person.displayName}</strong><small>@{person.username}</small></span><span className="person-action">{mode === "chat" ? "Message" : isPicked ? "Selected" : "Add"}</span>
          </button>;
        })}
      </div>
      {mode === "group" && <div className="modal-footer"><span>{picked.length} member{picked.length === 1 ? "" : "s"} selected</span><button className="primary-button" type="button" disabled={busy || !title.trim() || !picked.length} onClick={() => onCreateGroup(title.trim(), picked)}>{busy ? "Creating…" : "Create group"}</button></div>}
    </section>
  </ChatDialog>;
}
