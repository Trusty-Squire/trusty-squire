// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLIPBOARD_CLEAR_MS,
  copySecretWithAutoClear,
  detectBrowserLabel,
  formatRevealedFields,
} from "../console";

afterEach(() => {
  vi.useRealTimers();
});

describe("detectBrowserLabel", () => {
  it("detects Chrome on Linux accurately without misidentifying as iOS", () => {
    const ua =
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
    expect(detectBrowserLabel(ua)).toBe("Chrome · Linux (This browser)");
  });

  it("detects Safari on macOS and iOS accurately", () => {
    const macUa =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
    expect(detectBrowserLabel(macUa)).toBe("Safari · macOS (This browser)");

    const iosUa =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
    expect(detectBrowserLabel(iosUa)).toBe("Safari · iOS (This browser)");
  });

  it("detects Edge and Firefox on Windows", () => {
    const edgeUa =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0";
    expect(detectBrowserLabel(edgeUa)).toBe("Edge · Windows (This browser)");

    const ffUa = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:127.0) Gecko/20100101 Firefox/127.0";
    expect(detectBrowserLabel(ffUa)).toBe("Firefox · Windows (This browser)");
  });

  it("falls back to 'This browser' when userAgent is empty or unknown", () => {
    expect(detectBrowserLabel("")).toBe("This browser");
    expect(detectBrowserLabel("custom-agent/1.0")).toBe("This browser");
  });
});

describe("formatRevealedFields", () => {
  it("returns raw value for single-field credentials and key=value lines for multi-field", () => {
    expect(formatRevealedFields({ value: "sk_live_123" })).toBe("sk_live_123");
    expect(formatRevealedFields({ key_id: "AKIA", secret: "xyz" })).toBe(
      "key_id=AKIA\nsecret=xyz",
    );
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

    const handle = await copySecretWithAutoClear(async () => "sk_secret_copy", {
      clipboard,
      clipboardItemCtor: undefined,
    });
    expect(handle.copied).toBe(true);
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

  it("returns copied:false with resolved text when Safari blocks async clipboard write", async () => {
    const clipboard = {
      writeText: vi.fn(async () => {
        throw new Error("NotAllowedError: transient activation expired");
      }),
    };

    const handle = await copySecretWithAutoClear(async () => "sk_fallback_secret", {
      clipboard,
      clipboardItemCtor: undefined,
    });
    expect(handle.copied).toBe(false);
    expect(handle.text).toBe("sk_fallback_secret");
  });
});
