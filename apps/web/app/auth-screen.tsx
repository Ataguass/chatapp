"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { GoogleSignupGrantResponse, PublicUser } from "@messaging/contracts";
import { RecoveryDialog } from "./account-security";
import { Icon } from "./ui";
import { ThemePicker } from "./appearance";
import { authError } from "../lib/user-errors";
import type { FirebaseWebConfig } from "../lib/firebase-google";
import { withSessionLock } from "../lib/browser-session";

type AuthMode = "login" | "register";

export function AuthScreen({ onAuthenticated, notice }: { onAuthenticated: (user: PublicUser) => void; notice: string }) {
  const [mode, setMode] = useState<AuthMode>("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"password" | "google" | "signup" | null>(null);
  const [recovering, setRecovering] = useState(false);
  const [recovered, setRecovered] = useState(false);
  const [googlePopup, setGooglePopup] = useState<(() => Promise<string>) | null>(null);
  const [googleSignup, setGoogleSignup] = useState<GoogleSignupGrantResponse | null>(null);
  const signupUsername = useRef<HTMLInputElement>(null);
  const registrationName = useRef<HTMLInputElement>(null);
  const focusModeField = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      const response = await fetch("/api/session/google", { cache: "no-store", signal: controller.signal });
      const config = response.ok ? await response.json() as FirebaseWebConfig | null : null;
      if (!config) return;
      const { createGooglePopup } = await import("../lib/firebase-google");
      if (controller.signal.aborted) return;
      const popup = createGooglePopup(config);
      setGooglePopup(() => popup);
    })().catch(() => undefined);
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (googleSignup || focusModeField.current) {
      const field = !googleSignup && mode === "register" ? registrationName : signupUsername;
      field.current?.focus();
      focusModeField.current = false;
    }
  }, [googleSignup, mode]);

  async function continueWithGoogle() {
    if (busy || !googlePopup) return;
    setError("");
    setBusy("google");
    try {
      const idToken = await googlePopup();
      const response = await withSessionLock(() => fetch("/api/session/google", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "continue", idToken }),
      }));
      if (response.status === 202) {
        setGoogleSignup(await response.json() as GoogleSignupGrantResponse);
        setUsername("");
        setDisplayName("");
        setPassword("");
        setRecovered(false);
      } else {
        const payload = await response.json() as PublicUser & { error?: string };
        if (!response.ok) throw new Error(payload.error ?? "service_unavailable");
        onAuthenticated(payload);
      }
    } catch (caught) {
      const code = caught instanceof Error && "code" in caught && typeof caught.code === "string"
        ? caught.code : caught instanceof Error ? caught.message : "";
      if (code !== "auth/popup-closed-by-user" && code !== "auth/cancelled-popup-request") {
        setError(googleAuthError(code));
      }
    } finally {
      setBusy(null);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(googleSignup ? "signup" : "password");
    setError("");
    try {
      const response = await withSessionLock(() => fetch(googleSignup ? "/api/session/google" : "/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(googleSignup
          ? { action: "signup", signupGrant: googleSignup.signupGrant, username, displayName }
          : { action: mode, username, password, displayName }),
      }));
      const payload = await response.json() as PublicUser & { error?: string };
      if (!response.ok) {
        if (payload.error === "invalid_google_grant") setGoogleSignup(null);
        throw new Error(payload.error ?? "service_unavailable");
      }
      onAuthenticated(payload);
    } catch (caught) {
      const code = caught instanceof Error ? caught.message : "";
      setError(googleSignup ? googleAuthError(code) : authError(code));
    } finally {
      setBusy(null);
    }
  }

  return <main className="auth-screen">
    <section className="auth-story">
      <div className="brand brand-light"><span className="brand-mark"><Icon name="message" size={19} /></span><span>chatapp</span></div>
      <div className="story-copy"><p className="auth-title">Private messaging</p><p>Chats, stories, and calls with the people you choose.</p></div>
      <div className="story-orbit orbit-one" aria-hidden="true" /><div className="story-orbit orbit-two" aria-hidden="true" />
    </section>
    <section className="auth-panel">
      <div className="auth-form-wrap">
        <div className="auth-appearance"><ThemePicker /></div>
        <div className="auth-heading"><span className="mobile-auth-brand">Chatapp</span>
          <h1>{googleSignup ? "Choose your username" : mode === "login" ? "Sign in to Chatapp" : "Create your account"}</h1>
          {googleSignup ? <p>Use 3–32 letters, numbers, or underscores.</p>
            : mode === "register" && <p>Choose a username your friends can find.</p>}
        </div>
        {(recovered || notice) && <p className="dialog-feedback" role="status">{recovered ? "Password reset. Sign in with your new password, then generate new recovery codes in Settings." : notice}</p>}
        <form className="auth-form" onSubmit={submit} aria-busy={busy === "password" || busy === "signup"}>
          {mode === "register" && !googleSignup && <label>Display name<input ref={registrationName} autoComplete="name" value={displayName} onChange={event => setDisplayName(event.target.value)} placeholder="What should we call you?" maxLength={100} /></label>}
          <label>Username<input ref={signupUsername} autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={event => setUsername(event.target.value)} placeholder="your_username" minLength={3} maxLength={32} pattern={googleSignup ? "[a-zA-Z0-9_]{3,32}" : undefined} required /></label>
          {googleSignup
            ? <label>Display name (optional)<input autoComplete="name" value={displayName} onChange={event => setDisplayName(event.target.value)} maxLength={100} /></label>
            : <label>Password<input type="password" autoComplete={mode === "login" ? "current-password" : "new-password"} value={password} onChange={event => setPassword(event.target.value)} placeholder={mode === "register" ? "At least 12 characters" : undefined} minLength={12} maxLength={128} required /></label>}
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="primary-button auth-submit" disabled={!!busy}>
            {busy && busy !== "google" && <span className="spinner" aria-hidden="true" />}
            {mode === "login" && !googleSignup ? "Sign in" : "Create account"}
          </button>
        </form>
        {googleSignup ? <p className="auth-switch"><button type="button" disabled={!!busy} onClick={() => {
          focusModeField.current = true;
          setGoogleSignup(null); setMode("login"); setError("");
        }}>Back to sign in</button></p> : <>
          {googlePopup && <button type="button" className="auth-google" disabled={!!busy}
            aria-busy={busy === "google"} onClick={continueWithGoogle}>
            <img src="/google-g.png" width={20} height={20} alt="" />
            {busy === "google" ? "Connecting to Google…" : "Continue with Google"}
          </button>}
          {mode === "login" && <p className="auth-switch"><button type="button" disabled={!!busy} onClick={() => setRecovering(true)}>Forgot password?</button></p>}
          <p className="auth-switch">{mode === "login" ? "New around here?" : "Already have an account?"} <button type="button" disabled={!!busy} onClick={() => {
            focusModeField.current = true;
            setMode(mode === "login" ? "register" : "login");
            setError("");
          }}>{mode === "login" ? "Create an account" : "Sign in"}</button></p>
        </>}
      </div>
    </section>
    {recovering && <RecoveryDialog initialUsername={username} onClose={() => setRecovering(false)} onRecovered={name => {
      setUsername(name); setPassword(""); setError(""); setRecovering(false); setRecovered(true);
    }} />}
  </main>;
}

function googleAuthError(code: string) {
  const messages: Record<string, string> = {
    invalid_google_proof: "Continue with Google again to get a fresh sign-in.",
    invalid_google_grant: "Your signup expired. Continue with Google again.",
    google_enrollment_unavailable: "Google signup is paused. Existing Chatapp accounts can still sign in.",
    account_changed_retry: "Your account changed. Continue with Google again.",
    not_found: "Google sign-in is unavailable right now.",
    "auth/popup-blocked": "Allow pop-ups for this site, then continue with Google again.",
    "auth/network-request-failed": "Google couldn’t connect. Check your connection and try again.",
    "auth/unauthorized-domain": "Google sign-in is unavailable on this web address.",
  };
  return messages[code] ?? authError(code);
}
