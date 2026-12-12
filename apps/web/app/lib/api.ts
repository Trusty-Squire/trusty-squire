// Browser-side API client. /v1/* is same-origin (proxied to the API in
// next.config), so the ts_session cookie rides along automatically.

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export async function apiGet<T>(path: string): Promise<T> {
  return request<T>("GET", path);
}

export async function apiPost<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return request<T>("POST", path, body, signal);
}

export async function apiPut<T>(path: string, body?: unknown): Promise<T> {
  return request<T>("PUT", path, body);
}

export async function apiPatch<T>(path: string, body?: unknown): Promise<T> {
  return request<T>("PATCH", path, body);
}

export async function apiDelete<T>(path: string, body?: unknown): Promise<T> {
  return request<T>("DELETE", path, body);
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch(path, {
    method,
    signal,
    credentials: "include",
    // Vault state and the audit trail change constantly; skip the HTTP cache.
    cache: "no-store",
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  if (!res.ok) {
    let detail = res.statusText || `HTTP ${res.status}`;
    let data: unknown;
    try {
      const parsed = (await res.json()) as { error?: string };
      data = parsed;
      if (typeof parsed.error === "string") detail = parsed.error;
    } catch {
      /* non-JSON error body — keep statusText */
    }
    throw new ApiError(res.status, detail, data);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** Compact relative time, e.g. "3d ago". */
export function timeAgo(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const min = Math.floor(diffMs / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}
