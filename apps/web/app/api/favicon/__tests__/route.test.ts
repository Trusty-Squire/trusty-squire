import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  GET,
  MAX_FAVICON_BYTES,
  clearFaviconCacheForTest,
  getFaviconCacheSizeForTest,
  validatePublicHostname,
} from "../route";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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

    const second = await GET(makeRequest("railway.app"));
    expect(second.status).toBe(200);
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(PNG_BYTES);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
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
  });

  it("rejects oversized (>128 KB) upstream bodies with 404 even without Content-Length", async () => {
    const oversized = new Uint8Array(MAX_FAVICON_BYTES + 1);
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
  });

  it("returns 404 when upstream times out or throws", async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new DOMException("Timed out", "TimeoutError"));
    vi.stubGlobal("fetch", fetchSpy);

    const res = await GET(makeRequest("slow-site.dev"));
    expect(res.status).toBe(404);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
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
