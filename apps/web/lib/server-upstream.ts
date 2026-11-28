import { ApiError } from "./http-error.ts";

export async function fetchUpstream(url: string, init: RequestInit = {}, timeoutMs = 10_000) {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal;
  try {
    return await fetch(url, { ...init, signal, cache: "no-store" });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new ApiError(503, "service_unavailable");
  } finally {
    clearTimeout(timer);
  }
}

export function upstreamError(error: unknown) {
  if (!(error instanceof ApiError)) throw error;
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (error.retryAfterMs !== undefined) headers.set("Retry-After", String(Math.ceil(error.retryAfterMs / 1000)));
  if (error.requestId) headers.set("X-Request-Id", error.requestId);
  return Response.json({ error: error.message }, { status: error.status, headers });
}

export function withUpstreamErrors<Args extends unknown[]>(route: (...args: Args) => Promise<Response>) {
  return async (...args: Args) => {
    try {
      return await route(...args);
    } catch (error) {
      return upstreamError(error);
    }
  };
}
