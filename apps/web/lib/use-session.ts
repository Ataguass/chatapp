import { useCallback, useEffect, useRef, useState } from "react";
import type { PublicUser } from "@messaging/contracts";
import { ApiError } from "./http-error.ts";
import { getBrowserSession, sessionChangeKey } from "./browser-session.ts";
import { sessionRejected } from "./client-api.ts";

export function useSession() {
  const [user, setUser] = useState<PublicUser | null>(null);
  const [status, setStatus] = useState<"checking" | "ready" | "unavailable">("checking");
  const [notice, setNotice] = useState("");
  const pending = useRef<AbortController | null>(null);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hasSession = useRef(false);

  const authenticate = useCallback((value: PublicUser) => {
    pending.current?.abort();
    clearTimeout(retry.current);
    hasSession.current = true;
    setUser(value); setStatus("ready"); setNotice("");
  }, []);

  const signOut = useCallback((message = "") => {
    pending.current?.abort();
    clearTimeout(retry.current);
    hasSession.current = false;
    setUser(null); setNotice(message); setStatus("ready");
  }, []);

  const check = useCallback(function checkSession(confirmedAttempt = false) {
    if (pending.current && !pending.current.signal.aborted) return;
    clearTimeout(retry.current);
    const controller = new AbortController();
    pending.current = controller;
    void getBrowserSession(controller.signal).then(value => {
      if (!controller.signal.aborted) authenticate(value);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) {
        // An older request may race a refresh response whose cookies are still being applied.
        if (hasSession.current && !confirmedAttempt) {
          retry.current = setTimeout(() => checkSession(true), 350);
        } else signOut(hasSession.current ? "Your session ended. Sign in again to continue." : "");
      } else {
        setStatus("unavailable");
      }
    }).finally(() => {
      if (pending.current === controller) pending.current = null;
    });
  }, [authenticate, signOut]);

  useEffect(() => {
    const resume = () => check();
    const visible = () => { if (document.visibilityState === "visible") check(); };
    const cookieChanged = (event: StorageEvent) => {
      if (event.key !== sessionChangeKey) return;
      pending.current?.abort();
      setUser(null);
      setStatus("checking");
      check();
    };
    check();
    window.addEventListener("online", resume);
    window.addEventListener(sessionRejected, resume);
    window.addEventListener("storage", cookieChanged);
    document.addEventListener("visibilitychange", visible);
    return () => {
      pending.current?.abort();
      clearTimeout(retry.current);
      window.removeEventListener("online", resume);
      window.removeEventListener(sessionRejected, resume);
      window.removeEventListener("storage", cookieChanged);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [check]);

  return { user, status, notice, check, authenticate, signOut, setUser };
}
