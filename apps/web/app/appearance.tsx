"use client";

import { useEffect, useSyncExternalStore } from "react";
import { parseTheme, themeStorageKey } from "../lib/theme";
import { Icon } from "./ui";

const changeEvent = "chatapp:appearance";

function subscribe(callback: () => void) {
  window.addEventListener(changeEvent, callback);
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener(changeEvent, callback);
    window.removeEventListener("storage", callback);
  };
}

function save(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* The current tab still applies the choice. */ }
  window.dispatchEvent(new Event(changeEvent));
}

function read(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function themeSnapshot() {
  return parseTheme(read(themeStorageKey) ?? document.documentElement.dataset.theme ?? null);
}

function applyTheme(theme: ReturnType<typeof parseTheme>) {
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

export function ThemePicker({ compact = false }: { compact?: boolean }) {
  const theme = useSyncExternalStore(subscribe, themeSnapshot, () => "system");
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === themeStorageKey || event.key === null) applyTheme(parseTheme(event.newValue));
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  return <label className={`theme-picker${compact ? " theme-compact" : ""}`} title="Color theme">
    {compact ? <Icon name="appearance" size={20} /> : <span>Color theme</span>}
    <select aria-label="Color theme" value={theme} onChange={event => {
      const next = parseTheme(event.currentTarget.value);
      applyTheme(next);
      save(themeStorageKey, next);
    }}>
      <option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option>
    </select>
  </label>;
}
