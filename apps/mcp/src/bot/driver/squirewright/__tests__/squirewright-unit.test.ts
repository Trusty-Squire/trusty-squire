import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { assertProfileAccountBinding } from "../../../broker/runtime.js";
import { BrokerRefusal } from "../../../broker/refusal.js";
import { brokerAccountBindingPath } from "../../../broker/account-binding.js";
import { acquireProfileOperationGuard } from "../../../profile.js";
import { withOperatorRequestContext } from "../../../request-cancellation.js";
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
  dispatchHumanClick,
  dispatchHumanType,
  generateHumanMousePath,
  generateKeystrokeDelays,
  generateWheelTicks,
  resolvePrintableAsciiKey,
  sampleClickDwellMs,
  sampleHoverSettleMs,
  sampleKeyHoldMs,
} from "../human-input.js";
import {
  buildSquirewrightLaunchArgs,
  formatChromeProxyServerArg,
  peekStickyProxyForProfile,
  resolveLaunchProxy,
  resolveSquirewrightDisplayLaunch,
  resolveStickyProxyForProfile,
  writeProfilePreferredLanguages,
} from "../launcher.js";
import { detectTier1CaptchaWidgets } from "../captcha-tier1.js";
import {
  performClick,
  performScroll,
  type ActionContext,
  type LiveFrameRecord,
} from "../actions.js";
import { SquirewrightDriver } from "../driver.js";
import { observeSquirewrightPage } from "../observe.js";
import { asDocumentGeneration, type OpaqueTargetRef } from "../../types.js";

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

function createAutoRespondingMockTransport(
  navigateResult: Record<string, unknown> = {},
  navigateReply: { delayMs?: number; onSent?: () => void } = {},
): {
  transport: MockCdpTransport;
  emitEvent: (method: string, params: Record<string, unknown>, sessionId?: string) => void;
} {
  const transport = new MockCdpTransport();
  const origSend = transport.send.bind(transport);
  transport.send = (message: string): void => {
    origSend(message);
    const parsed = JSON.parse(message) as {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      sessionId?: string;
    };
    if (typeof parsed.id !== "number") return;
    let result: Record<string, unknown> = {};
    if (parsed.method === "Target.getTargets") {
      result = {
        targetInfos: [
          {
            targetId: "opener_target_1",
            type: "page",
            url: "https://app.example/signup",
            title: "Signup",
          },
        ],
      };
    } else if (parsed.method === "Target.attachToTarget") {
      result = { sessionId: `sess_${String(parsed.params?.targetId ?? "unknown")}` };
    } else if (parsed.method === "Page.navigate") {
      result = navigateResult;
      navigateReply.onSent?.();
      if (navigateReply.delayMs !== undefined) {
        const navResult = result;
        setTimeout(() => {
          transport.emitIncoming({ id: parsed.id, result: navResult });
        }, navigateReply.delayMs);
        return;
      }
    } else if (parsed.method === "Page.getFrameTree") {
      result = {
        frameTree: {
          frame: {
            id: `frame_${String(parsed.sessionId ?? "main")}`,
            url:
              parsed.sessionId === "sess_opener_target_1"
                ? "https://app.example/signup"
                : "about:blank",
          },
        },
      };
    }
    queueMicrotask(() => {
      transport.emitIncoming({ id: parsed.id, result });
    });
  };
  return {
    transport,
    emitEvent: (method, params, sessionId) => {
      transport.emitIncoming({
        method,
        params,
        ...(sessionId !== undefined ? { sessionId } : {}),
      });
    },
  };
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
      const fast = generateHumanMousePath(
        { x: 20, y: 30 },
        { x: 420, y: 310 },
        { humanize: false },
      );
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

      const hoverSettles = Array.from({ length: 12 }, () => sampleHoverSettleMs({ rng }));
      expect(Math.min(...hoverSettles)).toBeGreaterThanOrEqual(25);
      expect(Math.max(...hoverSettles)).toBeLessThanOrEqual(45);
      expect(sampleHoverSettleMs({ humanize: false })).toBe(0);

      const keyHolds = Array.from({ length: 12 }, () => sampleKeyHoldMs({ rng }));
      expect(Math.min(...keyHolds)).toBeGreaterThanOrEqual(40);
      expect(Math.max(...keyHolds)).toBeLessThanOrEqual(85);
      expect(sampleKeyHoldMs({ humanize: false })).toBe(0);
    });

    it("adds post-arrival hover settle before mousePressed in dispatchHumanClick when humanized", async () => {
      const timestamps: Array<{ type: string; t: number }> = [];
      const transport = new MockCdpTransport();
      const origSend = transport.send.bind(transport);
      transport.send = (message: string): void => {
        origSend(message);
        const req = JSON.parse(message) as {
          id: number;
          method: string;
          params?: { type?: string };
        };
        if (req.method === "Input.dispatchMouseEvent" && typeof req.params?.type === "string") {
          timestamps.push({ type: req.params.type, t: performance.now() });
        }
        queueMicrotask(() => transport.emitIncoming({ id: req.id, result: {} }));
      };
      const client = new RawCdpClient(transport, { defaultTimeoutMs: 2_000 });
      try {
        await dispatchHumanClick(
          client,
          "sess-1",
          { x: 10, y: 10 },
          { x: 120, y: 80 },
          { humanize: true, seed: 42 },
        );
        const lastMoveIdx = timestamps.map((e) => e.type).lastIndexOf("mouseMoved");
        const pressIdx = timestamps.findIndex((e) => e.type === "mousePressed");
        expect(lastMoveIdx).toBeGreaterThanOrEqual(0);
        expect(pressIdx).toBe(lastMoveIdx + 1);
        const hoverGapMs = timestamps[pressIdx]!.t - timestamps[lastMoveIdx]!.t;
        expect(hoverGapMs).toBeGreaterThanOrEqual(24);
      } finally {
        await client.close();
      }
    });

    it("maps printable US-ASCII to CDP keyDown/keyUp with hold & Shift and falls back to insertText only for non-ASCII", async () => {
      expect(resolvePrintableAsciiKey("A")).toEqual({
        key: "A",
        code: "KeyA",
        keyCode: 65,
        modifiers: 8,
        text: "A",
        unmodifiedText: "a",
      });
      expect(resolvePrintableAsciiKey("@")).toEqual({
        key: "@",
        code: "Digit2",
        keyCode: 50,
        modifiers: 8,
        text: "@",
        unmodifiedText: "2",
      });
      expect(resolvePrintableAsciiKey("-")).toEqual({
        key: "-",
        code: "Minus",
        keyCode: 189,
        modifiers: 0,
        text: "-",
        unmodifiedText: "-",
      });
      expect(resolvePrintableAsciiKey("_")).toEqual({
        key: "_",
        code: "Minus",
        keyCode: 189,
        modifiers: 8,
        text: "_",
        unmodifiedText: "-",
      });
      expect(resolvePrintableAsciiKey("é")).toBeNull();
      expect(resolvePrintableAsciiKey("🚀")).toBeNull();

      const recorded: Array<{ method: string; params: Record<string, unknown>; t: number }> = [];
      const transport = new MockCdpTransport();
      const origSend = transport.send.bind(transport);
      transport.send = (message: string): void => {
        origSend(message);
        const req = JSON.parse(message) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
        };
        recorded.push({ method: req.method, params: req.params ?? {}, t: performance.now() });
        queueMicrotask(() => transport.emitIncoming({ id: req.id, result: {} }));
      };
      const client = new RawCdpClient(transport, { defaultTimeoutMs: 2_000 });
      try {
        await dispatchHumanType(client, "sess-1", "A@-é🚀", { humanize: true, seed: 101 });

        const keyEvents = recorded.filter((r) => r.method === "Input.dispatchKeyEvent");
        const insertEvents = recorded.filter((r) => r.method === "Input.insertText");

        // 3 ASCII chars ('A', '@', '-') -> 3 keyDown + 3 keyUp = 6 key events, zero insertText.
        expect(keyEvents).toHaveLength(6);
        expect(keyEvents[0]!.params).toMatchObject({
          type: "keyDown",
          key: "A",
          code: "KeyA",
          windowsVirtualKeyCode: 65,
          modifiers: 8,
          text: "A",
          unmodifiedText: "a",
        });
        expect(keyEvents[1]!.params).toMatchObject({
          type: "keyUp",
          key: "A",
          code: "KeyA",
          modifiers: 8,
        });
        // Physical key hold >= 35ms between keyDown and keyUp.
        expect(keyEvents[1]!.t - keyEvents[0]!.t).toBeGreaterThanOrEqual(35);
        expect(keyEvents[2]!.params).toMatchObject({
          type: "keyDown",
          key: "@",
          code: "Digit2",
          windowsVirtualKeyCode: 50,
          modifiers: 8,
          text: "@",
          unmodifiedText: "2",
        });
        expect(keyEvents[4]!.params).toMatchObject({
          type: "keyDown",
          key: "-",
          code: "Minus",
          windowsVirtualKeyCode: 189,
          modifiers: 0,
          text: "-",
        });

        // Non-ASCII graphemes ('é', '🚀') fall back cleanly to Input.insertText.
        expect(insertEvents.map((e) => e.params.text)).toEqual(["é", "🚀"]);

        // Literal tabs route through Input.insertText so focus stays in textareas/inputs.
        recorded.length = 0;
        await dispatchHumanType(client, "sess-1", "a\tb", { humanize: true, seed: 202 });
        const tabKeyEvents = recorded.filter((r) => r.method === "Input.dispatchKeyEvent");
        const tabInsertEvents = recorded.filter((r) => r.method === "Input.insertText");
        expect(tabKeyEvents.map((e) => `${String(e.params.type)}:${String(e.params.key)}`)).toEqual(
          ["keyDown:a", "keyUp:a", "keyDown:b", "keyUp:b"],
        );
        expect(tabInsertEvents.map((e) => e.params.text)).toEqual(["\t"]);

        // Fast deterministic mode (`humanize: false`) uses a single atomic Input.insertText.
        recorded.length = 0;
        await dispatchHumanType(client, "sess-1", "SHIELD-2026", { humanize: false });
        expect(recorded).toHaveLength(1);
        expect(recorded[0]!.method).toBe("Input.insertText");
        expect(recorded[0]!.params).toEqual({ text: "SHIELD-2026" });
      } finally {
        await client.close();
      }
    });

    it("splits wheel scrolls into multi-tick mouseWheel events and falls back only when wheel has zero effect", async () => {
      const ticks = generateWheelTicks(640, { humanize: true, seed: 7 });
      expect(ticks.length).toBeGreaterThanOrEqual(4);
      expect(ticks.length).toBeLessThanOrEqual(8);
      expect(ticks.reduce((sum, t) => sum + t.deltaY, 0)).toBe(640);
      expect(ticks.slice(0, -1).every((t) => t.delayMs > 0)).toBe(true);
      expect(generateWheelTicks(-320, { humanize: false })).toEqual([{ deltaY: -320, delayMs: 0 }]);

      // Simulate page scroll where mouseWheel updates scrollY vs where wheel has zero effect.
      const runPageScrollScenario = async (wheelMovesPage: boolean) => {
        const wheelEvents: Array<Record<string, unknown>> = [];
        const evalExpressions: string[] = [];
        let scrollY = 0;

        const transport = new MockCdpTransport();
        const origSend = transport.send.bind(transport);
        transport.send = (message: string): void => {
          origSend(message);
          const req = JSON.parse(message) as {
            id: number;
            method: string;
            params?: Record<string, unknown>;
          };
          if (req.method === "Page.createIsolatedWorld") {
            queueMicrotask(() =>
              transport.emitIncoming({ id: req.id, result: { executionContextId: 1 } }),
            );
            return;
          }
          if (req.method === "Input.dispatchMouseEvent") {
            if (req.params?.type === "mouseWheel") {
              wheelEvents.push(req.params);
              if (wheelMovesPage && typeof req.params.deltaY === "number") {
                scrollY += req.params.deltaY;
              }
            }
            queueMicrotask(() => transport.emitIncoming({ id: req.id, result: {} }));
            return;
          }
          if (req.method === "Runtime.evaluate") {
            const expr = String(req.params?.expression ?? "");
            evalExpressions.push(expr);
            let value: unknown = undefined;
            if (expr.includes("innerWidth") && expr.includes("scrollHeight")) {
              value = { innerWidth: 1280, innerHeight: 800, scrollY, scrollHeight: 2400 };
            } else if (expr.includes("requestAnimationFrame")) {
              value = scrollY;
            }
            queueMicrotask(() =>
              transport.emitIncoming({ id: req.id, result: { result: { value } } }),
            );
            return;
          }
          queueMicrotask(() => transport.emitIncoming({ id: req.id, result: {} }));
        };

        const client = new RawCdpClient(transport, { defaultTimeoutMs: 2_000 });
        let pointer = { x: 40, y: 40 };
        const mainFrame: LiveFrameRecord = {
          cdpFrameId: "F1",
          frameId: "frame_main",
          parentCdpFrameId: null,
          cdpSessionId: "sess-1",
          url: "https://example.test/",
          origin: "https://example.test",
          framePath: "main",
          frameDocGen: 1,
          isMainFrame: true,
        };
        const ctx: ActionContext = {
          client,
          mainSessionId: "sess-1",
          mainCdpFrameId: "F1",
          humanize: false,
          timeoutMs: 2_000,
          getPointer: () => pointer,
          setPointer: (next) => {
            pointer = next;
          },
          revalidate: () => undefined,
          resolveFrame: () => mainFrame,
          getMainFrame: () => mainFrame,
          getFrameByCdpId: () => mainFrame,
          resolveRef: () => {
            throw new Error("unused");
          },
          withDialogInterrupt: async (fn) => await fn(),
        };

        try {
          await performScroll(ctx, "down");
          return { wheelEvents, evalExpressions };
        } finally {
          await client.close();
        }
      };

      const worked = await runPageScrollScenario(true);
      expect(worked.wheelEvents.length).toBeGreaterThan(0);
      expect(worked.wheelEvents[0]).toMatchObject({ type: "mouseWheel", deltaX: 0 });
      expect(worked.evalExpressions.some((e) => e.includes("window.scrollBy"))).toBe(false);

      const fallback = await runPageScrollScenario(false);
      expect(fallback.wheelEvents.length).toBeGreaterThan(0);
      expect(fallback.evalExpressions.some((e) => e.includes("window.scrollBy"))).toBe(true);

      // Targeted element scroll: at-boundary skips wheel & fallback; covered skips wheel and uses fallback.
      const runElementScrollScenario = async (mode: "at_boundary" | "covered") => {
        const wheelEvents: Array<Record<string, unknown>> = [];
        let fallbackScrollToCalls = 0;

        const transport = new MockCdpTransport();
        const origSend = transport.send.bind(transport);
        transport.send = (message: string): void => {
          origSend(message);
          const req = JSON.parse(message) as {
            id: number;
            method: string;
            params?: Record<string, unknown>;
          };
          if (req.method === "Page.createIsolatedWorld") {
            queueMicrotask(() =>
              transport.emitIncoming({ id: req.id, result: { executionContextId: 1 } }),
            );
            return;
          }
          if (req.method === "DOM.resolveNode") {
            queueMicrotask(() =>
              transport.emitIncoming({ id: req.id, result: { object: { objectId: "obj-1" } } }),
            );
            return;
          }
          if (req.method === "Input.dispatchMouseEvent") {
            if (req.params?.type === "mouseWheel") wheelEvents.push(req.params);
            queueMicrotask(() => transport.emitIncoming({ id: req.id, result: {} }));
            return;
          }
          if (req.method === "Runtime.callFunctionOn") {
            const fnSrc = String(req.params?.functionDeclaration ?? "");
            if (fnSrc.includes("deepElementFromPoint")) {
              const value =
                mode === "at_boundary"
                  ? { status: "at_boundary" }
                  : {
                      status: "ready",
                      scrollTop: 0,
                      scrollHeight: 1000,
                      clientHeight: 200,
                      remaining: 800,
                      isRootScroller: false,
                      canWheel: false,
                      wheelX: 160,
                      wheelY: 160,
                    };
              queueMicrotask(() =>
                transport.emitIncoming({ id: req.id, result: { result: { value } } }),
              );
              return;
            }
            if (fnSrc.includes("current.scrollTo")) {
              fallbackScrollToCalls += 1;
              queueMicrotask(() =>
                transport.emitIncoming({ id: req.id, result: { result: { value: "scrolled" } } }),
              );
              return;
            }
            if (fnSrc.includes("isConnected")) {
              queueMicrotask(() =>
                transport.emitIncoming({ id: req.id, result: { result: { value: true } } }),
              );
              return;
            }
          }
          queueMicrotask(() => transport.emitIncoming({ id: req.id, result: {} }));
        };

        const client = new RawCdpClient(transport, { defaultTimeoutMs: 2_000 });
        let pointer = { x: 40, y: 40 };
        const mainFrame: LiveFrameRecord = {
          cdpFrameId: "F1",
          frameId: "frame_main",
          parentCdpFrameId: null,
          cdpSessionId: "sess-1",
          url: "https://example.test/",
          origin: "https://example.test",
          framePath: "main",
          frameDocGen: 1,
          isMainFrame: true,
        };
        const ctx: ActionContext = {
          client,
          mainSessionId: "sess-1",
          mainCdpFrameId: "F1",
          humanize: false,
          timeoutMs: 2_000,
          getPointer: () => pointer,
          setPointer: (next) => {
            pointer = next;
          },
          revalidate: () => undefined,
          resolveFrame: () => mainFrame,
          getMainFrame: () => mainFrame,
          getFrameByCdpId: () => mainFrame,
          resolveRef: () => ({
            selector: "#scroller-inner",
            backendNodeId: 42,
            cdpSessionId: "sess-1",
            cdpFrameId: "F1",
          }),
          withDialogInterrupt: async (fn) => await fn(),
        };

        try {
          await performScroll(ctx, "down", {
            kind: "ref",
            ref: "e1" as unknown as OpaqueTargetRef,
          });
          return { wheelEvents, fallbackScrollToCalls };
        } finally {
          await client.close();
        }
      };

      const atBoundary = await runElementScrollScenario("at_boundary");
      expect(atBoundary.wheelEvents).toHaveLength(0);
      expect(atBoundary.fallbackScrollToCalls).toBe(0);

      const covered = await runElementScrollScenario("covered");
      expect(covered.wheelEvents).toHaveLength(0);
      expect(covered.fallbackScrollToCalls).toBe(1);
    });
  });

  describe("default headed-offscreen launch & graceful Xvfb fallback", () => {
    it("defaults background launch args to headed-offscreen without --headless=new unless requested", () => {
      for (const platform of ["darwin", "linux", "win32"] as const) {
        const defaultArgs = buildSquirewrightLaunchArgs({
          profileDir: "/tmp/sw-default-offscreen",
          platform,
        });
        expect(defaultArgs).not.toContain("--headless=new");
        expect(defaultArgs).toContain("--window-position=-32000,-32000");

        const explicitHeadless = buildSquirewrightLaunchArgs({
          profileDir: "/tmp/sw-explicit-headless",
          platform,
          headless: true,
        });
        expect(explicitHeadless).toContain("--headless=new");
        expect(explicitHeadless).not.toContain("--window-position=-32000,-32000");
      }
    });

    it("auto-starts Xvfb on headless Linux, falls back to --headless=new when Xvfb is unavailable, and fails closed on explicit headless:false", async () => {
      const diagnostics: string[] = [];
      let tornDown = 0;

      // 1. Missing Xvfb binary with default headless=undefined -> falls back cleanly to --headless=new.
      const missingBinary = await resolveSquirewrightDisplayLaunch(
        { profileDir: "/tmp/sw-xvfb-missing", baseEnv: {} },
        {
          platform: "linux",
          hostDisplayAcceptsConnections: async () => false,
          createXvfbDisplayRig: () => {
            throw new Error("headed Chrome needs Xvfb installed.");
          },
          onFallbackDiagnostic: (msg) => diagnostics.push(msg),
        },
      );
      expect(missingBinary.effectiveHeadless).toBe(true);
      expect(missingBinary.fellBackToHeadless).toBe(true);
      expect(missingBinary.ownedDisplayRig).toBeNull();
      expect(diagnostics.some((d) => d.includes("--headless=new"))).toBe(true);

      // 2. Xvfb spawn failure with default headless=undefined -> tears down rig and falls back.
      const fakeRig = {
        width: 1280,
        height: 1024,
        procs: [],
        xvfbBinary: "/usr/bin/Xvfb",
      };
      const spawnFailure = await resolveSquirewrightDisplayLaunch(
        { profileDir: "/tmp/sw-xvfb-fail", baseEnv: {} },
        {
          platform: "linux",
          hostDisplayAcceptsConnections: async () => false,
          createXvfbDisplayRig: () => fakeRig,
          startXvfbDisplay: async () => {
            throw new Error("xvfb_spawn_failed");
          },
          teardownXvfbDisplay: async () => {
            tornDown += 1;
          },
          onFallbackDiagnostic: (msg) => diagnostics.push(msg),
        },
      );
      expect(spawnFailure.effectiveHeadless).toBe(true);
      expect(spawnFailure.fellBackToHeadless).toBe(true);
      expect(spawnFailure.ownedDisplayRig).toBeNull();
      expect(tornDown).toBe(1);

      // 3. Explicit headless: false or explicit foreground (background: false) MUST fail closed when Xvfb is unavailable.
      await expect(
        resolveSquirewrightDisplayLaunch(
          { headless: false, profileDir: "/tmp/sw-xvfb-strict", baseEnv: {} },
          {
            platform: "linux",
            hostDisplayAcceptsConnections: async () => false,
            createXvfbDisplayRig: () => {
              throw new Error("headed Chrome needs Xvfb installed.");
            },
          },
        ),
      ).rejects.toThrow("headed Chrome needs Xvfb installed.");

      await expect(
        resolveSquirewrightDisplayLaunch(
          { background: false, profileDir: "/tmp/sw-xvfb-fg", baseEnv: {} },
          {
            platform: "linux",
            hostDisplayAcceptsConnections: async () => false,
            createXvfbDisplayRig: () => {
              throw new Error("headed Chrome needs Xvfb installed.");
            },
          },
        ),
      ).rejects.toThrow("headed Chrome needs Xvfb installed.");

      // 4. Successful Xvfb startup keeps headless=false and populates DISPLAY/XAUTHORITY.
      const readyRig = {
        width: 1280,
        height: 1024,
        procs: [],
        xvfbBinary: "/usr/bin/Xvfb",
        display: ":99",
        authFile: "/tmp/sw-xvfb-ok/xauthority",
      };
      const started = await resolveSquirewrightDisplayLaunch(
        { profileDir: "/tmp/sw-xvfb-ok", baseEnv: {} },
        {
          platform: "linux",
          hostDisplayAcceptsConnections: async () => false,
          createXvfbDisplayRig: () => readyRig,
          startXvfbDisplay: async () => ":99",
        },
      );
      expect(started.effectiveHeadless).toBe(false);
      expect(started.fellBackToHeadless).toBe(false);
      expect(started.ownedDisplayRig).toBe(readyRig);
      expect(started.effectiveBaseEnv.DISPLAY).toBe(":99");
      expect(started.effectiveBaseEnv.XAUTHORITY).toBe("/tmp/sw-xvfb-ok/xauthority");
      expect(started.effectiveBaseEnv.DBUS_SESSION_BUS_ADDRESS).toBe("/dev/null");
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
      expect(
        args.some((a) => /imagesEnabled=false|disable-images|disable-remote-fonts/i.test(a)),
      ).toBe(false);
    });

    it("applies defaultProxy without persisting it to squirewright-sticky-proxy.json", () => {
      const dir = mkdtempSync(join(tmpdir(), "sw-default-proxy-"));
      tempDirs.push(dir);
      const machineDefault = { server: "socks5://donymac:1080" };

      // Machine default is used on a fresh durable profile without pinning sticky-proxy.
      const resolved1 = resolveLaunchProxy({
        profileDir: dir,
        ephemeralProfile: false,
        defaultProxy: machineDefault,
      });
      expect(resolved1).toEqual(machineDefault);
      expect(peekStickyProxyForProfile(dir)).toBeNull();

      // Once defaultProxy is cleared, the next durable launch returns to direct egress.
      const resolvedAfterClear = resolveLaunchProxy({
        profileDir: dir,
        ephemeralProfile: false,
        defaultProxy: null,
      });
      expect(resolvedAfterClear).toBeNull();

      // Explicit proxy still pins sticky-proxy and wins over defaultProxy.
      const explicit = resolveLaunchProxy({
        profileDir: dir,
        ephemeralProfile: false,
        proxy: "http://alice:pw@127.0.0.1:8888",
        defaultProxy: machineDefault,
      });
      expect(explicit).toEqual({
        server: "http://127.0.0.1:8888",
        username: "alice",
        password: "pw",
      });
      expect(peekStickyProxyForProfile(dir)).toEqual(explicit);

      // Existing sticky-proxy continues to win over machine defaultProxy.
      const stickyWins = resolveLaunchProxy({
        profileDir: dir,
        ephemeralProfile: false,
        defaultProxy: machineDefault,
      });
      expect(stickyWins).toEqual(explicit);

      // Host-local overrideProxy beats existing sticky-proxy without overwriting sticky-proxy.
      const hostOverride = { server: "socks5://host-override:1080" };
      expect(
        resolveLaunchProxy({
          profileDir: dir,
          ephemeralProfile: false,
          overrideProxy: hostOverride,
          defaultProxy: machineDefault,
        }),
      ).toEqual(hostOverride);
      expect(peekStickyProxyForProfile(dir)).toEqual(explicit);

      // Direct host opt-out bypasses both sticky-proxy and defaultProxy without erasing sticky-proxy.
      expect(
        resolveLaunchProxy({
          profileDir: dir,
          ephemeralProfile: false,
          overrideProxy: "direct",
          defaultProxy: machineDefault,
        }),
      ).toBeNull();
      expect(peekStickyProxyForProfile(dir)).toEqual(explicit);

      // Explicit session proxy still beats direct host opt-out.
      expect(
        resolveLaunchProxy({
          profileDir: dir,
          ephemeralProfile: false,
          proxy: "http://explicit-wins:9090",
          overrideProxy: "direct",
          defaultProxy: machineDefault,
        }),
      ).toEqual({ server: "http://explicit-wins:9090" });

      // Chrome rejects socks5h:// with ERR_NO_SUPPORTED_PROXIES; launch args must emit socks5://.
      expect(formatChromeProxyServerArg("socks5h://donymac:1080")).toBe("socks5://donymac:1080");
      expect(formatChromeProxyServerArg("SOCKS5H://donymac:1080")).toBe("socks5://donymac:1080");
      expect(formatChromeProxyServerArg("http://donymac:8080")).toBe("http://donymac:8080");
      const socks5hArgs = buildSquirewrightLaunchArgs({
        profileDir: dir,
        proxy: { server: "socks5h://donymac:1080" },
        headless: true,
      });
      expect(socks5hArgs).toContain("--proxy-server=socks5://donymac:1080");
      expect(socks5hArgs).not.toContain("--proxy-server=socks5h://donymac:1080");

      // Ephemeral sessions use defaultProxy when no explicit proxy is passed,
      // and prefer explicit proxy when passed.
      expect(
        resolveLaunchProxy({
          profileDir: dir,
          ephemeralProfile: true,
          defaultProxy: machineDefault,
        }),
      ).toEqual(machineDefault);
      expect(
        resolveLaunchProxy({
          profileDir: dir,
          ephemeralProfile: true,
          proxy: "http://ephemeral:9090",
          defaultProxy: machineDefault,
        }),
      ).toEqual({ server: "http://ephemeral:9090" });
    });

    it("preserves unreadable Preferences, refuses writes under competing custody guard or SingletonLock, and atomically merges valid Preferences", () => {
      const root = mkdtempSync(join(tmpdir(), "ts-sw-prefs-root-"));
      tempDirs.push(root);

      // 1. Corrupt / non-JSON Preferences must NEVER be overwritten or discarded.
      const corruptDir = join(root, "corrupt");
      mkdirSync(join(corruptDir, "Default"), { recursive: true });
      const corruptPath = join(corruptDir, "Default", "Preferences");
      writeFileSync(corruptPath, "{not-valid-json", "utf8");
      expect(writeProfilePreferredLanguages(corruptDir, "ja-JP")).toBe(false);
      expect(readFileSync(corruptPath, "utf8")).toBe("{not-valid-json");

      // 2. Competing owner holding the repository's profile operation guard (before Chrome
      //    even spawns a SingletonLock) MUST block writes and leave Preferences untouched.
      const guardedDir = join(root, "guarded");
      mkdirSync(join(guardedDir, "Default"), { recursive: true });
      const guardedPath = join(guardedDir, "Default", "Preferences");
      const guardedOrig = JSON.stringify({ profile: { name: "Guarded" } });
      writeFileSync(guardedPath, guardedOrig, "utf8");
      const competingLease = acquireProfileOperationGuard(guardedDir);
      try {
        expect(writeProfilePreferredLanguages(guardedDir, "ja-JP")).toBe(false);
        expect(readFileSync(guardedPath, "utf8")).toBe(guardedOrig);
      } finally {
        competingLease.release();
      }
      // Once the competing owner releases custody, the write succeeds cleanly.
      expect(writeProfilePreferredLanguages(guardedDir, "ja-JP")).toBe(true);
      const afterRelease = JSON.parse(readFileSync(guardedPath, "utf8")) as {
        profile: { name: string };
        intl: { accept_languages: string; selected_languages: string };
      };
      expect(afterRelease.profile.name).toBe("Guarded");
      expect(afterRelease.intl.accept_languages).toBe("ja-JP,ja");

      // 3. Active SingletonLock (live PID) skips writing Preferences cleanly.
      const lockedDir = join(root, "locked");
      mkdirSync(join(lockedDir, "Default"), { recursive: true });
      const lockedPath = join(lockedDir, "Default", "Preferences");
      const origPrefs = JSON.stringify({ profile: { name: "Locked" } });
      writeFileSync(lockedPath, origPrefs, "utf8");
      symlinkSync(`${hostname()}-${process.pid}`, join(lockedDir, "SingletonLock"));
      expect(writeProfilePreferredLanguages(lockedDir, "ja-JP")).toBe(false);
      expect(readFileSync(lockedPath, "utf8")).toBe(origPrefs);

      // 4. Valid Preferences with exclusive custody merges intl atomically without leaving temp files.
      const validDir = join(root, "valid");
      mkdirSync(join(validDir, "Default"), { recursive: true });
      const validPath = join(validDir, "Default", "Preferences");
      writeFileSync(
        validPath,
        JSON.stringify({ profile: { name: "KeepMe" }, intl: { existing_key: 42 } }),
        "utf8",
      );
      expect(writeProfilePreferredLanguages(validDir, "ja-JP")).toBe(true);
      const merged = JSON.parse(readFileSync(validPath, "utf8")) as {
        profile: { name: string };
        intl: { existing_key: number; accept_languages: string; selected_languages: string };
      };
      expect(merged.profile.name).toBe("KeepMe");
      expect(merged.intl.existing_key).toBe(42);
      expect(merged.intl.accept_languages).toBe("ja-JP,ja");
      expect(merged.intl.selected_languages).toBe("ja-JP,ja");
      expect(readdirSync(join(validDir, "Default"))).toEqual(["Preferences"]);
    });

    it("enforces unified account binding version check", async () => {
      // Unsupported binding version is rejected with `account_mismatch`.
      const dir = mkdtempSync(join(tmpdir(), "ts-sw-binding-ver-"));
      tempDirs.push(dir);
      writeFileSync(
        brokerAccountBindingPath(dir),
        JSON.stringify({ version: 99, accountId: "acct-alpha" }),
        "utf8",
      );
      await expect(assertProfileAccountBinding(dir, "acct-alpha")).rejects.toMatchObject({
        code: "account_mismatch",
      });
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
          frameUrl:
            "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/abc/0x4AAA/light/normal",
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
      // reCAPTCHA bframe is an image-grid challenge (bounded vision tier), not a hard wall.
      expect(detected.visionChallengeFrames).toHaveLength(1);
      expect(detected.visionChallengeFrames[0]!.frame.frameId).toBe("f-bframe");
      expect(detected.challengeWallFrames).toHaveLength(0);

      const walls = detectTier1CaptchaWidgets([
        {
          frameId: "f-arkose",
          framePath: "0",
          frameOrigin: "https://client-api.arkoselabs.com",
          frameUrl: "https://client-api.arkoselabs.com/fc/gc/?token=abc",
          frameDocGen: asDocumentGeneration(1),
          isMainFrame: false,
          isCrossOrigin: true,
        },
      ]);
      expect(walls.challengeWallFrames.map((f) => f.frameId)).toEqual(["f-arkose"]);
    });

    it("resolves driver backend selection exclusively to squirewright and rejects patchright/playwright", () => {
      expect(resolveDriverBackendKind(undefined, {})).toBe("squirewright");
      expect(resolveDriverBackendKind(undefined, { SQUIRE_DRIVER_BACKEND: "squirewright" })).toBe(
        "squirewright",
      );
      expect(resolveDriverBackendKind("squirewright", {})).toBe("squirewright");
      expect(() =>
        resolveDriverBackendKind(undefined, { TRUSTY_SQUIRE_DRIVER: "patchright" }),
      ).toThrow(/unsupported_driver_backend/);
      expect(() =>
        resolveDriverBackendKind(undefined, { SQUIRE_DRIVER_BACKEND: "patchright" }),
      ).toThrow(/unsupported_driver_backend/);
      expect(() =>
        resolveDriverBackendKind(undefined, { TRUSTY_SQUIRE_DRIVER: "playwright" }),
      ).toThrow(/unsupported_driver_backend/);
    });
  });

  describe("observeSquirewrightPage AX byte-cap truncation", () => {
    function makeObserveClient(): RawCdpClient {
      return {
        send: async (method: string) => {
          if (method === "DOM.getDocument") {
            return {
              root: {
                nodeId: 1,
                backendNodeId: 1,
                nodeType: 9,
                nodeName: "#document",
                children: [
                  {
                    nodeId: 2,
                    backendNodeId: 2,
                    nodeType: 1,
                    nodeName: "HTML",
                    children: [
                      {
                        nodeId: 3,
                        backendNodeId: 3,
                        nodeType: 1,
                        nodeName: "BODY",
                        children: [
                          {
                            nodeId: 4,
                            backendNodeId: 4,
                            nodeType: 1,
                            nodeName: "BUTTON",
                            attributes: ["id", "submit-btn"],
                            children: [
                              {
                                nodeId: 5,
                                backendNodeId: 5,
                                nodeType: 3,
                                nodeName: "#text",
                                nodeValue: "Continue to account dashboard now",
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            };
          }
          if (method === "Accessibility.getFullAXTree") {
            return {
              nodes: [
                {
                  nodeId: "ax1",
                  backendDOMNodeId: 4,
                  role: { type: "role", value: "button" },
                  name: { type: "computedString", value: "Continue to account dashboard now" },
                },
              ],
            };
          }
          if (method === "Page.getLayoutMetrics") {
            return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 } };
          }
          if (method === "DOM.getBoxModel") {
            return {
              model: {
                content: [10, 10, 110, 10, 110, 40, 10, 40],
                border: [10, 10, 110, 10, 110, 40, 10, 40],
                width: 100,
                height: 30,
              },
            };
          }
          return {};
        },
      } as unknown as RawCdpClient;
    }

    it("truncates with truncated=true for small positive maxFieldBytes and maxTotalBytes instead of refusing", async () => {
      const frames = [
        {
          cdpFrameId: "main",
          frameId: "frame_main",
          framePath: "main",
          frameOrigin: "https://example.test",
          frameUrl: "https://example.test/",
          cdpSessionId: "sess_1",
          isMainFrame: true,
        },
      ];

      for (const smallField of [1, 2, 3, 8]) {
        const res = await observeSquirewrightPage({
          client: makeObserveClient(),
          mainSessionId: "sess_1",
          frames,
          mode: "ax",
          maxFieldBytes: smallField,
        });
        expect(res.truncated).toBe(true);
        expect(res.elements.length).toBeGreaterThanOrEqual(1);
        for (const el of res.elements) {
          if (el.visibleText !== null) {
            expect(Buffer.byteLength(el.visibleText, "utf8")).toBeLessThanOrEqual(smallField);
          }
        }
      }

      const tinyTotal = await observeSquirewrightPage({
        client: makeObserveClient(),
        mainSessionId: "sess_1",
        frames,
        mode: "ax",
        maxTotalBytes: 64,
      });
      expect(tinyTotal.truncated).toBe(true);
      expect(tinyTotal.elements).toEqual([]);
      expect(tinyTotal.headings).toEqual([]);
      expect(tinyTotal.notices).toEqual([]);

      await expect(
        observeSquirewrightPage({
          client: makeObserveClient(),
          mainSessionId: "sess_1",
          frames,
          mode: "ax",
          maxFieldBytes: 0,
        }),
      ).rejects.toMatchObject({ code: "invalid_arguments" });
      await expect(
        observeSquirewrightPage({
          client: makeObserveClient(),
          mainSessionId: "sess_1",
          frames,
          mode: "ax",
          maxTotalBytes: 0,
        }),
      ).rejects.toMatchObject({ code: "invalid_arguments" });
    });

    it("does not drop trailing modal controls in AX mode when preceded by many non-interactive DOM wrappers", async () => {
      const fillerCount = 500;
      const fillerNodes = Array.from({ length: fillerCount }, (_, i) => ({
        nodeId: 100 + i,
        backendNodeId: 100 + i,
        nodeType: 1,
        nodeName: "DIV",
        children: [],
      }));
      const modalInputBackendId = 1000;
      const modalButtonBackendId = 1001;
      const modalNodes = {
        nodeId: 999,
        backendNodeId: 999,
        nodeType: 1,
        nodeName: "DIV",
        attributes: ["role", "dialog", "aria-modal", "true"],
        children: [
          {
            nodeId: modalInputBackendId,
            backendNodeId: modalInputBackendId,
            nodeType: 1,
            nodeName: "INPUT",
            attributes: ["id", "key-create-name", "type", "text"],
          },
          {
            nodeId: modalButtonBackendId,
            backendNodeId: modalButtonBackendId,
            nodeType: 1,
            nodeName: "BUTTON",
            children: [
              {
                nodeId: 1002,
                backendNodeId: 1002,
                nodeType: 3,
                nodeName: "#text",
                nodeValue: "Create key",
              },
            ],
          },
        ],
      };

      const client = {
        send: async (method: string) => {
          if (method === "DOM.getDocument") {
            return {
              root: {
                nodeId: 1,
                backendNodeId: 1,
                nodeType: 9,
                nodeName: "#document",
                children: [
                  {
                    nodeId: 2,
                    backendNodeId: 2,
                    nodeType: 1,
                    nodeName: "HTML",
                    children: [
                      {
                        nodeId: 3,
                        backendNodeId: 3,
                        nodeType: 1,
                        nodeName: "BODY",
                        children: [...fillerNodes, modalNodes],
                      },
                    ],
                  },
                ],
              },
            };
          }
          if (method === "Accessibility.getFullAXTree") {
            return {
              nodes: [
                {
                  nodeId: "ax_input",
                  backendDOMNodeId: modalInputBackendId,
                  role: { type: "role", value: "textbox" },
                  name: { type: "computedString", value: "Name" },
                },
                {
                  nodeId: "ax_btn",
                  backendDOMNodeId: modalButtonBackendId,
                  role: { type: "role", value: "button" },
                  name: { type: "computedString", value: "Create key" },
                },
              ],
            };
          }
          if (method === "Page.getLayoutMetrics") {
            return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 } };
          }
          if (method === "DOM.getBoxModel") {
            return {
              model: {
                content: [100, 100, 300, 100, 300, 140, 100, 140],
                border: [100, 100, 300, 100, 300, 140, 100, 140],
                width: 200,
                height: 40,
              },
            };
          }
          return {};
        },
      } as unknown as RawCdpClient;

      const res = await observeSquirewrightPage({
        client,
        mainSessionId: "sess_1",
        frames: [
          {
            cdpFrameId: "main",
            frameId: "frame_main",
            framePath: "main",
            frameOrigin: "https://example.test",
            frameUrl: "https://example.test/console/token",
            cdpSessionId: "sess_1",
            isMainFrame: true,
          },
        ],
        mode: "ax",
        maxElements: 100,
      });

      expect(res.truncated).toBe(false);
      expect(res.elements.map((e) => e.id ?? e.visibleText)).toEqual([
        "key-create-name",
        "Create key",
      ]);
    });
  });

  describe("SquirewrightDriver out-of-order popup lineage correlation", () => {
    it("recovers triggeringActionId and preserves closed=true when a fast-closing popup closes before Page.windowOpen", async () => {
      const { transport, emitEvent } = createAutoRespondingMockTransport();
      const client = new RawCdpClient(transport, { defaultTimeoutMs: 2_000 });
      const driver = await SquirewrightDriver.createFromLauncher({
        client,
        transportKind: "pipe",
        process: null,
        profileDir: null,
        proxy: null,
        egressGeo: null,
        locale: "en-US",
        timezoneId: "UTC",
        isProcessExited: () => client.isClosed,
        close: async () => {
          await client.close();
        },
      });
      try {
        const pages = await driver.listPages();
        expect(pages).toHaveLength(1);
        const openerPageId = pages[0]!.handle.pageId;
        const openerSessionId = "sess_opener_target_1";

        // 1. Fast-closing OAuth popup: Target.attachedToTarget -> Target.targetInfoChanged
        //    -> Target.targetDestroyed (closed!) -> Page.windowOpen arrives AFTER close!
        const finish1 = driver.beginActionLineage("act_close_before_wo", openerPageId);
        emitEvent("Target.attachedToTarget", {
          sessionId: "sess_popup_1",
          targetInfo: {
            targetId: "popup_target_1",
            type: "page",
            url: "about:blank",
            title: "",
            openerId: "opener_target_1",
          },
        });
        emitEvent("Target.targetInfoChanged", {
          targetInfo: {
            targetId: "popup_target_1",
            url: "https://oauth.example/start",
            title: "OAuth",
          },
        });
        // Popup closes BEFORE Page.windowOpen arrives!
        emitEvent("Target.targetDestroyed", { targetId: "popup_target_1" });
        emitEvent("Target.detachedFromTarget", { sessionId: "sess_popup_1" });

        // Start settling wait while closed candidate is still awaiting Page.windowOpen,
        // then deliver Page.windowOpen 25ms later.
        const settlePromise = driver.waitForPendingActionLineage("act_close_before_wo", 250);
        setTimeout(() => {
          emitEvent(
            "Page.windowOpen",
            {
              url: "https://oauth.example/start",
              windowName: "oauth_win",
              userGesture: true,
            },
            openerSessionId,
          );
        }, 25);
        await settlePromise;

        const delta1 = finish1();
        expect(delta1.openedPages).toHaveLength(1);
        expect(delta1.openedPages[0]).toMatchObject({
          openerPageId,
          triggeringActionId: "act_close_before_wo",
          url: "https://oauth.example/start",
          closed: true,
        });
        expect(delta1.closedPages).toHaveLength(1);
        expect(delta1.closedPages[0]).toMatchObject({
          openerPageId,
          triggeringActionId: "act_close_before_wo",
          closed: true,
        });

        // 2. Negative isolation: a closed popup from an earlier action MUST NOT match a
        //    later action's Page.windowOpen for the same URL, nor a mismatched URL!
        const finishOld = driver.beginActionLineage("act_old_action", openerPageId);
        emitEvent("Target.attachedToTarget", {
          sessionId: "sess_popup_old",
          targetInfo: {
            targetId: "popup_target_old",
            type: "page",
            url: "https://oauth.example/reused",
            title: "",
            openerId: "opener_target_1",
          },
        });
        emitEvent("Target.targetDestroyed", { targetId: "popup_target_old" });
        const deltaOld = finishOld();
        expect(deltaOld.openedPages).toEqual([]);

        const finishLater = driver.beginActionLineage("act_later_action", openerPageId);
        emitEvent(
          "Page.windowOpen",
          {
            url: "https://oauth.example/reused",
            windowName: "oauth_win",
            userGesture: true,
          },
          openerSessionId,
        );
        const deltaLater = finishLater();
        expect(deltaLater.openedPages).toEqual([]);
        expect(deltaLater.closedPages).toEqual([]);

        // 3. Mismatched URL on a closed popup for the same action MUST NOT correlate!
        const finishMismatch = driver.beginActionLineage("act_url_mismatch", openerPageId);
        emitEvent("Target.attachedToTarget", {
          sessionId: "sess_popup_mismatch",
          targetInfo: {
            targetId: "popup_target_mismatch",
            type: "page",
            url: "https://other.example/ad",
            title: "",
            openerId: "opener_target_1",
          },
        });
        emitEvent("Target.targetDestroyed", { targetId: "popup_target_mismatch" });
        emitEvent(
          "Page.windowOpen",
          {
            url: "https://oauth.example/expected",
            windowName: "oauth_win",
            userGesture: true,
          },
          openerSessionId,
        );
        const deltaMismatch = finishMismatch();
        expect(deltaMismatch.openedPages).toEqual([]);
        expect(deltaMismatch.closedPages).toEqual([]);
      } finally {
        await driver.close();
      }
    });

    it("ignores Chromium uncommitted ':' frame URL from Page.getFrameTree when correlating popup Page.windowOpen", async () => {
      const { transport, emitEvent } = createAutoRespondingMockTransport();
      const origSend = transport.send.bind(transport);
      transport.send = (raw: string) => {
        const parsed = JSON.parse(raw) as { id?: number; method?: string; sessionId?: string };
        if (
          typeof parsed.id === "number" &&
          parsed.method === "Page.getFrameTree" &&
          parsed.sessionId === "sess_popup_colon"
        ) {
          queueMicrotask(() => {
            transport.emitIncoming({
              id: parsed.id,
              result: {
                frameTree: {
                  frame: {
                    id: "frame_sess_popup_colon",
                    url: ":",
                    securityOrigin: "://",
                  },
                },
              },
            });
          });
          return;
        }
        origSend(raw);
      };
      const client = new RawCdpClient(transport, { defaultTimeoutMs: 2_000 });
      const driver = await SquirewrightDriver.createFromLauncher({
        client,
        transportKind: "pipe",
        process: null,
        profileDir: null,
        proxy: null,
        egressGeo: null,
        locale: "en-US",
        timezoneId: "UTC",
        isProcessExited: () => client.isClosed,
        close: async () => {
          await client.close();
        },
      });
      try {
        const pages = await driver.listPages();
        const openerPageId = pages[0]!.handle.pageId;
        const openerSessionId = "sess_opener_target_1";

        const finish = driver.beginActionLineage("act_colon_popup", openerPageId);
        emitEvent(
          "Page.windowOpen",
          {
            url: "https://oauth.example/start",
            windowName: "oauth_win",
            userGesture: true,
          },
          openerSessionId,
        );
        emitEvent("Target.attachedToTarget", {
          sessionId: "sess_popup_colon",
          targetInfo: {
            targetId: "popup_colon",
            type: "page",
            url: "",
            title: "",
            openerId: "opener_target_1",
          },
        });
        await new Promise((r) => setTimeout(r, 20));
        emitEvent(
          "Page.frameNavigated",
          {
            frame: {
              id: "frame_sess_popup_colon",
              url: "https://oauth.example/start",
            },
          },
          "sess_popup_colon",
        );
        await driver.waitForPendingActionLineage("act_colon_popup", 250);
        const delta = finish();
        expect(delta.openedPages).toHaveLength(1);
        expect(delta.openedPages[0]).toMatchObject({
          openerPageId,
          triggeringActionId: "act_colon_popup",
          url: "https://oauth.example/start",
        });
      } finally {
        await driver.close();
      }
    });
  });

  describe("SquirewrightDriver.navigate load / DOMContentLoaded readiness", () => {
    const SESSION = "sess_opener_target_1";

    async function createNavDriver(
      options: {
        navigationTimeoutMs: number;
        postDclLoadGraceMs: number;
      },
      navigateReply: { delayMs?: number; onSent?: () => void } = {},
    ) {
      const mock = createAutoRespondingMockTransport(
        { frameId: "F1", loaderId: "L1" },
        navigateReply,
      );
      const client = new RawCdpClient(mock.transport, { defaultTimeoutMs: 2_000 });
      const driver = await SquirewrightDriver.createFromLauncher(
        {
          client,
          transportKind: "pipe",
          process: null,
          profileDir: null,
          proxy: null,
          egressGeo: null,
          locale: "en-US",
          timezoneId: "UTC",
          isProcessExited: () => client.isClosed,
          close: async () => {
            await client.close();
          },
        },
        { humanize: false, ...options },
      );
      const handle = (await driver.listPages())[0]!.handle;
      const sentMethods = (): string[] =>
        mock.transport.sent.map((m) => (JSON.parse(m) as { method?: string }).method ?? "");
      const pendingWaiters = (method: string): number =>
        (client as unknown as { eventListeners: Map<string, Set<unknown>> }).eventListeners.get(
          method,
        )?.size ?? 0;
      return { driver, handle, emitEvent: mock.emitEvent, sentMethods, pendingWaiters };
    }

    it("resolves after the post-DCL grace when load never fires, without Page.stopLoading", async () => {
      const { driver, handle, emitEvent, sentMethods } = await createNavDriver({
        navigationTimeoutMs: 5_000,
        postDclLoadGraceMs: 60,
      });
      try {
        const started = Date.now();
        const nav = driver.navigate("https://ads.example/", handle);
        setTimeout(() => emitEvent("Page.domContentEventFired", { timestamp: 1 }, SESSION), 10);
        await expect(nav).resolves.toBeUndefined();
        const elapsed = Date.now() - started;
        expect(elapsed).toBeGreaterThanOrEqual(60);
        expect(elapsed).toBeLessThan(1_500);
        expect(sentMethods()).not.toContain("Page.stopLoading");
      } finally {
        await driver.close();
      }
    });

    it("measures the post-DCL grace from DOMContentLoaded when the Page.navigate reply arrives later", async () => {
      let emitDcl = (): void => undefined;
      const { driver, handle, emitEvent, sentMethods } = await createNavDriver(
        { navigationTimeoutMs: 5_000, postDclLoadGraceMs: 300 },
        { delayMs: 220, onSent: () => queueMicrotask(() => emitDcl()) },
      );
      emitDcl = () => emitEvent("Page.domContentEventFired", { timestamp: 1 }, SESSION);
      try {
        const started = Date.now();
        await expect(
          driver.navigate("https://late-reply.example/", handle),
        ).resolves.toBeUndefined();
        const elapsed = Date.now() - started;
        expect(elapsed).toBeGreaterThanOrEqual(280);
        expect(elapsed).toBeLessThan(450);
        expect(sentMethods()).not.toContain("Page.stopLoading");
      } finally {
        await driver.close();
      }
    });

    it("throws CdpAbortedError, calls Page.stopLoading and releases waiters when cancelled during the post-DCL grace", async () => {
      const { driver, handle, emitEvent, sentMethods, pendingWaiters } = await createNavDriver({
        navigationTimeoutMs: 10_000,
        postDclLoadGraceMs: 5_000,
      });
      try {
        const timersBefore = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
        const ac = new AbortController();
        const started = Date.now();
        const nav = withOperatorRequestContext(ac.signal, () =>
          driver.navigate("https://cancel.example/", handle),
        );
        // Let Page.navigate reply and DCL arrive, so the grace window is running.
        await new Promise((r) => setTimeout(r, 20));
        emitEvent("Page.domContentEventFired", { timestamp: 1 }, SESSION);
        await new Promise((r) => setTimeout(r, 40));
        expect(pendingWaiters("Page.loadEventFired")).toBe(1);
        expect(pendingWaiters("Page.domContentEventFired")).toBe(0);
        ac.abort(new Error("user_cancelled"));
        await expect(nav).rejects.toThrow(CdpAbortedError);
        expect(Date.now() - started).toBeLessThan(1_000);
        expect(sentMethods()).toContain("Page.stopLoading");
        expect(pendingWaiters("Page.loadEventFired")).toBe(0);
        expect(pendingWaiters("Page.domContentEventFired")).toBe(0);
        const timersAfter = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
        expect(timersAfter).toBeLessThanOrEqual(timersBefore);
      } finally {
        await driver.close();
      }
    });

    it("clamps the post-DCL grace to the remaining navigation timeout", async () => {
      const { driver, handle, emitEvent, sentMethods } = await createNavDriver({
        navigationTimeoutMs: 200,
        postDclLoadGraceMs: 5_000,
      });
      try {
        const started = Date.now();
        const nav = driver.navigate("https://short.example/", handle);
        setTimeout(() => emitEvent("Page.domContentEventFired", { timestamp: 1 }, SESSION), 10);
        await expect(nav).resolves.toBeUndefined();
        expect(Date.now() - started).toBeLessThan(1_000);
        expect(sentMethods()).not.toContain("Page.stopLoading");
      } finally {
        await driver.close();
      }
    });
  });

  describe("resolveActionablePoint scrolled-page hit-test coordinates", () => {
    interface HitCall {
      sessionId: string | undefined;
      x: number;
      y: number;
    }

    interface MouseCall {
      sessionId: string | undefined;
      type: string;
      x: number;
      y: number;
    }

    function createActionHarness(options: {
      mainScroll?:
        | { css?: { pageX?: number; pageY?: number }; layout?: { pageX?: number; pageY?: number } }
        | "reject";
      oopifScroll?:
        | { css?: { pageX?: number; pageY?: number }; layout?: { pageX?: number; pageY?: number } }
        | "reject";
      hitOverrides?: {
        main?: number;
        oopif?: number;
      };
    }) {
      const hitCalls: HitCall[] = [];
      const mouseCalls: MouseCall[] = [];

      const mainFrame: LiveFrameRecord = {
        cdpFrameId: "frame_main",
        frameId: "f_main",
        parentCdpFrameId: null,
        cdpSessionId: "sess_main",
        url: "https://parent.example/form",
        origin: "https://parent.example",
        framePath: "main",
        frameDocGen: 1,
        isMainFrame: true,
      };
      const oopifFrame: LiveFrameRecord = {
        cdpFrameId: "frame_oopif",
        frameId: "f_oopif",
        parentCdpFrameId: "frame_main",
        cdpSessionId: "sess_oopif",
        url: "https://child.example/iframe",
        origin: "https://child.example",
        framePath: "0",
        frameDocGen: 1,
        isMainFrame: false,
      };

      const client = {
        async send(
          method: string,
          params?: Record<string, unknown>,
          opts?: { sessionId?: string },
        ): Promise<unknown> {
          const sessionId = opts?.sessionId;
          if (method === "DOM.scrollIntoViewIfNeeded") {
            return {};
          }
          if (method === "DOM.getFrameOwner") {
            return { backendNodeId: 200 };
          }
          if (method === "DOM.getBoxModel") {
            const backendNodeId = params?.backendNodeId;
            if (sessionId === "sess_main" && backendNodeId === 200) {
              // OOPIF owner <iframe> viewport box: (100, 200) size 400x300
              return { model: { border: [100, 200, 500, 200, 500, 500, 100, 500] } };
            }
            if (sessionId === "sess_oopif" && backendNodeId === 301) {
              // Target inside OOPIF viewport box: (50, 60) size 80x20 -> center (90, 70)
              return { model: { border: [50, 60, 130, 60, 130, 80, 50, 80] } };
            }
            // Main-frame target viewport box: (300, 500) size 100x40 -> center (350, 520)
            return { model: { border: [300, 500, 400, 500, 400, 540, 300, 540] } };
          }
          if (method === "Page.getLayoutMetrics") {
            const cfg = sessionId === "sess_oopif" ? options.oopifScroll : options.mainScroll;
            if (cfg === "reject") {
              throw new Error("Page.getLayoutMetrics unsupported in stub");
            }
            if (cfg === undefined) return {};
            return {
              ...(cfg.css !== undefined ? { cssLayoutViewport: cfg.css } : {}),
              ...(cfg.layout !== undefined ? { layoutViewport: cfg.layout } : {}),
            };
          }
          if (method === "DOM.getNodeForLocation") {
            hitCalls.push({
              sessionId,
              x: Number(params?.x),
              y: Number(params?.y),
            });
            if (sessionId === "sess_oopif") {
              return { backendNodeId: options.hitOverrides?.oopif ?? 301 };
            }
            return { backendNodeId: options.hitOverrides?.main ?? 101 };
          }
          if (method === "DOM.describeNode") {
            const id = Number(params?.backendNodeId ?? 0);
            return { node: { backendNodeId: id, nodeType: 1, nodeName: "DIV" } };
          }
          if (method === "Input.dispatchMouseEvent") {
            mouseCalls.push({
              sessionId,
              type: String(params?.type ?? ""),
              x: Number(params?.x),
              y: Number(params?.y),
            });
            return {};
          }
          if (method === "Page.createIsolatedWorld") {
            return { executionContextId: 7 };
          }
          if (method === "DOM.resolveNode") {
            return { object: { objectId: "obj_1" } };
          }
          if (method === "Runtime.callFunctionOn") {
            return { result: { value: true } };
          }
          if (method === "Runtime.releaseObjectGroup") {
            return {};
          }
          return {};
        },
      } as unknown as RawCdpClient;

      let pointer = { x: 0, y: 0 };
      const ctx: ActionContext = {
        client,
        mainSessionId: "sess_main",
        mainCdpFrameId: "frame_main",
        humanize: false,
        timeoutMs: 2_000,
        getPointer: () => pointer,
        setPointer: (next) => {
          pointer = next;
        },
        revalidate: () => undefined,
        resolveFrame: (target) => (target.framePath === "0" ? oopifFrame : mainFrame),
        getMainFrame: () => mainFrame,
        getFrameByCdpId: (id) =>
          id === "frame_oopif" ? oopifFrame : id === "frame_main" ? mainFrame : undefined,
        resolveRef: (ref) => {
          if (ref === "ref_oopif") {
            return {
              selector: "#iframe-code",
              backendNodeId: 301,
              cdpSessionId: "sess_oopif",
              cdpFrameId: "frame_oopif",
              frame: {
                framePath: "0",
                frameOrigin: "https://child.example",
                frameUrl: "https://child.example/iframe",
              },
            };
          }
          return {
            selector: "#terms",
            backendNodeId: 101,
            cdpSessionId: "sess_main",
            cdpFrameId: "frame_main",
          };
        },
        withDialogInterrupt: async (action) => await action(),
      };

      return { ctx, hitCalls, mouseCalls };
    }

    it("adds cssLayoutViewport scroll offset to DOM.getNodeForLocation while dispatching Input.dispatchMouseEvent in viewport coords", async () => {
      const { ctx, hitCalls, mouseCalls } = createActionHarness({
        mainScroll: { css: { pageX: 40, pageY: 504 } },
      });

      await performClick(ctx, { kind: "ref", ref: "ref_main" as never, method: "click" });

      expect(hitCalls).toEqual([{ sessionId: "sess_main", x: 390, y: 1024 }]);
      const presses = mouseCalls.filter(
        (m) => m.type === "mousePressed" || m.type === "mouseReleased",
      );
      expect(presses.length).toBeGreaterThanOrEqual(2);
      for (const ev of presses) {
        expect(ev.sessionId).toBe("sess_main");
        expect(ev.x).toBe(350);
        expect(ev.y).toBe(520);
      }
    });

    it("falls back to layoutViewport scroll offset when cssLayoutViewport is omitted", async () => {
      const { ctx, hitCalls, mouseCalls } = createActionHarness({
        mainScroll: { layout: { pageX: 12, pageY: 220 } },
      });

      await performClick(ctx, { kind: "ref", ref: "ref_main" as never, method: "click" });

      expect(hitCalls).toEqual([{ sessionId: "sess_main", x: 362, y: 740 }]);
      expect(mouseCalls.find((m) => m.type === "mousePressed")).toMatchObject({ x: 350, y: 520 });
    });

    it("offsets both OOPIF-session and top-page hit-tests by their own scroll offsets while clicking in viewport coords", async () => {
      const { ctx, hitCalls, mouseCalls } = createActionHarness({
        mainScroll: { css: { pageX: 15, pageY: 504 } },
        oopifScroll: { css: { pageX: 10, pageY: 80 } },
        hitOverrides: { oopif: 301, main: 200 },
      });

      await performClick(ctx, { kind: "ref", ref: "ref_oopif" as never, method: "click" });

      // OOPIF framePoint is (90, 70); owner offset is (100, 200) -> viewport pagePoint is (190, 270).
      expect(hitCalls).toEqual([
        { sessionId: "sess_oopif", x: 100, y: 150 },
        { sessionId: "sess_main", x: 205, y: 774 },
      ]);
      const presses = mouseCalls.filter(
        (m) => m.type === "mousePressed" || m.type === "mouseReleased",
      );
      expect(presses.length).toBeGreaterThanOrEqual(2);
      for (const ev of presses) {
        expect(ev.sessionId).toBe("sess_main");
        expect(ev.x).toBe(190);
        expect(ev.y).toBe(270);
      }
    });

    it("falls back to { pageX: 0, pageY: 0 } when Page.getLayoutMetrics is unsupported without weakening fail-closed occlusion", async () => {
      const okHarness = createActionHarness({ mainScroll: "reject" });
      await performClick(okHarness.ctx, { kind: "ref", ref: "ref_main" as never, method: "click" });
      expect(okHarness.hitCalls).toEqual([{ sessionId: "sess_main", x: 350, y: 520 }]);

      const occludedHarness = createActionHarness({
        mainScroll: "reject",
        hitOverrides: { main: 999 },
      });
      await expect(
        performClick(occludedHarness.ctx, {
          kind: "ref",
          ref: "ref_main" as never,
          method: "click",
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof BrokerRefusal &&
          err.code === "target_occluded" &&
          err.dispatched === false &&
          /target_occluded/.test(err.message),
      );
      expect(occludedHarness.mouseCalls).toEqual([]);
    });
  });

  describe("static zero-Patchright / zero-Playwright import boundary", () => {
    it("contains zero patchright or playwright imports anywhere under apps/mcp/src/** and zero legacy deps/exports in package.json", () => {
      const mcpSrcDir = fileURLToPath(new URL("../../../..", import.meta.url));
      const files = listTsFilesRecursive(mcpSrcDir);
      expect(files.length).toBeGreaterThanOrEqual(40);

      const forbiddenPattern =
        /(?:from\s+["'](?:patchright|playwright)(?:\/[^"']*)?["']|require\s*\(\s*["'](?:patchright|playwright)(?:\/[^"']*)?["']\s*\)|import\s*\(\s*["'](?:patchright|playwright)(?:\/[^"']*)?["']\s*\))/;

      for (const file of files) {
        const source = readFileSync(file, "utf8");
        expect(source, `Forbidden playwright/patchright import found in ${file}`).not.toMatch(
          forbiddenPattern,
        );
      }

      const pkgPath = fileURLToPath(new URL("../../../../../package.json", import.meta.url));
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        exports?: Record<string, unknown>;
      };
      expect(pkg.dependencies).not.toHaveProperty("patchright");
      expect(pkg.dependencies).not.toHaveProperty("playwright");
      expect(pkg.dependencies).not.toHaveProperty("@anthropic-ai/sdk");
      expect(pkg.devDependencies).not.toHaveProperty("patchright");
      expect(pkg.devDependencies).not.toHaveProperty("playwright");
      expect(pkg.exports).not.toHaveProperty("./signup");
    });
  });
});
