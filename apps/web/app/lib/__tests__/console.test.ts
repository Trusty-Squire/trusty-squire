// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLIPBOARD_CLEAR_MS,
  copySecretWithAutoClear,
  detectBrowserLabel,
  formatCurrencyAmount,
  formatRevealedFields,
  resetClipboardClearTimerForTest,
} from "../console";
import { buildContentSecurityPolicy, resolveFramingPolicy } from "../../../proxy";

afterEach(() => {
  resetClipboardClearTimerForTest();
  vi.useRealTimers();
});

describe("detectBrowserLabel", () => {
  it("detects Chrome on Linux accurately without misidentifying as iOS", () => {
    const ua =
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
    expect(detectBrowserLabel(ua)).toBe("Chrome · Linux");
    const androidUa =
      "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36";
    expect(detectBrowserLabel(androidUa)).toBe("Chrome · Android");
  });

  it("detects Safari on macOS and iOS accurately", () => {
    const macUa =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
    expect(detectBrowserLabel(macUa)).toBe("Safari · macOS");

    const iosUa =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
    expect(detectBrowserLabel(iosUa)).toBe("Safari · iOS");
  });

  it("detects Edge and Firefox on Windows", () => {
    const edgeUa =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0";
    expect(detectBrowserLabel(edgeUa)).toBe("Edge · Windows");

    const ffUa =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:127.0) Gecko/20100101 Firefox/127.0";
    expect(detectBrowserLabel(ffUa)).toBe("Firefox · Windows");
  });

  it("omits the hint when userAgent is empty or unknown", () => {
    expect(detectBrowserLabel("")).toBeNull();
    expect(detectBrowserLabel("custom-agent/1.0")).toBeNull();
  });
});

describe("formatRevealedFields & formatCurrencyAmount", () => {
  it("returns raw value for single-field credentials and key=value lines for multi-field", () => {
    expect(formatRevealedFields({ value: "sk_live_123" })).toBe("sk_live_123");
    expect(formatRevealedFields({ key_id: "AKIA", secret: "xyz" })).toBe(
      "key_id=AKIA\nsecret=xyz",
    );
  });

  it("formats USD and zero-decimal JPY amounts accurately", () => {
    expect(formatCurrencyAmount(3900, "USD")).toBe("$39.00");
    expect(formatCurrencyAmount(1500, "JPY")).toBe("¥1,500");
  });
});

describe("copySecretWithAutoClear", () => {
  it("writes the secret and clears the clipboard after 30s only if it still matches", async () => {
    vi.useFakeTimers();
    let stored = "";
    const clipboard = {
      writeText: vi.fn(async (text: string) => {
        stored = text;
      }),
      readText: vi.fn(async () => stored),
    };

    const result = await copySecretWithAutoClear(async () => "sk_secret_copy", {
      clipboard,
      clipboardItemCtor: undefined,
    });
    expect(result.copied).toBe(true);
    expect(stored).toBe("sk_secret_copy");

    await vi.advanceTimersByTimeAsync(CLIPBOARD_CLEAR_MS - 1000);
    expect(stored).toBe("sk_secret_copy");

    await vi.advanceTimersByTimeAsync(1000);
    expect(stored).toBe("");
  });

  it("does not overwrite the clipboard after 30s if the user copied something else", async () => {
    vi.useFakeTimers();
    let stored = "";
    const clipboard = {
      writeText: vi.fn(async (text: string) => {
        stored = text;
      }),
      readText: vi.fn(async () => stored),
    };

    await copySecretWithAutoClear(async () => "sk_secret_copy", {
      clipboard,
      clipboardItemCtor: undefined,
    });
    stored = "different user text";

    await vi.advanceTimersByTimeAsync(CLIPBOARD_CLEAR_MS);
    expect(stored).toBe("different user text");
  });

  it("keeps the earlier secret's 30s cleanup active when a subsequent retry fails", async () => {
    vi.useFakeTimers();
    let stored = "";
    let failWrite = false;
    const clipboard = {
      writeText: vi.fn(async (text: string) => {
        if (failWrite) throw new Error("NotAllowedError");
        stored = text;
      }),
      readText: vi.fn(async () => stored),
    };

    const first = await copySecretWithAutoClear(async () => "sk_first_secret", {
      clipboard,
      clipboardItemCtor: undefined,
    });
    expect(first.copied).toBe(true);
    expect(stored).toBe("sk_first_secret");

    // Second copy fails during passkey ceremony or clipboard write.
    failWrite = true;
    const failedRetry = await copySecretWithAutoClear(async () => "sk_second_secret", {
      clipboard,
      clipboardItemCtor: undefined,
    });
    expect(failedRetry.copied).toBe(false);

    // Re-enable writeText so cleanup can clear the clipboard; original timer must still fire.
    failWrite = false;
    await vi.advanceTimersByTimeAsync(CLIPBOARD_CLEAR_MS);
    expect(stored).toBe("");
  });

  it("awaits the same secret promise when ClipboardItem write rejects early (never calls resolver twice)", async () => {
    const resolveSecret = vi.fn(async () => "sk_once_only");
    class FakeClipboardItem {
      constructor(public items: Record<string, Blob | PromiseLike<Blob>>) {}
    }
    const clipboard = {
      write: vi.fn(async () => {
        throw new Error("NotAllowedError: activation expired");
      }),
      writeText: vi.fn(async () => undefined),
    };

    const result = await copySecretWithAutoClear(resolveSecret, {
      clipboard,
      clipboardItemCtor: FakeClipboardItem as unknown as typeof ClipboardItem,
    });

    expect(result.copied).toBe(false);
    expect(result.text).toBe("sk_once_only");
    expect(resolveSecret).toHaveBeenCalledTimes(1);
  });
});

describe("proxy CSP and SDK approval sheet framing policy", () => {
  it("enforces strict nonce script-src and frame-ancestors 'none' across console and HTML routes", () => {
    for (const pathname of [
      "/",
      "/vault",
      "/vault/activity",
      "/vault/settings",
      "/compare",
      "/compare/trusty-squire-vs-1password-mcp",
      "/services",
      "/services/clerk",
      "/blog",
      "/guides",
      "/integrations",
      "/use-cases",
      "/privacy",
      "/terms",
      "/start",
    ]) {
      const { csp, allowFraming } = buildContentSecurityPolicy({
        pathname,
        searchParams: new URLSearchParams(),
        nonce: "test-nonce-123",
      });
      expect(allowFraming).toBe(false);
      expect(csp).toContain("script-src 'self' 'nonce-test-nonce-123' 'strict-dynamic'");
      expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
      expect(csp).not.toContain("unsafe-eval");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("object-src 'none'");
    }
  });

  it("allows framing ONLY for validated return_origin on embedded SDK approval sheets", () => {
    const allowed = resolveFramingPolicy(
      "/vault/fetch/apr_1",
      new URLSearchParams("embed=sheet&return_origin=https://app.example.com"),
    );
    expect(allowed).toEqual({
      frameAncestors: "frame-ancestors 'self' https://app.example.com",
      allowFraming: true,
    });

    const loopback = resolveFramingPolicy(
      "/vault/pay/apr_2",
      new URLSearchParams("embed=sheet&return_origin=http://127.0.0.1:4123"),
    );
    expect(loopback).toEqual({
      frameAncestors: "frame-ancestors 'self' http://127.0.0.1:4123",
      allowFraming: true,
    });

    const badOrigin = resolveFramingPolicy(
      "/vault/fetch/apr_1",
      new URLSearchParams("embed=sheet&return_origin=javascript:alert(1)"),
    );
    expect(badOrigin).toEqual({
      frameAncestors: "frame-ancestors 'none'",
      allowFraming: false,
    });

    const nonApproval = resolveFramingPolicy(
      "/vault",
      new URLSearchParams("embed=sheet&return_origin=https://app.example.com"),
    );
    expect(nonApproval).toEqual({
      frameAncestors: "frame-ancestors 'none'",
      allowFraming: false,
    });
  });
});
