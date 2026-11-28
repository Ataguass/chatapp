export class ApiError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | undefined;
  readonly requestId: string | undefined;

  constructor(status: number, code: string, headers?: Headers) {
    super(code);
    this.name = "ApiError";
    this.status = status;
    this.requestId = headers?.get("X-Request-Id") ?? undefined;
    const retry = headers?.get("Retry-After");
    if (retry) {
      const delay = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
      if (Number.isFinite(delay)) this.retryAfterMs = Math.max(0, delay);
    }
  }

  get retryable() {
    return this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

export async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const code = typeof payload?.error === "string" ? payload.error : `request_failed_${response.status}`;
    throw new ApiError(response.status, code, response.headers);
  }
  if (response.status === 204) return undefined as T;
  try {
    return await response.json() as T;
  } catch {
    throw new ApiError(502, "invalid_response", response.headers);
  }
}

export async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { ...init, cache: "no-store" });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new ApiError(0, "network_unavailable");
  }
  return readJson<T>(response);
}
