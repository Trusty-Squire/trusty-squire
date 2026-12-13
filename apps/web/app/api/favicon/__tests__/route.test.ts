import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  FETCH_TIMEOUT_MS,
  GET,
  MAX_FAVICON_BYTES,
  clearFaviconCacheForTest,
  getFaviconCacheSizeForTest,
  isApprovedUpstreamUrl,
  sniffRasterMime,
  validatePublicHostname,
} from "../route";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const ICO_BYTES = new Uint8Array([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10]);

function makeRequest(domain?: string): NextRequest {
  const url =
    domain === undefined
      ? "https://trustysquire.ai/api/favicon"
      : `https://trustysquire.ai/api/favicon?domain=${encodeURIComponent(domain)}`;
  return new NextRequest(url);
}

beforeEach(() => {
  clearFaviconCacheForTest();
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("/api/favicon SSRF validation and proxy hardening", () => {
  it.each([
    ["missing domain", undefined],
    ["empty string", ""],
    ["IPv4 loopback", "127.0.0.1"],
    ["AWS/GCP metadata IPv4", "169.254.169.254"],
    ["RFC1918 IPv4", "10.0.0.1"],
    ["IPv6 loopback", "[::1]"],
    ["bare IPv6", "::1"],
    ["localhost", "localhost"],
    ["subdomain of localhost", "app.localhost"],
    ["localhost prefix", "localhost.example.com"],
    ["internal TLD", "foo.internal"],
    ["GCP metadata host", "metadata.google.internal"],
    ["local mDNS TLD", "printer.local"],
    ["lan TLD", "router.lan"],
    ["home.arpa", "router.home.arpa"],
    ["private TLD", "db.private"],
    ["port suffix", "example.com:8080"],
    ["userinfo injection", "user@example.com"],
    ["path injection", "example.com/favicon.ico"],
    ["scheme injection", "https://example.com"],
    ["query injection", "example.com?foo=1"],
    ["leading dot", ".example.com"],
    ["trailing dot", "example.com."],
    ["double dot", "a..example.com"],
    ["spaces", " example.com "],
    ["numeric TLD", "foo.123"],
  ])("rejects %s (%s) with 400 before any network call", async (_label, domain) => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const res = await GET(makeRequest(domain));
    expect(res.status).toBe(400);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("normalizes uppercase hostnames and accepts valid public domains", () => {
    expect(validatePublicHostname("Railway.App")).toBe("railway.app");
    expect(validatePublicHostname("api.sub-domain.co.uk")).toBe("api.sub-domain.co.uk");
    expect(validatePublicHostname("xn--bcher-kva.example.org")).toBe("xn--bcher-kva.example.org");
  });

  it("returns raster bytes with 24h public Cache-Control + nosniff and serves subsequent hits from LRU cache", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(PNG_BYTES, {
        status: 200,
        headers: { "content-type": "image/png; charset=binary" },
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    const first = await GET(makeRequest("Railway.App"));
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("image/png");
    expect(first.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(first.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(PNG_BYTES);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[1]?.redirect).toBe("manual");

    const second = await GET(makeRequest("railway.app"));
    expect(second.status).toBe(200);
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(PNG_BYTES);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("follows HTTPS redirects only to approved upstream hosts", async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: {
            location: "https://t0.gstatic.com/faviconV2?url=https://railway.app&size=64",
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response(PNG_BYTES, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      );
    vi.stubGlobal("fetch", fetchSpy);

    const res = await GET(makeRequest("railway.app"));
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[1]?.[0]).toBe(
      "https://t0.gstatic.com/faviconV2?url=https://railway.app&size=64",
    );
  });

  it.each([
    ["metadata IPv4 over HTTP", "http://169.254.169.254/latest/meta-data/"],
    ["loopback IPv4 over HTTPS", "https://127.0.0.1/favicon.ico"],
    ["arbitrary external host", "https://evil.example/icon.png"],
    ["downgrade to HTTP on gstatic", "http://t0.gstatic.com/faviconV2?size=64"],
    ["non-default port on gstatic", "https://t0.gstatic.com:8443/faviconV2?size=64"],
    ["userinfo on gstatic", "https://user@t0.gstatic.com/faviconV2?size=64"],
  ])("blocks upstream redirect to %s (%s) without fetching it", async (_label, location) => {
    const fetchSpy = vi.fn().mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location },
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    const res = await GET(makeRequest("redirect-test.dev"));
    expect(res.status).toBe(404);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(getFaviconCacheSizeForTest()).toBe(0);
  });

  it("aborts redirect loops past the hop cap without caching", async () => {
    const fetchSpy = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: "https://t0.gstatic.com/loop" },
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    const res = await GET(makeRequest("loop-site.dev"));
    expect(res.status).toBe(404);
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(getFaviconCacheSizeForTest()).toBe(0);
  });

  it("validates approved upstream URLs strictly", () => {
    expect(isApprovedUpstreamUrl(new URL("https://www.google.com/s2/favicons"))).toBe(true);
    expect(isApprovedUpstreamUrl(new URL("https://t3.gstatic.com/faviconV2"))).toBe(true);
    expect(isApprovedUpstreamUrl(new URL("http://www.google.com/s2/favicons"))).toBe(false);
    expect(isApprovedUpstreamUrl(new URL("https://gstatic.com.evil.com/icon"))).toBe(false);
  });

  it.each([
    ["PNG", PNG_BYTES, "image/png"],
    ["JPEG", JPEG_BYTES, "image/jpeg"],
    ["GIF", GIF_BYTES, "image/gif"],
    ["WebP", WEBP_BYTES, "image/webp"],
    ["ICO", ICO_BYTES, "image/x-icon"],
  ])("accepts verified %s magic bytes", async (_label, bytes, expectedMime) => {
    expect(sniffRasterMime(bytes)).toBe(expectedMime);
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(bytes, {
        status: 200,
        headers: { "content-type": expectedMime },
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    const res = await GET(makeRequest(`${_label.toLowerCase()}-icon.dev`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(expectedMime);
  });

  it.each([
    ["SVG masquerading as image/png", "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"],
    ["HTML masquerading as image/png", "<!doctype html><html><body>hi</body></html>"],
    ["plain text masquerading as image/png", "not-an-image-at-all"],
  ])("rejects %s before caching even when Content-Type claims image/png", async (_label, payload) => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(payload, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    const res = await GET(makeRequest("spoofed-mime.dev"));
    expect(res.status).toBe(404);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(getFaviconCacheSizeForTest()).toBe(0);
  });

  it.each([
    "image/svg+xml",
    "image/svg+xml; charset=utf-8",
    "text/html",
    "application/javascript",
    "application/octet-stream",
    "",
  ])("rejects non-raster upstream content-type %s with 404", async (contentType) => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response("<svg><script>alert(1)</script></svg>", {
        status: 200,
        headers: contentType ? { "content-type": contentType } : {},
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    const res = await GET(makeRequest("evil-svg.dev"));
    expect(res.status).toBe(404);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(getFaviconCacheSizeForTest()).toBe(0);
  });

  it("rejects oversized (>128 KB) upstream bodies with 404 even without Content-Length", async () => {
    const oversized = new Uint8Array(MAX_FAVICON_BYTES + 1);
    oversized.set(PNG_BYTES, 0);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oversized.subarray(0, 65_536));
        controller.enqueue(oversized.subarray(65_536));
        controller.close();
      },
    });
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    const res = await GET(makeRequest("huge-icon.dev"));
    expect(res.status).toBe(404);
    expect(getFaviconCacheSizeForTest()).toBe(0);
  });

  it("returns 404 when upstream times out or throws", async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new DOMException("Timed out", "TimeoutError"));
    vi.stubGlobal("fetch", fetchSpy);

    const res = await GET(makeRequest("slow-site.dev"));
    expect(res.status).toBe(404);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("enforces one shared 3s deadline across a multi-hop redirect chain and body read", async () => {
    vi.useFakeTimers();
    const seenSignals: AbortSignal[] = [];

    const fetchSpy = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal;
      seenSignals.push(signal);

      return new Promise<Response>((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new DOMException("Timed out", "TimeoutError"));
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });

        // Each hop stays individually under 3s (1.7s each), so a per-hop timer would
        // allow the chain to take 3.4s+, whereas a shared 3s deadline must abort hop 2.
        const hopIndex = seenSignals.length;
        setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          if (hopIndex === 1) {
            resolve(
              new Response(null, {
                status: 301,
                headers: {
                  location: "https://t0.gstatic.com/faviconV2?url=https://slow-chain.dev&size=64",
                },
              }),
            );
          } else {
            resolve(
              new Response(PNG_BYTES, {
                status: 200,
                headers: { "content-type": "image/png" },
              }),
            );
          }
        }, 1_700);
      });
    });
    vi.stubGlobal("fetch", fetchSpy);

    const resPromise = GET(makeRequest("slow-chain.dev"));
    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS + 50);
    const res = await resPromise;

    expect(res.status).toBe(404);
    expect(seenSignals).toHaveLength(2);
    expect(seenSignals[0]).toBe(seenSignals[1]);
    expect(seenSignals[0]?.aborted).toBe(true);
    expect(getFaviconCacheSizeForTest()).toBe(0);
  });

  it("aborts a stalled body stream when the shared 3s deadline expires mid-read", async () => {
    vi.useFakeTimers();

    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(PNG_BYTES.subarray(0, 4));
        // Never enqueue remaining bytes or close.
      },
    });
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(stalledStream, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    const resPromise = GET(makeRequest("stalled-body.dev"));
    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS + 50);
    const res = await resPromise;

    expect(res.status).toBe(404);
    expect(getFaviconCacheSizeForTest()).toBe(0);
  });

  it("returns 404 when upstream responds with 404", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(PNG_BYTES, {
        status: 404,
        headers: { "content-type": "image/png" },
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    const res = await GET(makeRequest("missing-icon.dev"));
    expect(res.status).toBe(404);
  });

  it("bounds the in-memory LRU cache to 500 entries", async () => {
    const fetchSpy = vi.fn().mockImplementation(
      () =>
        new Response(PNG_BYTES, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    for (let i = 0; i < 510; i += 1) {
      const res = await GET(makeRequest(`svc-${i}.dev`));
      expect(res.status).toBe(200);
    }
    expect(getFaviconCacheSizeForTest()).toBe(500);
  });
});
