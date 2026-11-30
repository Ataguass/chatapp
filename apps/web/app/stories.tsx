"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { PublicStory, PublicUser, StoryPrivacy, StoryVisibility } from "@messaging/contracts";
import { api } from "../lib/client-api";
import { ApiError } from "../lib/http-error";
import { formatMediaSize, mediaSelectionError, storyCaptionHeader } from "../lib/media";
import { uploadMedia } from "../lib/upload-media";
import { ChatDialog } from "./chat-dialog";
import { UploadProgress, useFilePreview } from "./media-asset";
import { StoryViewer } from "./story-viewer";
import { Avatar, Icon, SkeletonList } from "./ui";

type Feed = { stories: PublicStory[]; nextCursor: string | null };
const audiences: { value: StoryVisibility; label: string }[] = [
  { value: "connections", label: "Connections" }, { value: "everyone", label: "Everyone on Chatapp" },
  { value: "selected", label: "Selected accounts" }, { value: "excluded", label: "Connections except selected accounts" },
];

export function StoriesDialog({ userId, onClose }: { userId: string; onClose: () => void }) {
  const [feed, setFeed] = useState<Feed>({ stories: [], nextCursor: null });
  const [mode, setMode] = useState<"feed" | "new" | "privacy">("feed");
  const [selected, setSelected] = useState<PublicStory | null>(null);
  const [viewerEntryFocus, setViewerEntryFocus] = useState<number | null>(0);
  const [viewers, setViewers] = useState<{ user: PublicUser; viewedAt: string }[] | null>(null);
  const [viewerCursor, setViewerCursor] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [privacy, setPrivacy] = useState<StoryPrivacy | null>(null);
  const [chosen, setChosen] = useState<Record<string, PublicUser>>({});
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<PublicUser[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [feedFailed, setFeedFailed] = useState(false);
  const [retryFeed, setRetryFeed] = useState(0);
  const [retryPrivacy, setRetryPrivacy] = useState(0);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [viewProblem, setViewProblem] = useState(false);
  const [returnToPost, setReturnToPost] = useState(false);
  const [upload, setUpload] = useState<{ value: number | null } | null>(null);
  const storyKey = useRef<string | null>(null);
  const publishing = useRef(false);
  const opening = useRef(false);
  const uploadController = useRef<AbortController | null>(null);
  const preview = useFilePreview(file);
  useEffect(() => () => uploadController.current?.abort(), []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void api<Feed>("stories/feed", { signal }).then(value => { if (!signal.aborted) setFeed(value); })
      .catch(() => { if (!signal.aborted) setFeedFailed(true); })
      .finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [retryFeed]);

  useEffect(() => {
    if (mode !== "privacy" && mode !== "new") return;
    const controller = new AbortController();
    const { signal } = controller;
    void api<StoryPrivacy>("stories/privacy", { signal }).then(value => { if (!signal.aborted) setPrivacy(value); })
      .catch(() => { if (!signal.aborted && mode === "privacy") setError("Couldn't load story privacy."); });
    return () => controller.abort();
  }, [mode, retryPrivacy]);

  useEffect(() => {
    if (mode !== "privacy" || query.trim().length < 2) { setFound([]); return; }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api<PublicUser[]>(`users/search?q=${encodeURIComponent(query.trim())}`, { signal: controller.signal })
        .then(value => { if (!controller.signal.aborted) setFound(value); })
        .catch(() => { if (!controller.signal.aborted) setError("Couldn't search for accounts."); });
    }, 220);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [mode, query]);

  async function run(action: () => Promise<void>, fallback: string) {
    if (busy) return;
    setBusy(true); setError(""); setFeedback("");
    try { await action(); }
    catch { setError(fallback); }
    finally { setBusy(false); }
  }

  async function publish(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || publishing.current || !text.trim() && !file) return;
    const caption = file ? storyCaptionHeader(text) : text.trim();
    if (caption === null) { setError("Media captions can contain one line of basic Latin text. Text stories support Unicode and multiple lines."); return; }
    publishing.current = true;
    setBusy(true); setError(""); setFeedback("");
    const controller = new AbortController();
    uploadController.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(file ? 120_000 : 20_000)]);
    try {
      const clientId = storyKey.current ??= crypto.randomUUID();
      const headers = new Headers({ "X-Chatapp-Message-Account": userId });
      if (file) {
        headers.set("Content-Type", file.type);
        headers.set("X-File-Name", encodeURIComponent(file.name));
        headers.set("X-Client-Message-Id", clientId);
        if (caption) headers.set("X-Message-Text", caption);
        setUpload({ value: null });
      }
      const story = file
        ? await uploadMedia<PublicStory>("stories/media", file, headers, signal, value => setUpload({ value }))
        : await api<PublicStory>("stories", { method: "POST", headers, signal, body: JSON.stringify({ clientId, text: caption }) });
      setFeed(current => ({ ...current, stories: [story, ...current.stories.filter(item => item.id !== story.id)] }));
      setMode("feed"); setText(""); setFile(null); storyKey.current = null;
      setFeedback("Story posted.");
    } catch (caught) {
      setError(controller.signal.aborted ? "Upload cancelled. The file is still selected." :
        caught instanceof ApiError && caught.message === "media_quota_exceeded" ? "This account has reached its media storage limit." :
        caught instanceof ApiError && caught.status === 413 ? "The file exceeds the server upload limit." :
        "Couldn't post the story. Check the file type or try again.");
    } finally {
      publishing.current = false;
      uploadController.current = null;
      setUpload(null); setBusy(false);
    }
  }

  function unavailable(id: string) {
    setSelected(current => current?.id === id ? null : current);
    setFeed(current => ({ ...current, stories: current.stories.filter(item => item.id !== id) }));
    setError("This story has expired or is no longer available.");
  }

  function open(story: PublicStory, entryFocus: number | null = 0) {
    if (busy || opening.current) return;
    opening.current = true;
    setBusy(true); setError(""); setFeedback(""); setViewProblem(false);
    void (async () => {
      try {
        const fresh = await api<PublicStory>(`stories/${story.id}`);
        if (fresh.author.id !== userId && !fresh.viewed) {
          try {
            await api(`stories/${story.id}/views`, { method: "POST" });
            setFeed(current => ({ ...current, stories: current.stories.map(item => item.id === story.id ? { ...item, viewed: true } : item) }));
          } catch (caught) {
            if (caught instanceof ApiError && [401, 403, 404, 410].includes(caught.status)) throw caught;
            setViewProblem(true);
          }
        }
        setViewerEntryFocus(entryFocus);
        setSelected(fresh); setViewers(null); setViewerCursor(null); setConfirmDelete(false);
      } catch (caught) {
        if (caught instanceof ApiError && [401, 403, 404, 410].includes(caught.status)) unavailable(story.id);
        else setError("Couldn't open this story. Try again.");
      } finally { opening.current = false; setBusy(false); }
    })();
  }

  function loadViewers() {
    if (!selected) return;
    void run(async () => {
      const result = await api<{ viewers: { user: PublicUser; viewedAt: string }[]; nextCursor: string | null }>(
        `stories/${selected.id}/viewers${viewerCursor ? `?cursor=${encodeURIComponent(viewerCursor)}` : ""}`);
      setViewers(current => [...(current ?? []), ...result.viewers]); setViewerCursor(result.nextCursor);
    }, "Couldn't load viewers.");
  }

  const index = selected ? feed.stories.findIndex(story => story.id === selected.id) : -1;
  return <ChatDialog title="Stories" presentation={selected ? "story" : "modal"} onClose={() => { if (!busy) onClose(); }}>
    <div className="dialog-content-stack" aria-busy={busy || loading}>
      {!selected && <div className="account-tabs" role="group" aria-label="Story sections">
        {(["feed", "new", "privacy"] as const).map(value => <button key={value} type="button" aria-pressed={mode === value} disabled={busy} onClick={() => {
          setMode(value); setError(""); setFeedback(""); setReturnToPost(false);
        }}>{value === "feed" ? "Feed" : value === "new" ? "New story" : "Audience"}</button>)}
      </div>}
      {mode === "feed" && !selected && <>
        {!feed.stories.length && loading && <SkeletonList label="Loading stories…" />}
        {!feed.stories.length && !loading && !feedFailed && <div className="workspace-empty"><Icon name="story" size={28} /><strong>No active stories</strong></div>}
        {feedFailed && <div className="notice-stack"><p className="form-error" role="alert">Couldn't load stories.</p>
          <button className="quiet-button" type="button" onClick={() => {
            setFeedFailed(false); setLoading(true); setRetryFeed(value => value + 1);
          }}>Retry stories</button>
        </div>}
        {feed.stories.map(story => <button className={`workspace-row story-row${!story.viewed && story.author.id !== userId ? " story-unread" : ""}`} id={`story-${story.id}`} type="button" disabled={busy} key={story.id} onClick={() => open(story)}>
          <span className="story-avatar"><Avatar name={story.author.displayName} src={story.author.avatarUrl} /></span><span className="workspace-row-copy"><strong>{story.author.id === userId ? "Your story" : story.author.displayName}</strong>
            <span>{story.type === "text" ? story.text : story.type === "image" ? "Photo" : "Video"}</span></span>
          <span>{story.viewed ? "Viewed" : story.author.id === userId ? "" : "New"}</span>
        </button>)}
        {feed.nextCursor && <button type="button" className="quiet-button" disabled={busy} onClick={() => void run(async () => {
          const page = await api<Feed>(`stories/feed?cursor=${encodeURIComponent(feed.nextCursor!)}`);
          setFeed(current => ({ stories: [...current.stories, ...page.stories.filter(item => !current.stories.some(prior => prior.id === item.id))], nextCursor: page.nextCursor }));
        }, "Couldn't load more stories.")}>More stories</button>}
      </>}
      {selected && <>
        <StoryViewer key={selected.id} story={selected} index={index} count={feed.stories.length} busy={busy} interacting={!!viewers || confirmDelete} entryFocus={viewerEntryFocus}
          onBack={() => { const id = selected.id; setSelected(null); setError(""); requestAnimationFrame(() => document.getElementById(`story-${id}`)?.focus()); }}
          onStep={(direction, manual) => {
            const item = feed.stories[index + direction];
            if (item) open(item, manual ? direction : null);
          }}
          onExpired={() => unavailable(selected.id)} />
        {viewProblem && <div className="notice-stack"><p className="field-hint" role="status">Couldn’t record this view yet.</p>
          <button className="quiet-button" type="button" disabled={busy} onClick={() => open(selected)}>Retry view confirmation</button></div>}
        {selected.author.id === userId && <>
          <div className="dialog-actions">
            <button type="button" className="quiet-button" disabled={busy || !!viewers && !viewerCursor} onClick={loadViewers}>{viewerCursor ? "More viewers" : "Viewers"}</button>
            <button type="button" className="danger-button" disabled={busy} onClick={() => setConfirmDelete(true)}>Delete story</button>
          </div>
          {viewers && <section aria-label="Story viewers">{viewers.length ? viewers.map(viewer => <div className="workspace-row" key={viewer.user.id}>
            <Avatar name={viewer.user.displayName} src={viewer.user.avatarUrl} size="sm" /><span className="workspace-row-copy">
              <strong>{viewer.user.displayName}</strong><time dateTime={viewer.viewedAt}>{new Date(viewer.viewedAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</time></span>
          </div>) : <p>No views yet.</p>}</section>}
          {confirmDelete && <div className="account-confirm"><p>Remove this story from the feed?</p><div className="dialog-actions">
            <button type="button" className="quiet-button" disabled={busy} onClick={() => setConfirmDelete(false)}>Cancel</button>
            <button type="button" className="danger-button" disabled={busy} onClick={() => void run(async () => {
              await api(`stories/${selected.id}`, { method: "DELETE" });
              setFeed(current => ({ ...current, stories: current.stories.filter(item => item.id !== selected.id) }));
              setSelected(null);
            }, "Couldn't delete this story.")}>Remove story</button></div></div>}
        </>}
      </>}
      {mode === "new" && <form className="account-form story-compose" onSubmit={publish}>
        <label>{file ? "Caption (optional)" : "Story text"}<textarea value={text} onChange={event => { setText(event.target.value); storyKey.current = null; setError(""); }} rows={3} maxLength={1000} disabled={busy} /></label>
        <label>Optional photo or video<input type="file" accept="image/jpeg,image/png,image/webp,video/mp4" disabled={busy} onChange={event => {
          const chosen = event.target.files?.[0];
          event.currentTarget.value = "";
          if (!chosen) return;
          const problem = mediaSelectionError(chosen, "story");
          setError(problem ?? "");
          if (!problem) { setFile(chosen); storyKey.current = null; }
        }} /></label>
        {file && <div className="story-composer-preview" aria-label="Story media preview">
          {preview && (file.type.startsWith("image/") ? <img src={preview} alt="Selected story photo" /> :
            <video src={preview} controls preload="metadata" playsInline aria-label="Selected story video" />)}
          <div><span>{file.name} · {formatMediaSize(file.size)}</span>
            <button className="icon-button" type="button" aria-label="Remove story attachment" disabled={busy} onClick={() => { setFile(null); storyKey.current = null; setError(""); }}><Icon name="close" size={18} /></button></div>
        </div>}
        <button className="quiet-button story-audience-shortcut" type="button" disabled={busy} onClick={() => { setReturnToPost(true); setMode("privacy"); setError(""); }}>
          <Icon name="shield" size={17} />{privacy ? audiences.find(item => item.value === privacy.visibility)?.label : "Story audience"}
        </button>
        <p className="dialog-description">Stories expire after 24 hours.</p>
        {upload && <div className="story-upload"><UploadProgress value={upload.value} />
          <button className="quiet-button" type="button" onClick={() => uploadController.current?.abort()}>Cancel upload</button></div>}
        <button className="primary-button" disabled={busy || (!text.trim() && !file)}>{busy ? "Posting…" : "Post story"}</button>
      </form>}
      {mode === "privacy" && (privacy ? <form className="account-form" onSubmit={event => {
        event.preventDefault();
        void run(async () => {
          const policy = await api<StoryPrivacy>("stories/privacy", { method: "PATCH", body: JSON.stringify(privacy) });
          setPrivacy(policy); setFeedback("Story audience saved.");
          if (returnToPost) { setReturnToPost(false); setMode("new"); }
        }, "Couldn't save the story audience.");
      }}><label>Who can see your stories<select value={privacy.visibility} onChange={event => setPrivacy({
        visibility: event.target.value as StoryVisibility, userIds: [],
      })}>{audiences.map(audience => <option key={audience.value} value={audience.value}>{audience.label}</option>)}</select></label>
        {(privacy.visibility === "selected" || privacy.visibility === "excluded") && <>
          <label>Find accounts by username<input value={query} onChange={event => setQuery(event.target.value)} /></label>
          {privacy.userIds.map(id => <div className="workspace-row" key={id}><span className="workspace-row-copy">{chosen[id]?.displayName ?? `Account ending in ${id.slice(-6)}`}</span>
            <button type="button" className="quiet-button" onClick={() => setPrivacy({ ...privacy, userIds: privacy.userIds.filter(personId => personId !== id) })}>Remove</button></div>)}
          {found.filter(person => !privacy.userIds.includes(person.id)).map(person => <div className="workspace-row" key={person.id}><span className="workspace-row-copy">{person.displayName} · @{person.username}</span>
            <button type="button" className="quiet-button" onClick={() => {
              setChosen(current => ({ ...current, [person.id]: person })); setPrivacy({ ...privacy, userIds: [...privacy.userIds, person.id] });
            }}>Add</button></div>)}
        </>}
        <button className="primary-button" disabled={busy}>Save audience</button>
      </form> : !error && <p>Loading audience settings…</p>)}
      {error && <p className="form-error" role="alert">{error}</p>}
      {mode === "privacy" && !privacy && error && <button className="quiet-button" type="button" onClick={() => {
        setError(""); setRetryPrivacy(value => value + 1);
      }}>Retry audience settings</button>}
      {feedback && <p className="dialog-feedback" role="status">{feedback}</p>}
    </div>
  </ChatDialog>;
}
