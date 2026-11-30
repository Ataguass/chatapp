import { sessionRejected } from "./client-api.ts";
import { ApiError, readJson } from "./http-error.ts";

export function uploadMedia<T>(endpoint: string, file: File, headers: Headers, signal: AbortSignal,
  onProgress: (percentage: number | null) => void) {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const xhr = new XMLHttpRequest();
    const cancel = () => xhr.abort();
    let previous: number | null | undefined;
    function finish() {
      signal.removeEventListener("abort", cancel);
      xhr.upload.onprogress = xhr.onload = xhr.onerror = xhr.onabort = null;
    }
    xhr.open("POST", "/api/backend/" + endpoint);
    for (const [name, value] of headers) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = event => {
      const value = event.lengthComputable && event.total > 0 ? Math.min(100, Math.round(event.loaded * 100 / event.total)) : null;
      if (value === previous) return;
      previous = value;
      onProgress(value);
    };
    xhr.onload = () => {
      finish();
      if (!xhr.status) { reject(new ApiError(0, "network_unavailable")); return; }
      const received = new Headers();
      for (const name of ["Retry-After", "X-Request-Id"]) {
        const value = xhr.getResponseHeader(name);
        if (value) received.set(name, value);
      }
      const body = xhr.status === 204 ? null : xhr.responseText || null;
      void readJson<T>(new Response(body, { status: xhr.status, headers: received })).then(resolve, error => {
        if (error instanceof ApiError && (error.status === 401 || error.message === "account_changed")) window.dispatchEvent(new Event(sessionRejected));
        reject(error);
      });
    };
    xhr.onerror = () => { finish(); reject(new ApiError(0, "network_unavailable")); };
    xhr.onabort = () => { finish(); reject(signal.reason ?? new DOMException("Upload cancelled", "AbortError")); };
    signal.addEventListener("abort", cancel, { once: true });
    try { xhr.send(file); } catch (error) { finish(); reject(error); }
  });
}
