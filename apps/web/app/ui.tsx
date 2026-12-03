import { memo, useRef, useState, type ReactNode } from "react";

function initials(name: string) {
  return name.trim().split(/\s+/).slice(0, 2).map(part => part.charAt(0).toUpperCase()).join("") || "?";
}

function colorIndex(name: string) {
  return [...name].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 6;
}

export function Avatar({ name, size = "md", online = false, src }: { name: string; size?: "sm" | "md" | "lg"; online?: boolean; src?: string | null }) {
  const [failed, setFailed] = useState<string | null>(null);
  return <span className={`avatar avatar-${size} avatar-tone-${colorIndex(name)}`} role="img" aria-label={online ? `${name}, online` : name}>
    {src && src !== failed ? <img src={src} alt="" referrerPolicy="no-referrer" onError={() => setFailed(src)} /> : initials(name)}
    {online && <i className="online-dot" aria-hidden="true" />}
  </span>;
}

export const Icon = memo(function Icon({ name, size = 20 }: { name: string; size?: number }) {
  const common = { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true as const };
  const paths: Record<string, ReactNode> = {
    settings: <><path d="M10 3h4l1 3 3 1 2-1 2 4-2 2v2l2 2-2 4-3-1-2 1-1 3h-4l-1-3-3-1-2 1-2-4 2-2v-2L2 10l2-4 3 1 2-1z"/><circle cx="12" cy="13" r="3"/></>,
    person: <><circle cx="12" cy="8" r="3.5"/><path d="M5 20v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2"/></>,
    bell: <><path d="M6 9a6 6 0 0 1 12 0c0 5 2 6 2 7H4c0-1 2-2 2-7M10 20a2 2 0 0 0 4 0"/></>,
    devices: <><path d="M13 18H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v1M7 21h6"/><rect x="16" y="10" width="6" height="11" rx="1.5"/></>,
    reply: <path d="m10 7-6 5 6 5v-4h3a6 6 0 0 1 6 5c1-6-1-9-6-9h-3z"/>,
    forward: <path d="m14 7 6 5-6 5v-4h-3a6 6 0 0 0-6 5c-1-6 1-9 6-9h3z"/>,
    more: <><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></>,
    retry: <><path d="M4 12a8 8 0 1 1 2.3 5.7M4 12V5m0 7h7"/></>,
    download: <><path d="M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4"/></>,
    pause: <><path d="M9 5v14m6-14v14"/></>,
    play: <path d="m8 5 11 7-11 7z"/>,
    smile: <><circle cx="12" cy="12" r="9"/><path d="M8 14c1.5 2.7 6.5 2.7 8 0M9 9h.01m6 0h.01"/></>,
    mute: <><path d="M18 8a6 6 0 0 0-8-5m-4 7c0 4-1 7-3 8h18l-2-1m-9 4a2 2 0 0 0 4 0M3 3l18 18" /></>,
    alert: <><circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 3h.01"/></>,
    copy: <><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></>,
    check: <path d="m5 12 4 4 10-10"/>,
    chevron: <path d="m9 6 6 6-6 6"/>,
    history: <><circle cx="12" cy="12" r="8"/><path d="M12 7v5l4 2"/></>,
    story: <><circle cx="12" cy="12" r="9" strokeDasharray="4 3"/><circle cx="12" cy="12" r="4"/></>,
    shield: <><path d="m12 22 5-4a7 7 0 0 0 3-6V5l-8-3-8 3v7a7 7 0 0 0 3 6z"/><path d="m9 12 2 2 4-4"/></>,
    edit: <><path d="m4 16 11-11 4 4L8 20H4zM13 7l4 4"/></>,
    search: <><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 4.2 4.2" /></>,
    appearance: <><circle cx="12" cy="12" r="8" /><path d="M12 4v16m0-3 4-4m-4 0 5-5" /></>,
    down: <path d="m6 9 6 6 6-6" />,
    plus: <><path d="M12 5v14M5 12h14" /></>,
    send: <><path d="m21 3-7.2 18-3.6-7.2L3 10.2 21 3Z" /><path d="M10.2 13.8 15 9" /></>,
    paperclip: <><path d="m8.5 12.5 7-7a4 4 0 0 1 5.7 5.7l-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2" /></>,
    logout: <><path d="M10 17l5-5-5-5M15 12H3" /><path d="M12 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-6" /></>,
    close: <><path d="m18 6-12 12M6 6l12 12" /></>,
    back: <><path d="m15 18-6-6 6-6" /></>,
    select: <><rect x="3.5" y="3.5" width="17" height="17" rx="4"/><path d="m8 12 2.5 2.5 5-5"/></>,
    trash: <><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5"/></>,
    phone: <path d="M6.6 3h3l1.5 4.5-2.4 1.9a15 15 0 0 0 5.9 5.9l1.9-2.4L21 14.4v3a3 3 0 0 1-3.1 3C10 19.8 4.2 14 3.6 6.1A3 3 0 0 1 6.6 3Z"/>,
    video: <><rect x="3" y="6" width="12" height="12" rx="2"/><path d="m15 10 6-3v10l-6-3"/></>,
    users: <><path d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="10" cy="7" r="4" /><path d="M20 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8" /></>,
    image: <><rect x="3" y="3" width="18" height="18" rx="3" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="m21 15-5-5L5 21" /></>,
    message: <><path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8A8.5 8.5 0 0 1 8.7 3.9a8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5Z" /></>,
  };
  return <svg {...common}>{paths[name] ?? paths.message}</svg>;
});

export function ContextActions({ label, children, icon = "more", className = "" }: {
  label: string;
  children: (close: () => void) => ReactNode;
  icon?: string;
  className?: string;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  function close() {
    if (details.current) details.current.open = false;
    trigger.current?.focus({ preventScroll: true });
  }
  return <details ref={details} className={`context-actions ${className}`} onKeyDown={event => {
    if (!details.current?.open) return;
    if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation(); close();
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const targets = [...details.current.querySelectorAll<HTMLButtonElement>(".context-options button:not(:disabled)")];
    if (!targets.length) return;
    event.preventDefault();
    const current = targets.indexOf(document.activeElement as HTMLButtonElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    targets[(current < 0 ? step === 1 ? 0 : targets.length - 1 : (current + step + targets.length) % targets.length)]?.focus();
  }} onBlur={event => {
    if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
  }}>
    <summary ref={trigger} className="icon-button" aria-label={label} title={label}><Icon name={icon} size={19} /></summary>
    <div className="context-options">{children(close)}</div>
  </details>;
}

export function SkeletonList({ label, history = false }: { label: string; history?: boolean }) {
  return <div className={`skeleton-list${history ? " history-loading" : ""}`} role="status">
    <span className="visually-hidden">{label}</span>
    {[0, 1, 2].map(row => <div className="skeleton-row" key={row} aria-hidden="true">
      <span className="skeleton-avatar" /><span className="skeleton-label" />
    </div>)}
  </div>;
}
