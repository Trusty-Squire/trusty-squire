import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildEgressGeoEnvironment,
  deriveLocaleForEgressGeo,
  parseEgressGeoWithLocale,
} from "../../../browser-process-runtime.js";
import { resolveDriverBackendKind } from "../../index.js";
import {
  CdpAbortedError,
  CdpForbiddenMethodError,
  CdpTimeoutError,
  FORBIDDEN_CDP_METHODS,
  PipeCdpTransport,
  RawCdpClient,
  type CdpTransport,
} from "../cdp-client.js";
import {
  createSeededRng,
  generateHumanMousePath,
  generateKeystrokeDelays,
  sampleClickDwellMs,
} from "../human-input.js";
import {
  buildSquirewrightLaunchArgs,
  resolveStickyProxyForProfile,
} from "../launcher.js";
import { detectTier1CaptchaWidgets } from "../captcha-tier1.js";
import { asDocumentGeneration } from "../../types.js";

class MockCdpTransport implements CdpTransport {
  readonly sent: string[] = [];
  private onMsg: ((msg: string) => void) | null = null;
  private onCls: ((err?: Error) => void) | null = null;
  closed = false;

  send(message: string): void {
    this.sent.push(message);
  }
  onMessage(handler: (message: string) => void): void {
    this.onMsg = handler;
  }
  onClose(handler: (error?: Error) => void): void {
    this.onCls = handler;
  }
  emitIncoming(obj: Record<string, unknown>): void {
    this.onMsg?.(JSON.stringify(obj));
  }
  async close(): Promise<void> {
    this.closed = true;
    this.onCls?.();
  }
}

function listTsFilesRecursive(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "__tests__") continue;
      results.push(...listTsFilesRecursive(full));
    } else if (entry.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

describe("Squirewright unit tests (Foil invariants, cadence, proxy geo, boundary)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  describe("RawCdpClient protocol firewall & framing", () => {
    it("hard-rejects Runtime.enable and Console.enable with cdp_forbidden_method before sending any bytes", async () => {
      const transport = new MockCdpTransport();
      const client = new RawCdpClient(transport);

      expect(FORBIDDEN_CDP_METHODS.has("Runtime.enable")).toBe(true);
      expect(FORBIDDEN_CDP_METHODS.has("Console.enable")).toBe(true);

      await expect(client.send("Runtime.enable")).rejects.toThrow(CdpForbiddenMethodError);
      await expect(client.send("Runtime.enable")).rejects.toMatchObject({
        code: "cdp_forbidden_method",
        method: "Runtime.enable",
      });
      await expect(client.send("Console.enable")).rejects.toThrow(CdpForbiddenMethodError);
      await expect(
        client.send("Console.enable", {}, { sessionId: "session-1" }),
      ).rejects.toMatchObject({
        code: "cdp_forbidden_method",
        method: "Console.enable",
      });

      // Zero bytes ever reached the transport.
      expect(transport.sent).toEqual([]);
      await client.close();
    });

    it("frames and demultiplexes NUL-delimited JSON-RPC messages over PipeCdpTransport across arbitrary chunks", async () => {
      const toChrome = new PassThrough();
      const fromChrome = new PassThrough();
      const written: Buffer[] = [];
      toChrome.on("data", (chunk: Buffer) => written.push(chunk));

      const transport = new PipeCdpTransport(toChrome, fromChrome);
      const client = new RawCdpClient(transport);

      const events: Array<{ method: string; sessionId?: string }> = [];
      client.onEvent("Page.frameNavigated", (_params, sessionId) => {
        events.push({ method: "Page.frameNavigated", ...(sessionId ? { sessionId } : {}) });
      });

      const req = client.send<{ product: string }>("Browser.getVersion");

      // Verify NUL terminator was written.
      await new Promise((r) => setTimeout(r, 10));
      const outbound = Buffer.concat(written);
      expect(outbound[outbound.length - 1]).toBe(0);
      const sentObj = JSON.parse(outbound.subarray(0, -1).toString("utf8")) as {
        id: number;
        method: string;
      };
      expect(sentObj.method).toBe("Browser.getVersion");

      // Feed coalesced + split chunks back with NUL delimiters.
      const msg1 = JSON.stringify({
        method: "Page.frameNavigated",
        sessionId: "sess-42",
        params: { frame: { id: "F1", url: "https://example.test" } },
      });
      const msg2 = JSON.stringify({
        id: sentObj.id,
        result: { product: "Chrome/148.0.0.0" },
      });
      const combined = Buffer.concat([
        Buffer.from(msg1, "utf8"),
        Buffer.from([0]),
        Buffer.from(msg2, "utf8"),
        Buffer.from([0]),
      ]);
      // Split across mid-message boundaries.
      fromChrome.write(combined.subarray(0, 17));
      fromChrome.write(combined.subarray(17, 65));
      fromChrome.write(combined.subarray(65));

      const res = await req;
      expect(res.product).toBe("Chrome/148.0.0.0");
      expect(events).toEqual([{ method: "Page.frameNavigated", sessionId: "sess-42" }]);
      await client.close();
    });

    it("enforces host-side abortable timeouts and AbortSignal cancellation", async () => {
      const transport = new MockCdpTransport();
      const client = new RawCdpClient(transport, { defaultTimeoutMs: 5_000 });

      await expect(
        client.send("Page.navigate", { url: "https://slow.invalid" }, { timeoutMs: 40 }),
      ).rejects.toThrow(CdpTimeoutError);

      const ac = new AbortController();
      const pending = client.send("DOM.getDocument", { depth: -1 }, { signal: ac.signal });
      ac.abort(new Error("user_cancelled"));
      await expect(pending).rejects.toThrow(CdpAbortedError);

      await client.close();
    });
  });

  describe("human-cadence pointer & keystroke variance", () => {
    it("generates curved Bezier paths with non-uniform timing when humanized and is deterministic when seeded", () => {
      const p1 = generateHumanMousePath({ x: 20, y: 30 }, { x: 420, y: 310 }, { seed: 1337 });
      const p2 = generateHumanMousePath({ x: 20, y: 30 }, { x: 420, y: 310 }, { seed: 1337 });
      const p3 = generateHumanMousePath({ x: 20, y: 30 }, { x: 420, y: 310 }, { seed: 4242 });

      expect(p1).toEqual(p2);
      expect(p1).not.toEqual(p3);
      expect(p1.length).toBeGreaterThanOrEqual(5);
      expect(p1[p1.length - 1]!.x).toBe(420);
      expect(p1[p1.length - 1]!.y).toBe(310);

      // Verify curvature: at least one midpoint deviates off the straight chord.
      const dx = 400;
      const dy = 280;
      const len = Math.hypot(dx, dy);
      const maxPerpDist = Math.max(
        ...p1.map((pt) => Math.abs((pt.x - 20) * dy - (pt.y - 30) * dx) / len),
      );
      expect(maxPerpDist).toBeGreaterThan(2);

      // Verify non-uniform step delays.
      const distinctDelays = new Set(p1.map((s) => s.delayMs));
      expect(distinctDelays.size).toBeGreaterThan(1);

      // Fast deterministic mode (`humanize: false`) returns single direct step with 0ms delay.
      const fast = generateHumanMousePath({ x: 20, y: 30 }, { x: 420, y: 310 }, { humanize: false });
      expect(fast).toEqual([{ x: 420, y: 310, delayMs: 0 }]);
    });

    it("produces non-uniform keystroke delays and click dwell variance", () => {
      const delays = generateKeystrokeDelays(24, { seed: 9001 });
      expect(delays).toHaveLength(24);
      expect(new Set(delays).size).toBeGreaterThan(4);
      expect(Math.min(...delays)).toBeGreaterThan(0);

      const rng = createSeededRng(777);
      const dwells = Array.from({ length: 12 }, () => sampleClickDwellMs({ rng }));
      expect(new Set(dwells).size).toBeGreaterThan(4);
      expect(sampleClickDwellMs({ humanize: false })).toBe(0);
    });
  });

  describe("proxy timezone/locale alignment & clean --remote-debugging-pipe launch flags", () => {
    it("derives coherent locale + TZ from ipinfo egress geo payloads", () => {
      const seoul = parseEgressGeoWithLocale(
        JSON.stringify({
          ip: "121.130.0.1",
          country: "KR",
          loc: "37.5660,126.9784",
          timezone: "Asia/Seoul",
        }),
      );
      expect(seoul).toEqual({
        timezoneId: "Asia/Seoul",
        geolocation: { latitude: 37.566, longitude: 126.9784 },
        countryCode: "KR",
        locale: "ko-KR",
      });

      const berlin = parseEgressGeoWithLocale(
        JSON.stringify({ timezone: "Europe/Berlin", country: "DE" }),
      );
      expect(berlin?.locale).toBe("de-DE");

      expect(deriveLocaleForEgressGeo({ timezoneId: "Asia/Tokyo" })).toBe("ja-JP");
      expect(deriveLocaleForEgressGeo({ timezoneId: "Europe/London" })).toBe("en-GB");

      const envResult = buildEgressGeoEnvironment(berlin, {});
      expect(envResult.timezoneId).toBe("Europe/Berlin");
      expect(envResult.locale).toBe("de-DE");
      expect(envResult.env.TZ).toBe("Europe/Berlin");
    });

    it("builds --remote-debugging-pipe args with aligned --lang, sticky proxy, zero TCP port, and zero asset stripping", () => {
      const dir = mkdtempSync(join(tmpdir(), "sw-sticky-proxy-"));
      tempDirs.push(dir);

      const sticky1 = resolveStickyProxyForProfile(dir, "http://alice:s3cr3t@127.0.0.1:8888");
      expect(sticky1?.server).toBe("http://127.0.0.1:8888");
      expect(sticky1?.username).toBe("alice");
      expect(sticky1?.password).toBe("s3cr3t");
      // Subsequent launch on same durable profile keeps the sticky proxy AND its credentials automatically.
      const sticky2 = resolveStickyProxyForProfile(dir);
      expect(sticky2?.server).toBe("http://127.0.0.1:8888");
      expect(sticky2?.username).toBe("alice");
      expect(sticky2?.password).toBe("s3cr3t");

      const tokyoGeo = parseEgressGeoWithLocale(
        JSON.stringify({ timezone: "Asia/Tokyo", country: "JP" }),
      );
      const args = buildSquirewrightLaunchArgs({
        profileDir: dir,
        egressGeo: tokyoGeo,
        proxy: sticky2,
        headless: true,
        extraArgs: ["--enable-automation", "--remote-debugging-port=9222"],
      });

      expect(args).toContain("--remote-debugging-pipe");
      expect(args).toContain("--lang=ja-JP");
      expect(args).toContain("--proxy-server=http://127.0.0.1:8888");
      expect(args).toContain("--disable-blink-features=AutomationControlled");
      // Strictly NO TCP debugging port, NO --enable-automation, NO image/CSS/font stripping.
      expect(args.some((a) => a.startsWith("--remote-debugging-port"))).toBe(false);
      expect(args.some((a) => a.startsWith("--remote-debugging-address"))).toBe(false);
      expect(args).not.toContain("--enable-automation");
      expect(args.some((a) => /imagesEnabled=false|disable-images|disable-remote-fonts/i.test(a))).toBe(
        false,
      );
    });
  });

  describe("Tier-1 CAPTCHA URL classifier & driver backend selector", () => {
    it("separates clickable checkbox frames from hard challenge walls without touching DOM", () => {
      const detected = detectTier1CaptchaWidgets([
        {
          frameId: "f-main",
          framePath: "main",
          frameOrigin: "https://merchant.example",
          frameUrl: "https://merchant.example/checkout",
          frameDocGen: asDocumentGeneration(1),
          isMainFrame: true,
          isCrossOrigin: false,
        },
        {
          frameId: "f-ts",
          framePath: "0",
          frameOrigin: "https://challenges.cloudflare.com",
          frameUrl: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/abc/0x4AAA/light/normal",
          frameDocGen: asDocumentGeneration(1),
          isMainFrame: false,
          isCrossOrigin: true,
        },
        {
          frameId: "f-bframe",
          framePath: "1",
          frameOrigin: "https://www.google.com",
          frameUrl: "https://www.google.com/recaptcha/api2/bframe?hl=en&k=abc",
          frameDocGen: asDocumentGeneration(1),
          isMainFrame: false,
          isCrossOrigin: true,
        },
      ]);

      expect(detected.checkboxWidgets).toHaveLength(1);
      expect(detected.checkboxWidgets[0]!.kind).toBe("turnstile");
      expect(detected.challengeWallFrames).toHaveLength(1);
      expect(detected.challengeWallFrames[0]!.frameId).toBe("f-bframe");
    });

    it("resolves driver backend selection from explicit option or SQUIRE_DRIVER_BACKEND env", () => {
      expect(resolveDriverBackendKind(undefined, {})).toBe("patchright");
      expect(resolveDriverBackendKind(undefined, { SQUIRE_DRIVER_BACKEND: "squirewright" })).toBe(
        "squirewright",
      );
      expect(resolveDriverBackendKind("squirewright", {})).toBe("squirewright");
      expect(resolveDriverBackendKind("patchright", { SQUIRE_DRIVER_BACKEND: "squirewright" })).toBe(
        "patchright",
      );
    });
  });

  describe("static zero-Patchright / zero-Playwright import boundary", () => {
    it("contains zero patchright or playwright imports anywhere under apps/mcp/src/bot/driver/squirewright/**", () => {
      const squirewrightDir = fileURLToPath(new URL("..", import.meta.url));
      const files = listTsFilesRecursive(squirewrightDir);
      expect(files.length).toBeGreaterThanOrEqual(5);

      const forbiddenPattern =
        /(?:from\s+["'](?:patchright|playwright)(?:\/[^"']*)?["']|require\s*\(\s*["'](?:patchright|playwright)(?:\/[^"']*)?["']\s*\)|import\s*\(\s*["'](?:patchright|playwright)(?:\/[^"']*)?["']\s*\))/;

      for (const file of files) {
        const source = readFileSync(file, "utf8");
        expect(source, `Forbidden playwright/patchright import found in ${file}`).not.toMatch(
          forbiddenPattern,
        );
      }
    });
  });
});
