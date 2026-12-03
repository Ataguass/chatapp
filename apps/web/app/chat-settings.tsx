"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { AccountDevice, PublicUser } from "@messaging/contracts";
import { api } from "../lib/client-api";
import { ChatDialog } from "./chat-dialog";
import { AccountSecurity } from "./account-security";
import { Avatar, Icon } from "./ui";
import { ThemePicker } from "./appearance";

type BlockPage = { users: PublicUser[]; nextCursor: string | null };
export type ProfileFields = { displayName: string; bio: string | null; avatarUrl: string | null };
const sections = {
  Profile: { icon: "person", description: "Choose what people see when they open your profile." },
  Appearance: { icon: "appearance", description: "Choose a theme and message spacing for this browser." },
  Privacy: { icon: "shield", description: "Manage blocked accounts, your password, and recovery codes." },
  Notifications: { icon: "bell", description: "Choose how Chatapp can notify you about messages." },
  Devices: { icon: "devices", description: "Review your signed-in devices and end sessions you no longer use." },
} as const;
type Section = keyof typeof sections;
const sectionNames = Object.keys(sections) as Section[];

export function ChatSettings({ user, compact, onDensityChange, onSave, onSignOut, onDeleted, onPasswordChanged }: {
  user: PublicUser;
  compact: boolean;
  onDensityChange: (value: boolean) => void;
  onSave: (values: ProfileFields) => Promise<void>;
  onSignOut: (everywhere: boolean) => Promise<void>;
  onDeleted: () => void;
  onPasswordChanged: () => void;
}) {
  const [section, setSection] = useState<Section>("Profile");
  const [displayName, setDisplayName] = useState(user.displayName);
  const [bio, setBio] = useState(user.bio ?? "");
  const [avatarUrl, setAvatarUrl] = useState(user.avatarUrl ?? "");
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const [pushEnabled, setPushEnabled] = useState<boolean | null>(null);
  const [blocks, setBlocks] = useState<BlockPage>({ users: [], nextCursor: null });
  const [devices, setDevices] = useState<AccountDevice[]>([]);
  const [revokeDevice, setRevokeDevice] = useState<AccountDevice | null>(null);
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const displayNameInput = useRef<HTMLInputElement>(null);
  const profile = { displayName: displayName.trim(), bio: bio.trim() || null, avatarUrl: avatarUrl.trim() || null };
  const profileChanged = profile.displayName !== user.displayName || profile.bio !== (user.bio ?? null) ||
    profile.avatarUrl !== (user.avatarUrl ?? null);

  function resetProfile() {
    setDisplayName(user.displayName);
    setBio(user.bio ?? "");
    setAvatarUrl(user.avatarUrl ?? "");
    setError("");
    setFeedback("");
    displayNameInput.current?.focus();
  }

  useEffect(() => {
    if (section === "Profile" || section === "Appearance") return;
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    const request = section === "Privacy"
      ? api<BlockPage>("users/me/blocks", { signal }).then(result => { if (!signal.aborted) setBlocks(result); })
      : section === "Notifications"
        ? api<{ pushEnabled: boolean }>("push/preferences", { signal }).then(result => { if (!signal.aborted) setPushEnabled(result.pushEnabled); })
        : api<AccountDevice[]>("users/me/devices", { signal }).then(result => { if (!signal.aborted) setDevices(result); });
    void request.catch(() => { if (!signal.aborted) setError(`Couldn't load ${section.toLowerCase()} settings.`); })
      .finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [section, revision]);

  async function run(action: () => Promise<void>, fallback: string) {
    if (busy) return;
    setBusy(true); setError(""); setFeedback("");
    try { await action(); }
    catch (caught) { setError(caught instanceof Error && caught.message === "invalid_avatar_url" ? "Use an HTTPS link for the profile photo." : fallback); }
    finally { setBusy(false); }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!profile.displayName || !profileChanged) return;
    await run(async () => {
      await onSave(profile);
      setFeedback("Profile saved.");
    }, "Couldn't save your profile.");
  }

  return <div className="workspace-body settings-body">
    <header className="workspace-heading"><h1>Settings</h1></header>
    <div className="settings-layout">
      <nav className="settings-nav" aria-label="Settings sections">
        {sectionNames.map(tab => <button type="button" key={tab} aria-pressed={tab === section} disabled={busy} onClick={() => {
          if (tab === section) return;
          setSection(tab); setLoading(tab !== "Profile" && tab !== "Appearance"); setError(""); setFeedback(""); setConfirmSignOut(false);
        }}><Icon name={sections[tab].icon} size={19} /><span>{tab}</span>{tab === section && <Icon name="chevron" size={14} />}</button>)}
      </nav>
      <section className="settings-content" aria-labelledby="settings-section-heading">
        <header className="settings-section-heading">
          <h2 id="settings-section-heading">{section}</h2>
          <p>{sections[section].description}</p>
        </header>
        {section !== "Profile" && feedback && <p className="workspace-feedback" role="status">{feedback}</p>}
        {error && <p className="workspace-feedback is-error" role="alert">{error} {section !== "Profile" && <button type="button" className="text-button" onClick={() => { setError(""); setRevision(value => value + 1); }}>Refresh</button>}</p>}
        {section === "Profile" && <form className="workspace-card account-form settings-profile" onSubmit={save} aria-busy={busy}>
          <div className="profile-summary settings-profile-summary">
            <Avatar name={user.displayName} src={user.avatarUrl} size="lg" />
            <div><h3>{user.displayName}</h3><p>@{user.username}</p></div>
          </div>
          <div className="settings-profile-fields">
            <label>Display name<input ref={displayNameInput} autoComplete="name" value={displayName} maxLength={100} required onChange={event => setDisplayName(event.target.value)} /></label>
            <label>Bio<textarea value={bio} maxLength={500} rows={3} onChange={event => setBio(event.target.value)} /></label>
            <div className="settings-photo-field">
              <label>Profile photo URL<input type="url" autoComplete="url" value={avatarUrl} placeholder="https://…" aria-describedby="profile-photo-hint" maxLength={2048} onChange={event => setAvatarUrl(event.target.value)} /></label>
              <p className="field-hint" id="profile-photo-hint">Use an HTTPS image link or leave it blank to show your initials.</p>
            </div>
          </div>
          <div className="settings-profile-footer">
            <span role="status">{busy ? "Saving profile…" : profileChanged ? "Unsaved changes" : feedback}</span>
            <div>
              {profileChanged && <button className="quiet-button" type="button" disabled={busy} onClick={resetProfile}>Discard changes</button>}
              <button className="primary-button" disabled={busy || !profileChanged || !profile.displayName}>{busy ? "Saving…" : "Save profile"}</button>
            </div>
          </div>
        </form>}
        {section === "Appearance" && <section className="workspace-card workspace-settings-card appearance-card" aria-label="Appearance">
          <ThemePicker />
          <label className="account-toggle conversation-toggle"><input type="checkbox" role="switch" checked={compact} onChange={event => onDensityChange(event.target.checked)} /> Compact messages</label>
        </section>}
        {section === "Privacy" && <>
          <section className="workspace-card workspace-settings-card" aria-label="Blocked accounts" aria-busy={loading}>
            <h2>Blocked accounts</h2>
            {!blocks.users.length && <p>{loading ? "Loading blocked accounts…" : "You haven’t blocked anyone."}</p>}
            {blocks.users.map(person => <div className="workspace-row" key={person.id}><Avatar name={person.displayName} size="sm" /><div className="workspace-row-copy"><strong>{person.displayName}</strong><span>@{person.username}</span></div>
              <button type="button" className="quiet-button" disabled={busy} onClick={() => void run(async () => {
                await api(`users/${person.id}/block`, { method: "DELETE" });
                setBlocks(current => ({ ...current, users: current.users.filter(item => item.id !== person.id) }));
                setFeedback(`Unblocked ${person.displayName}.`);
              }, "Couldn't unblock that account.")}>Unblock</button></div>)}
            {blocks.nextCursor && <button type="button" className="quiet-button" disabled={busy || loading} onClick={() => void run(async () => {
              const result = await api<BlockPage>(`users/me/blocks?cursor=${encodeURIComponent(blocks.nextCursor!)}`);
              setBlocks(current => ({ users: [...current.users, ...result.users], nextCursor: result.nextCursor }));
            }, "Couldn't load more accounts.")}>Show more</button>}
          </section>
          <div className="workspace-card workspace-settings-card account-settings">
            <AccountSecurity username={user.username} onDeleted={onDeleted} onPasswordChanged={onPasswordChanged} />
          </div>
        </>}
        {section === "Notifications" && <section className="workspace-card workspace-settings-card" aria-label="Notifications" aria-busy={loading || busy}>
          <h2>Message notifications</h2>
          <label className="account-toggle conversation-toggle"><input type="checkbox" role="switch" checked={pushEnabled === true} disabled={loading || busy || pushEnabled === null} onChange={event => {
            const checked = event.target.checked;
            void run(async () => {
              const previous = pushEnabled;
              setPushEnabled(checked);
              try {
                const result = await api<{ pushEnabled: boolean }>("push/preferences", { method: "PATCH", body: JSON.stringify({ pushEnabled: checked }) });
                setPushEnabled(result.pushEnabled); setFeedback("Notification preference saved.");
              } catch (error) { setPushEnabled(previous); throw error; }
            }, "Couldn't update notifications.");
          }} /> Allow push notifications</label>
          <p>This preference applies across your devices. You can mute individual conversations from the chat header.</p>
        </section>}
        {section === "Devices" && <section className="workspace-card workspace-settings-card" aria-label="Connected devices" aria-busy={loading || busy}>
          <h2>Connected devices</h2>
          {!devices.length && <p>{loading ? "Loading devices…" : "No devices to show."}</p>}
          {devices.map(device => <div className="workspace-row" key={device.id}><span className="device-symbol"><Icon name="shield" size={18} /></span><div className="workspace-row-copy"><strong>{device.deviceName}{device.current ? " · This device" : ""}</strong><span>{device.platform} · Active {new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(device.lastSeenAt))}</span></div>
            {!device.current && <button type="button" className="quiet-button" disabled={busy} onClick={() => { setError(""); setRevokeDevice(device); }}>Sign out device</button>}</div>)}
          <div className="dialog-actions">
            <button className="quiet-button" type="button" disabled={busy} onClick={() => void run(() => onSignOut(false), "Couldn't sign out.")}>Sign out</button>
            <button className="quiet-button" type="button" disabled={busy} onClick={() => { setError(""); setConfirmSignOut(true); }}>Sign out on all devices</button>
          </div>
        </section>}
      </section>
    </div>
    {revokeDevice && <ChatDialog title="Sign out this device?" onClose={() => { if (!busy) setRevokeDevice(null); }}>
      <p className="dialog-description">{revokeDevice.deviceName} will need to sign in again.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions"><button className="quiet-button" type="button" disabled={busy} onClick={() => setRevokeDevice(null)}>Cancel</button>
        <button className="danger-button" type="button" disabled={busy} onClick={() => void run(async () => {
          await api(`users/me/devices/${revokeDevice.id}`, { method: "DELETE" });
          setDevices(current => current.filter(item => item.id !== revokeDevice.id));
          setRevokeDevice(null); setFeedback("Device signed out.");
        }, "Couldn't sign out that device.")}>Sign out device</button></div>
    </ChatDialog>}
    {confirmSignOut && <ChatDialog title="Sign out everywhere?" onClose={() => { if (!busy) setConfirmSignOut(false); }}>
      <p className="dialog-description">Every device, including this one, will need to sign in again.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions"><button className="quiet-button" type="button" disabled={busy} onClick={() => setConfirmSignOut(false)}>Cancel</button>
        <button className="danger-button" type="button" disabled={busy} onClick={() => void run(() => onSignOut(true), "Couldn't sign out every device.")}>Sign out everywhere</button></div>
    </ChatDialog>}
  </div>;
}
