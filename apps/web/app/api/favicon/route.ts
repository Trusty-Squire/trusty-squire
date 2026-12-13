import { NextResponse, type NextRequest } from "next/server";

export const runtime = "nodejs";

const MAX_HOSTNAME_LENGTH = 253;
const MAX_CACHE_ENTRIES = 500;
const HIT_TTL_MS = 24 * 60 * 60 * 1000;
const MISS_TTL_MS = 5 * 60 * 1000;
const MAX_REDIRECTS = 3;
export const FETCH_TIMEOUT_MS = 3_000;
export const MAX_FAVICON_BYTES = 128 * 1024;

const HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const PUBLIC_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const GSTATIC_HOST_RE = /^[a-z0-9-]+\.gstatic\.com$/;

const BLOCKED_TLDS = new Set([
  "alt",
  "arpa",
  "corp",
  "example",
  "home",
  "internal",
  "intranet",
  "invalid",
  "lan",
  "local",
  "localdomain",
  "localhost",
  "onion",
  "private",
  "test",
]);

const ALLOWED_RASTER_MIMES = new Set([
  "image/png",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

type CacheEntry =
  | {
      kind: "hit";
      body: Uint8Array<ArrayBuffer>;
      contentType: string;
      expiresAt: number;
    }
  | {
      kind: "miss";
      expiresAt: number;
    };

const faviconCache = new Map<string, CacheEntry>();

export function clearFaviconCacheForTest(): void {
  faviconCache.clear();
}

export function getFaviconCacheSizeForTest(): number {
  return faviconCache.size;
}

/**
 * Strictly validates that `raw` is a bare public DNS hostname.
 * Rejects IPv4/IPv6 literals, localhost, private/internal TLDs, userinfo,
 * ports, paths, schemes, and control characters before any network call.
 */
export function validatePublicHostname(raw: string | null): string | null {
  if (raw === null || raw.length === 0 || raw.length > MAX_HOSTNAME_LENGTH) {
    return null;
  }
  const normalized = raw.toLowerCase();
  if (!HOSTNAME_RE.test(normalized)) {
    return null;
  }
  const labels = normalized.split(".");
  const tld = labels[labels.length - 1];
  if (tld === undefined || !PUBLIC_TLD_RE.test(tld) || BLOCKED_TLDS.has(tld)) {
    return null;
  }
  if (labels[0] === "localhost") {
    return null;
  }
  return normalized;
}

/**
 * Allows only HTTPS requests to approved Google favicon upstream hosts
 * without custom ports or embedded credentials.
 */
export function isApprovedUpstreamUrl(url: URL): boolean {
  if (url.protocol !== "https:") return false;
  if (url.port !== "" || url.username !== "" || url.password !== "") return false;
  const host = url.hostname.toLowerCase();
  return host === "www.google.com" || GSTATIC_HOST_RE.test(host);
}

/**
 * Inspects actual leading magic bytes to confirm a supported raster image format.
 * Never trusts an upstream Content-Type header on its own.
 */
export function sniffRasterMime(bytes: Uint8Array): string | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  // GIF: GIF87a or GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }

  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }

  // ICO / CUR: 00 00 (01|02) 00 <count > 0>
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    (bytes[2] === 0x01 || bytes[2] === 0x02) &&
    bytes[3] === 0x00 &&
    ((bytes[4]! | (bytes[5]! << 8)) > 0)
  ) {
    return "image/x-icon";
  }

  return null;
}

function getCached(domain: string, now: number): CacheEntry | null {
  const entry = faviconCache.get(domain);
  if (entry === undefined) return null;
  if (entry.expiresAt <= now) {
    faviconCache.delete(domain);
    return null;
  }
  // Refresh LRU recency.
  faviconCache.delete(domain);
  faviconCache.set(domain, entry);
  return entry;
}

function setCached(domain: string, entry: CacheEntry): void {
  if (faviconCache.has(domain)) {
    faviconCache.delete(domain);
  } else if (faviconCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = faviconCache.keys().next().value;
    if (oldest !== undefined) {
      faviconCache.delete(oldest);
    }
  }
  faviconCache.set(domain, entry);
}

function parseRasterContentType(header: string | null): string | null {
  if (header === null) return null;
  const mime = header.split(";")[0]?.trim().toLowerCase() ?? "";
  return ALLOWED_RASTER_MIMES.has(mime) ? mime : null;
}

async function fetchWithValidatedRedirects(
  initialUrl: URL,
  signal: AbortSignal,
): Promise<Response | null> {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (signal.aborted || !isApprovedUpstreamUrl(currentUrl)) {
      return null;
    }

    let res: Response;
    try {
      res = await fetch(currentUrl.toString(), {
        signal,
        redirect: "manual",
        headers: {
          Accept:
            "image/png,image/webp,image/x-icon,image/vnd.microsoft.icon,image/jpeg,image/gif",
        },
      });
    } catch {
      return null;
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (signal.aborted || location === null || hop === MAX_REDIRECTS) {
        return null;
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        return null;
      }
      if (!isApprovedUpstreamUrl(nextUrl)) {
        return null;
      }
      currentUrl = nextUrl;
      continue;
    }

    return res;
  }

  return null;
}

async function readBodyWithByteLimit(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (signal.aborted) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }

  const declaredLen = response.headers.get("content-length");
  if (declaredLen !== null) {
    const parsed = Number(declaredLen);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
  }

  if (response.body === null) {
    try {
      const buf = await response.arrayBuffer();
      if (signal.aborted || buf.byteLength === 0 || buf.byteLength > maxBytes) {
        return null;
      }
      return new Uint8Array(buf);
    } catch {
      return null;
    }
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      const { done, value } = await reader.read();
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return null;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }

  if (signal.aborted || total === 0) return null;

  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function notFoundResponse(): NextResponse {
  return new NextResponse(null, {
    status: 404,
    headers: {
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function hitResponse(body: Uint8Array<ArrayBuffer>, contentType: string): NextResponse {
  return new NextResponse(body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const domain = validatePublicHostname(request.nextUrl.searchParams.get("domain"));
  if (domain === null) {
    return new NextResponse(null, {
      status: 400,
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  const now = Date.now();
  const cached = getCached(domain, now);
  if (cached !== null) {
    return cached.kind === "hit"
      ? hitResponse(cached.body, cached.contentType)
      : notFoundResponse();
  }

  const initialUrl = new URL(
    `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64`,
  );
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort(new DOMException("Favicon upstream timed out", "TimeoutError"));
  }, FETCH_TIMEOUT_MS);

  try {
    const upstream = await fetchWithValidatedRedirects(initialUrl, controller.signal);
    if (upstream === null) {
      return notFoundResponse();
    }

    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => undefined);
      setCached(domain, { kind: "miss", expiresAt: Date.now() + MISS_TTL_MS });
      return notFoundResponse();
    }

    const headerMime = parseRasterContentType(upstream.headers.get("content-type"));
    if (headerMime === null) {
      await upstream.body?.cancel().catch(() => undefined);
      return notFoundResponse();
    }

    const bytes = await readBodyWithByteLimit(upstream, MAX_FAVICON_BYTES, controller.signal);
    if (bytes === null) {
      return notFoundResponse();
    }

    const verifiedMime = sniffRasterMime(bytes);
    if (verifiedMime === null) {
      return notFoundResponse();
    }

    setCached(domain, {
      kind: "hit",
      body: bytes,
      contentType: verifiedMime,
      expiresAt: Date.now() + HIT_TTL_MS,
    });
    return hitResponse(bytes, verifiedMime);
  } finally {
    clearTimeout(timeoutId);
  }
}
