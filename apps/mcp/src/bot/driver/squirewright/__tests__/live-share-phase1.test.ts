import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { ApiClient } from "../../../../api-client.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  type OpaquePageId,
} from "../../types.js";
import {
  createSquirewrightLiveShareProvider,
  ShareGateway,
  type CdpCookie,
  type SquirewrightDriver,
  type SquirewrightPageLifecycleEvent,
} from "../../index.js";
import {
  CookieFlushHoldTracker,
  loadCookieJournal,
  readCookieFlushHoldRemainingMs,
  saveCookieJournal,
  writeCookieFlushHold,
} from "../../../cookie-journal.js";
import { findFreeLoopbackPort as findFreeLoginPort } from "../../../xvfb-display.js";
import { fenceStaleProfileOwner, PROFILE_BROKER_OWNER_FILE } from "../../../broker/runtime.js";
import {
  BrokerTakeoverCoordinator,
  deriveRegistrableOrigin,
  type TakeoverApiAdapter,
} from "../../../broker/takeover-coordinator.js";
import {
  BrokerAuthority,
  DEFAULT_SESSION_RESOURCE_LIMITS,
} from "../../../broker/authority.js";
import { OperatorBroker } from "../../../broker/operator.js";
import { ReplBrokerBridge, type ReplVaultProvider } from "../../../repl/broker-bridge.js";
import { DEFAULT_REPL_RESOURCE_LIMITS } from "../../../repl/protocol.js";
import type { ReplDriverBackend } from "../../types.js";

function createFakeDriver(
  onResize?: () => Promise<void>,
  onClear?: (sid?: string) => Promise<void>,
) {
  const cdpEvents = new Map<string, Set<(params: Record<string, unknown>, sid?: string) => void>>();
  const lifecycleListeners = new Set<(event: SquirewrightPageLifecycleEvent) => void>();
  const dialogListeners = new Set<(pageId: OpaquePageId) => void>();
  const closeListeners = new Set<() => void>();
  const sentCdp: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> =
    [];
  const pageUrls = new Map<string, { url: string; origin: string }>();
  const pageSessions = new Map<string, string>();
  let cardMaskActive = false;
  let ceremonySilenced = false;

  const driver = {
    transportKind: "pipe" as const,
    client: {
      send: async (
        method: string,
        params?: Record<string, unknown>,
        opts?: { sessionId?: string },
      ) => {
        sentCdp.push({
          method,
          ...(params !== undefined ? { params } : {}),
          ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
        });
        if (method === "Emulation.clearDeviceMetricsOverride") await onClear?.(opts?.sessionId);
        if (method === "Emulation.setDeviceMetricsOverride") await onResize?.();
        if (method === "Page.getNavigationHistory")
          return { currentIndex: 0, entries: [{ id: 4 }, { id: 7 }] };
        if (method === "Page.getLayoutMetrics") {
          return { cssVisualViewport: { clientWidth: 1280, clientHeight: 720 } };
        }
        if (method === "Page.captureScreenshot") {
          return { data: Buffer.from("fake-jpeg-bytes").toString("base64") };
        }
        return {};
      },
      onEvent: (name: string, handler: (params: Record<string, unknown>, sid?: string) => void) => {
        let set = cdpEvents.get(name);
        if (set === undefined) {
          set = new Set();
          cdpEvents.set(name, set);
        }
        set.add(handler);
        return () => {
          set?.delete(handler);
        };
      },
      onClose: (handler: () => void) => {
        closeListeners.add(handler);
        return () => closeListeners.delete(handler);
      },
    },
    getPageCdpSessionId: (handle: { pageId: OpaquePageId }) =>
      pageSessions.get(handle.pageId) ?? "cdp-main",
    getPageUrlAndOrigin: (pageId: OpaquePageId) =>
      pageUrls.get(pageId) ?? { url: "https://app.example/login", origin: "https://app.example" },
    pendingDialogs: () => [],
    maskOutput: (s: string) => s,
    isCardMaskActive: () => cardMaskActive,
    isCeremonySilenced: () => ceremonySilenced,
    onDialogsChanged: (fn: (pageId: OpaquePageId) => void) => {
      dialogListeners.add(fn);
      return () => dialogListeners.delete(fn);
    },
    onPageLifecycle: (fn: (event: SquirewrightPageLifecycleEvent) => void) => {
      lifecycleListeners.add(fn);
      return () => lifecycleListeners.delete(fn);
    },
    answerDialog: async () => undefined,
  };

  return {
    driver: driver as unknown as SquirewrightDriver,
    sentCdp,
    setCardMaskActive: (v: boolean) => {
      cardMaskActive = v;
    },
    setCeremonySilenced: (v: boolean) => {
      ceremonySilenced = v;
    },
    setPageMeta: (pageId: OpaquePageId, cdpSessionId: string, url: string, origin: string) => {
      pageSessions.set(pageId, cdpSessionId);
      pageUrls.set(pageId, { url, origin });
    },
    emitScreencastFrame: (sid: string, data: string, sessionId = 1, timestamp?: number) => {
      for (const fn of cdpEvents.get("Page.screencastFrame") ?? []) {
        fn({ data, sessionId, metadata: { deviceWidth: 1280, deviceHeight: 720, timestamp } }, sid);
      }
    },
    emitCdpEvent: (name: string, params: Record<string, unknown>, sid?: string) => {
      for (const fn of cdpEvents.get(name) ?? []) {
        fn(params, sid);
      }
    },
    emitLifecycle: (event: SquirewrightPageLifecycleEvent) => {
      if (event.kind === "created" || event.kind === "navigated") {
        pageUrls.set(event.pageId, { url: event.url, origin: event.origin });
      }
      for (const fn of lifecycleListeners) fn(event);
    },
  };
}

async function openViewer(shareUrl: string, viewportQuery = "") {
  const res = await fetch(shareUrl);
  expect(res.status).toBe(200);
  const html = await res.text();
  const cookieHeader = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  const streamUrl = new URL("stream", shareUrl);
  streamUrl.protocol = "ws:";
  streamUrl.search = viewportQuery;
  const origin = new URL(shareUrl).origin;
  return {
    res,
    html,
    cookieHeader,
    streamUrl,
    origin,
    ...(await connectViewer(streamUrl, cookieHeader, origin)),
  };
}

async function connectViewer(streamUrl: URL, cookieHeader: string, origin: string) {
  const ws = new WebSocket(streamUrl.toString(), {
    headers: { cookie: cookieHeader, origin },
  });
  const messages: Array<Record<string, unknown>> = [];
  const waiters = new Set<() => void>();
  ws.on("message", (raw) => {
    messages.push(JSON.parse(String(raw)) as Record<string, unknown>);
    for (const w of [...waiters]) w();
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const waitFor = async (
    pred: (m: Record<string, unknown>) => boolean,
    timeoutMs = 2_000,
  ): Promise<Record<string, unknown>> => {
    const existing = messages.find(pred);
    if (existing !== undefined) return existing;
    return await new Promise((resolve, reject) => {
      const t = setTimeout(
        () => reject(new Error(`timeout; got ${JSON.stringify(messages.map((m) => m.type))}`)),
        timeoutMs,
      );
      const check = () => {
        const match = messages.find(pred);
        if (match !== undefined) {
          clearTimeout(t);
          waiters.delete(check);
          resolve(match);
        }
      };
      waiters.add(check);
    });
  };
  return { ws, messages, waitFor };
}

describe("Model B Phase 1 — Live share security, popup adoption, cookie journal & coalescing", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it.each(["Emulation.setDeviceMetricsOverride", "Page.getLayoutMetrics"])(
    "retries a failed %s and sends the requested viewport without another viewer message",
    async (failedCommand) => {
      const fake = createFakeDriver();
      const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
      cleanups.push(() => gateway.close());
      const provider = createSquirewrightLiveShareProvider(fake.driver, { gateway });
      cleanups.push(async () => {
        await provider.stopShare();
      });
      const share = await provider.startShare({
        mode: "takeover",
        handle: {
          contextId: asOpaqueContextId("ctx"),
          pageId: asOpaquePageId("page"),
          docGen: asDocumentGeneration(1),
        },
      });
      const send = fake.driver.client.send.bind(fake.driver.client);
      let attempts = 0;
      let finishRetry!: () => void;
      const retryGate = new Promise<void>((resolve) => {
        finishRetry = resolve;
      });
      const commands = vi
        .spyOn(fake.driver.client, "send")
        .mockImplementation(async (method, params, opts) => {
          if (method === failedCommand) {
            attempts++;
            if (attempts === 1) throw new Error("Transient metrics failure");
            await retryGate;
          }
          return send(method, params, opts);
        });
      const viewer = await openViewer(share.url, "w=390&h=750&dpr=3&m=1&kb=0");
      cleanups.push(() => viewer.ws.close());

      try {
        await vi.waitFor(() => expect(attempts).toBe(2));
        expect(viewer.messages.filter(({ type }) => type === "frame")).toEqual([]);
      } finally {
        finishRetry();
      }
      expect(await viewer.waitFor((message) => message.type === "frame")).toMatchObject({
        viewportId: 0,
      });
      expect(
        commands.mock.calls.filter(([method]) => method === "Emulation.setDeviceMetricsOverride"),
      ).toHaveLength(2);
    },
  );

  it.each(["viewport", "touch", "touch before resize"])("coordinates an in-flight screenshot with %s", async (next) => {
    const fake = createFakeDriver();
    const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
    cleanups.push(() => gateway.close());
    const provider = createSquirewrightLiveShareProvider(fake.driver, { gateway });
    cleanups.push(async () => {
      await provider.stopShare();
    });
    const share = await provider.startShare({
      mode: "takeover",
      handle: {
        contextId: asOpaqueContextId("ctx"),
        pageId: asOpaquePageId("page"),
        docGen: asDocumentGeneration(1),
      },
    });
    const viewer = await openViewer(share.url, "w=390&h=750&dpr=3&m=1&kb=0&frameInput=1");
    cleanups.push(() => viewer.ws.close());
    const initial = await viewer.waitFor((message) => message.type === "frame");
    const viewport = {
      type: "viewport", width: 390, height: 336, deviceScaleFactor: 3, mobile: true,
      keyboardOpen: true, viewportId: 1,
    };
    const touch = { type: "touch", phase: "start", x: 0.25, y: 0.75 };
    const sendToShare = (message: Record<string, unknown>) => viewer.ws.send(JSON.stringify(message));
    const touchCommands = () => fake.sentCdp.filter(({ method }) => method === "Input.dispatchTouchEvent");

    let finishCapture!: () => void;
    const captureGate = new Promise<void>((resolve) => {
      finishCapture = resolve;
    });
    const send = fake.driver.client.send.bind(fake.driver.client);
    let capturePending = false;
    const commands = vi.spyOn(fake.driver.client, "send").mockImplementation(async (method, params, opts) => {
      if (method === "Page.captureScreenshot" && !capturePending) {
        capturePending = true;
        await captureGate;
      }
      return send(method, params, opts);
    });
    fake.emitScreencastFrame("cdp-main", "OLD_VIEWPORT_PAINT");
    try {
      await vi.waitFor(() => expect(capturePending).toBe(true));
      if (next === "viewport") {
        sendToShare(viewport);
        await vi.waitFor(() =>
          expect(commands.mock.calls.some(([method]) => method === "Page.stopScreencast")).toBe(true),
        );
        expect(commands.mock.calls.some(([method]) => method === "Emulation.setDeviceMetricsOverride"))
          .toBe(false);
      } else {
        sendToShare({ ...touch, frameRevision: initial.frameRevision });
        if (next === "touch before resize") sendToShare(viewport);
        await new Promise<void>((resolve) => {
          viewer.ws.once("pong", () => resolve());
          viewer.ws.ping();
        });
        expect(commands.mock.calls.some(([method]) => method === "Input.dispatchTouchEvent")).toBe(false);
      }
    } finally {
      finishCapture();
    }
    if (next === "viewport") {
      await viewer.waitFor((message) => message.type === "frame" && message.viewportId === 1);
    } else if (next === "touch before resize") {
      const fitted = await viewer.waitFor((message) => message.type === "frame" && message.viewportId === 1);
      expect(fitted.frameRevision).not.toBe(initial.frameRevision);
      sendToShare({ ...touch, frameRevision: initial.frameRevision });
      sendToShare({ ...touch, frameRevision: fitted.frameRevision });
      await vi.waitFor(() => expect(touchCommands().map(({ params }) => params)).toEqual([
        { type: "touchStart", touchPoints: [{ x: 97.5, y: 252 }] },
      ]));
      // Resize while the accepted touch is down. Its eventual release cannot click.
      sendToShare({ ...viewport, height: 400, viewportId: 2 });
      const replacement = await viewer.waitFor((message) => message.type === "frame" && message.viewportId === 2);
      sendToShare({ ...touch, phase: "end", frameRevision: fitted.frameRevision });
      sendToShare({ ...touch, frameRevision: replacement.frameRevision });
      sendToShare({ ...touch, phase: "end", frameRevision: replacement.frameRevision });
      await vi.waitFor(() => expect(touchCommands().map(({ params }) => params)).toEqual([
        { type: "touchStart", touchPoints: [{ x: 97.5, y: 252 }] },
        { type: "touchCancel", touchPoints: [] },
        { type: "touchStart", touchPoints: [{ x: 97.5, y: 300 }] },
        { type: "touchEnd", touchPoints: [] },
      ]));
    } else {
      await vi.waitFor(() =>
        expect(commands).toHaveBeenCalledWith(
          "Input.dispatchTouchEvent",
          { type: "touchStart", touchPoints: [{ x: 97.5, y: 562.5 }] },
          expect.objectContaining({ sessionId: "cdp-main" }),
        ),
      );
    }
  });

  it("holds cached frames when reconnecting with a changed phone viewport and an open keyboard", async () => {
    let unblockResize!: () => void;
    const resizeGate = new Promise<void>((resolve) => {
      unblockResize = resolve;
    });
    let holdResize = false;
    const fake = createFakeDriver(async () => {
      if (holdResize) await resizeGate;
    });
    const handle = {
      contextId: asOpaqueContextId("ctx"),
      pageId: asOpaquePageId("page"),
      docGen: asDocumentGeneration(1),
    };
    const probeFocus = vi.fn(async () => false);
    Object.assign(fake.driver, {
      listPages: async () => [{ handle }],
      listFrames: async () => [{ frameId: "main", isMainFrame: true }],
      probeFrameIsolatedWorld: probeFocus,
    });
    const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
    cleanups.push(() => gateway.close());
    const provider = createSquirewrightLiveShareProvider(fake.driver, { gateway });
    cleanups.push(async () => { await provider.stopShare(); });
    const share = await provider.startShare({ mode: "takeover", handle });
    const first = await openViewer(share.url, "w=390&h=750&dpr=1&m=1&kb=0");
    cleanups.push(() => first.ws.close());
    await first.waitFor((message) => message.type === "frame");
    fake.emitScreencastFrame("cdp-main", "PREVIOUS_VIEWPORT");
    await first.waitFor((message) => message.data === "PREVIOUS_VIEWPORT");
    await new Promise<void>((resolve) => {
      first.ws.once("close", resolve);
      first.ws.close();
    });

    holdResize = true;
    const streamUrl = new URL(first.streamUrl);
    streamUrl.search = "w=390&h=336&dpr=1&m=1&kb=1";
    const returning = await connectViewer(streamUrl, first.cookieHeader, first.origin);
    cleanups.push(() => returning.ws.close());
    try {
      await vi.waitFor(() => expect(fake.sentCdp).toContainEqual(expect.objectContaining({
        method: "Emulation.setDeviceMetricsOverride",
        params: expect.objectContaining({ width: 390, height: 336 }),
      })));
      expect(returning.messages.filter((message) => message.type === "frame")).toEqual([]);
    } finally {
      unblockResize();
    }
    expect(await returning.waitFor((message) => message.type === "frame")).toMatchObject({
      data: Buffer.from("fake-jpeg-bytes").toString("base64"),
      viewportId: 0,
    });
    expect(probeFocus).toHaveBeenCalledWith(handle, "main", expect.stringContaining("scrollIntoView"));

    // Reconciliation after late autofocus has to capture a frame even when the
    // cast stays quiet and the viewer sends no more input or viewport updates.
    const lateFocusFrame = Buffer.from("LATE_FOCUS_VISIBLE").toString("base64");
    let scrolled = false;
    probeFocus.mockImplementationOnce(async () => (scrolled = true));
    const send = fake.driver.client.send.bind(fake.driver.client);
    vi.spyOn(fake.driver.client, "send").mockImplementation((method, params, opts) =>
      method === "Page.captureScreenshot" && scrolled
        ? Promise.resolve({ data: lateFocusFrame }) as ReturnType<typeof send>
        : send(method, params, opts),
    );
    expect(await returning.waitFor((message) => message.data === lateFocusFrame)).toMatchObject({
      type: "frame",
      viewportId: 0,
    });
  });

  it("enforces single-use URL cookie swap, Origin check, single controller, and share.html paste/handback/handoff", async () => {
    const fake = createFakeDriver();
    const pageId = asOpaquePageId("p1");
    fake.setPageMeta(pageId, "cdp-main", "https://linear.app/login", "https://linear.app");
    const gateway = new ShareGateway({
      tunnelFactory: async (port) => ({
        url: `http://127.0.0.1:${port}`,
        close: async () => undefined,
      }),
    });
    cleanups.push(() => gateway.close());

    const provider = createSquirewrightLiveShareProvider(fake.driver, {
      gateway,
      handoffBaseUrl: "https://trustysquire.ai",
      disconnectGraceMs: 500,
    });
    cleanups.push(async () => {
      await provider.stopShare();
    });

    const started = await provider.startShare({
      handle: {
        contextId: asOpaqueContextId("c1"),
        pageId,
        docGen: asDocumentGeneration(1),
      },
      mode: "takeover",
    });

    // First GET succeeds and sets HttpOnly SameSite=Strict cookie.
    const viewer = await openViewer(started.url);
    cleanups.push(() => {
      viewer.ws.close();
    });
    expect(viewer.res.headers.get("set-cookie")).toContain("HttpOnly; SameSite=Strict");
    // share.html includes verified origin bar, handback button, direct paste toggle (no #paste-panel), and exempts Cmd/Ctrl+C/X/V.
    expect(viewer.html).toContain('id="origin-bar"');
    expect(viewer.html).toContain('id="handback"');
    expect(viewer.html).not.toContain('id="paste-panel"');
    expect(viewer.html).not.toContain('id="paste-input"');
    expect(viewer.html).toContain("navigator.clipboard?.readText");
    expect(viewer.html).toContain('["c", "v", "x"].includes(event.key.toLowerCase())');
    expect(viewer.html).toContain('data-handoff-base="https://trustysquire.ai"');
    expect(viewer.html).toContain('data-ws-state="connecting"');
    // Viewer must stay strictly offline/self-contained (no external http(s) asset URLs).
    const htmlWithoutHandoffBase = viewer.html.replace(/data-handoff-base="[^"]*"/, "");
    expect(htmlWithoutHandoffBase).not.toMatch(/https?:\/\//i);
    // Responsive mobile/desktop actions keep single non-duplicated DOM IDs.
    expect(viewer.html.match(/id="focus"/g)).toHaveLength(1);
    expect(viewer.html.match(/id="paste-toggle"/g)).toHaveLength(1);

    // Missing Origin and scheme-mismatched Origin upgrades are rejected 403.
    const missingOriginStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(viewer.streamUrl.toString(), {
        headers: { cookie: viewer.cookieHeader },
      });
      ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.once("open", () => {
        ws.close();
        resolve(101);
      });
    });
    expect(missingOriginStatus).toBe(403);

    const wrongSchemeOrigin = viewer.origin.replace(/^http:/, "https:");
    const wrongSchemeStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(viewer.streamUrl.toString(), {
        headers: { cookie: viewer.cookieHeader, origin: wrongSchemeOrigin },
      });
      ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.once("open", () => {
        ws.close();
        resolve(101);
      });
    });
    expect(wrongSchemeStatus).toBe(403);

    // Production provider without explicit handoffBaseUrl still bakes fixed default handoff origin.
    const defaultHandoffProvider = createSquirewrightLiveShareProvider(fake.driver, {
      gateway,
      disconnectGraceMs: 500,
    });
    cleanups.push(async () => {
      await defaultHandoffProvider.stopShare();
    });
    const startedDefault = await defaultHandoffProvider.startShare({
      handle: {
        contextId: asOpaqueContextId("c1"),
        pageId: asOpaquePageId("p-default-handoff"),
        docGen: asDocumentGeneration(1),
      },
      mode: "watch",
    });
    const defaultHtml = await (await fetch(startedDefault.url)).text();
    expect(defaultHtml).toContain('data-handoff-base="https://trustysquire.ai"');
    await defaultHandoffProvider.stopShare();

    // Replaying bare URL without cookie returns 410 Gone.
    const replay = await fetch(started.url);
    expect(replay.status).toBe(410);

    // Reloading WITH cookie succeeds (200).
    const reload = await fetch(started.url, { headers: { cookie: viewer.cookieHeader } });
    expect(reload.status).toBe(200);

    // WebSocket upgrade without cookie fails (401).
    const noCookieStatus = await new Promise<number>((resolve) => {
      const badWs = new WebSocket(viewer.streamUrl.toString(), {
        headers: { origin: viewer.origin },
      });
      badWs.once("unexpected-response", (_req, resp) => resolve(resp.statusCode ?? 0));
      badWs.once("error", () => undefined);
    });
    expect(noCookieStatus).toBe(401);

    // WebSocket upgrade with cross-site Origin fails (403).
    const badOriginStatus = await new Promise<number>((resolve) => {
      const badWs = new WebSocket(viewer.streamUrl.toString(), {
        headers: { cookie: viewer.cookieHeader, origin: "https://evil.example" },
      });
      badWs.once("unexpected-response", (_req, resp) => resolve(resp.statusCode ?? 0));
      badWs.once("error", () => undefined);
    });
    expect(badOriginStatus).toBe(403);

    // An ordinary share keeps streaming even when the viewer browses to the install path.
    fake.emitLifecycle({
      kind: "navigated",
      pageId,
      cdpSessionId: "cdp-main",
      url: "https://trustysquire.ai/install/channels",
      origin: "https://trustysquire.ai",
    });
    fake.emitScreencastFrame("cdp-main", "CHANNELS_FRAME");
    await viewer.waitFor((m) => m.type === "frame" && m.data === "CHANNELS_FRAME");
    expect(viewer.messages.some((m) => m.type === "handoff_pending")).toBe(false);

    // Zero-URL handoff message carries no URL field.
    viewer.messages.length = 0;
    expect(provider.sendHandoff()).toBe(true);
    const handoffMsg = await viewer.waitFor((m) => m.type === "handoff");
    expect(handoffMsg).toEqual({ type: "handoff" });
  });

  it("blanks every screencast and fallback frame when card mask activates mid-share", async () => {
    const fake = createFakeDriver();
    const pageId = asOpaquePageId("p-card");
    fake.setPageMeta(pageId, "cdp-main", "https://shop.example/checkout", "https://shop.example");
    const gateway = new ShareGateway({
      tunnelFactory: async (port) => ({
        url: `http://127.0.0.1:${port}`,
        close: async () => undefined,
      }),
    });
    cleanups.push(() => gateway.close());

    const provider = createSquirewrightLiveShareProvider(fake.driver, { gateway });
    cleanups.push(async () => {
      await provider.stopShare();
    });

    const started = await provider.startShare({
      handle: {
        contextId: asOpaqueContextId("c1"),
        pageId,
        docGen: asDocumentGeneration(1),
      },
      mode: "watch",
    });
    const viewer = await openViewer(started.url);
    cleanups.push(() => viewer.ws.close());

    // Normal frame arrives before card release.
    fake.emitScreencastFrame("cdp-main", "FRAME_BEFORE_CARD", 1);
    const f1 = await viewer.waitFor((m) => m.type === "frame" && m.data === "FRAME_BEFORE_CARD");
    expect(f1.data).toBe("FRAME_BEFORE_CARD");

    // Card mask activates MID-SHARE -> next frame is suppressed and `{type:"blank"}` is broadcast!
    viewer.messages.length = 0;
    fake.setCardMaskActive(true);
    fake.emitScreencastFrame("cdp-main", "SECRET_CARD_PIXELS", 2);
    const blankMsg = await viewer.waitFor((m) => m.type === "blank");
    expect(blankMsg).toEqual({ type: "blank" });
    expect(viewer.messages.some((m) => m.type === "frame" && m.data === "SECRET_CARD_PIXELS")).toBe(
      false,
    );
  });

  it("waits for atomic vault op before human claim, keeps 90s disconnect grace, and adopts session-owned popups", async () => {
    let resumeResize!: () => void;
    const resizing = new Promise<void>((resolve) => {
      resumeResize = resolve;
    });
    let finishClear!: () => void;
    const clearing = new Promise<void>((resolve) => {
      finishClear = resolve;
    });
    const fake = createFakeDriver(
      () => resizing,
      async (sid) => {
        if (sid === "cdp-opener") await clearing;
      },
    );
    const openerId = asOpaquePageId("p-opener");
    const popupId = asOpaquePageId("p-popup");
    const unownedId = asOpaquePageId("p-other");
    fake.setPageMeta(openerId, "cdp-opener", "https://app.example/login", "https://app.example");
    fake.setPageMeta(
      popupId,
      "cdp-popup",
      "https://accounts.google.com/o/oauth2",
      "https://accounts.google.com",
    );

    let releaseAtomic!: () => void;
    const atomicGate = new Promise<void>((resolve) => {
      releaseAtomic = resolve;
    });
    let handbacks = 0;

    const gateway = new ShareGateway({
      tunnelFactory: async (port) => ({
        url: `http://127.0.0.1:${port}`,
        close: async () => undefined,
      }),
    });
    cleanups.push(() => gateway.close());

    const provider = createSquirewrightLiveShareProvider(fake.driver, {
      gateway,
      disconnectGraceMs: 120,
      waitForAtomicOperation: () => atomicGate,
      onHandback: () => {
        handbacks += 1;
      },
    });
    cleanups.push(async () => {
      await provider.stopShare();
    });

    const started = await provider.startShare({
      handle: {
        contextId: asOpaqueContextId("c1"),
        pageId: openerId,
        docGen: asDocumentGeneration(1),
      },
      mode: "watch",
    });
    expect(started.control).toBe("agent");
    expect(provider.getControlState()).toBe("agent");

    const viewer = await openViewer(started.url, "w=390&h=844&dpr=3&m=1");
    cleanups.push(() => viewer.ws.close());
    await viewer.waitFor((m) => m.type === "frame");
    expect(fake.sentCdp.some((c) => c.method === "Emulation.setDeviceMetricsOverride")).toBe(false);

    const send = (message: Record<string, unknown>) => viewer.ws.send(JSON.stringify(message));
    send({ type: "nav", action: "forward" });
    send({ type: "nav", action: "reload" });
    // Viewer clicks while atomic vault op is in flight -> control stays "agent" until atomic op completes.
    viewer.ws.send(
      JSON.stringify({ type: "pointer", phase: "down", button: "left", x: 0.5, y: 0.5 }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(provider.getControlState()).toBe("agent");

    releaseAtomic();
    const claimed = await viewer.waitFor((m) => m.type === "control" && m.state === "human");
    expect(claimed).toEqual({ type: "control", state: "human" });
    expect(provider.getControlState()).toBe("human");

    expect(fake.sentCdp.some((c) => c.method === "Page.reload")).toBe(false);
    send({ type: "nav", action: "back" });
    send({ type: "nav", action: "forward" });
    const viewport = {
      type: "viewport",
      width: 390,
      height: 750,
      deviceScaleFactor: 2,
      mobile: true,
      keyboardOpen: false,
    };
    send({ ...viewport, width: "390" });
    send({ ...viewport, height: -1 });
    send({ ...viewport, deviceScaleFactor: null });
    send({ ...viewport, width: 1, height: 1e9, deviceScaleFactor: 5 });
    const sizes = () =>
      fake.sentCdp.filter((c) => c.method === "Emulation.setDeviceMetricsOverride");
    await vi.waitFor(() => expect(sizes()).toHaveLength(1));
    expect(sizes()[0]?.params).toMatchObject({ width: 320, height: 1440, deviceScaleFactor: 2 });
    expect(
      fake.sentCdp.filter((c) => c.method === "Page.navigateToHistoryEntry").map((c) => c.params),
    ).toEqual([{ entryId: 7 }]);
    send({ ...viewport, height: 600 });
    send({ ...viewport, height: 700 });
    send(viewport);
    send({ type: "pointer", phase: "move", x: 0.5, y: 0.5 });
    // Wait until the entire burst has reached the broker while the first resize is blocked.
    await new Promise<void>((resolve) => {
      viewer.ws.once("pong", () => resolve());
      viewer.ws.ping();
    });
    const preResizeAt = Date.now() / 1_000 - 1;
    fake.emitScreencastFrame("cdp-opener", "PRE_RESIZE_FRAME", 2, preResizeAt);
    resumeResize();
    await vi.waitFor(() =>
      expect(fake.sentCdp).toContainEqual(
        expect.objectContaining({
          method: "Input.dispatchMouseEvent",
          params: expect.objectContaining({ x: 195, y: 375 }),
        }),
      ),
    );
    expect(sizes()).toHaveLength(2);
    const captures = () => fake.sentCdp.filter((c) => c.method === "Page.captureScreenshot").length;
    const beforeFreshFrame = captures();
    fake.emitScreencastFrame("cdp-opener", "LATE_PRE_RESIZE_FRAME", 3, preResizeAt);
    expect(captures()).toBe(beforeFreshFrame);
    fake.emitScreencastFrame("cdp-opener", "FRESH_FRAME", 4, Date.now() / 1_000);
    await vi.waitFor(() => expect(captures()).toBe(beforeFreshFrame + 1), { timeout: 250 });
    await viewer.waitFor((m) => m.type === "frame");
    expect(viewer.messages.some((m) => m.data === "FRESH_FRAME")).toBe(false);
    expect(viewer.messages.some((m) => String(m.data).includes("PRE_RESIZE_FRAME"))).toBe(false);
    expect(fake.sentCdp).toContainEqual(
      expect.objectContaining({
        method: "Page.startScreencast",
        params: expect.objectContaining({ maxWidth: 780, maxHeight: 1500 }),
      }),
    );

    // Unowned sibling tab is ignored; session-owned OAuth popup is adopted and returned on close.
    viewer.messages.length = 0;
    fake.emitLifecycle({
      kind: "created",
      pageId: unownedId,
      openerPageId: null,
      cdpSessionId: "cdp-other",
      url: "https://sibling.example",
      origin: "https://sibling.example",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(
      viewer.messages.some(
        (m) => m.type === "navigation" && m.origin === "https://sibling.example",
      ),
    ).toBe(false);

    fake.emitLifecycle({
      kind: "created",
      pageId: popupId,
      openerPageId: openerId,
      cdpSessionId: "cdp-popup",
      url: "https://accounts.google.com/o/oauth2",
      origin: "https://accounts.google.com",
    });
    const popupNav = await viewer.waitFor(
      (m) => m.type === "navigation" && m.origin === "https://accounts.google.com",
    );
    expect(popupNav.origin).toBe("https://accounts.google.com");
    expect(sizes().at(-1)).toMatchObject({
      sessionId: "cdp-popup",
      params: { width: 390, height: 750, mobile: true },
    });
    await vi.waitFor(
      () => expect(fake.sentCdp).toContainEqual(expect.objectContaining({
        method: "Page.captureScreenshot",
        sessionId: "cdp-popup",
      })),
      { timeout: 250 },
    );

    fake.emitLifecycle({
      kind: "closed",
      pageId: popupId,
      openerPageId: openerId,
      cdpSessionId: "cdp-popup",
    });
    const backNav = await viewer.waitFor(
      (m) => m.type === "navigation" && m.origin === "https://app.example",
    );
    expect(backNav.origin).toBe("https://app.example");

    // Disconnect grace: closing WS does NOT immediately hand back control!
    viewer.ws.close();
    await new Promise((r) => setTimeout(r, 40));
    expect(provider.getControlState()).toBe("human");
    expect(handbacks).toBe(0);

    // After grace expires without reconnect, control returns to "agent" and triggers handback.
    await vi.waitFor(() =>
      expect(fake.sentCdp).toContainEqual({
        method: "Emulation.clearDeviceMetricsOverride",
        sessionId: "cdp-opener",
      }),
    );
    const beforeReconnect = sizes().length;
    const reconnect = new WebSocket(viewer.streamUrl.toString(), {
      headers: { cookie: viewer.cookieHeader, origin: viewer.origin },
    });
    cleanups.push(() => reconnect.close());
    await new Promise<void>((resolve, reject) => {
      reconnect.once("open", resolve);
      reconnect.once("error", reject);
    });
    reconnect.send(JSON.stringify({ ...viewport, height: 336, keyboardOpen: true }));
    await new Promise<void>((resolve) => {
      reconnect.once("pong", () => resolve());
      reconnect.ping();
    });
    // A popup adopted while the reconnect is waiting must not inherit mobile emulation.
    fake.emitLifecycle({
      kind: "created",
      pageId: asOpaquePageId("p-late-popup"),
      openerPageId: openerId,
      cdpSessionId: "cdp-late-popup",
      url: "https://app.example/late",
      origin: "https://app.example",
    });
    await vi.waitFor(() =>
      expect(
        fake.sentCdp.some(
          (c) => c.method === "Page.startScreencast" && c.sessionId === "cdp-late-popup",
        ),
      ).toBe(true),
    );
    finishClear();
    await vi.waitFor(() => expect(provider.getControlState()).toBe("agent"));
    expect(sizes()).toHaveLength(beforeReconnect);
    expect(handbacks).toBe(1);
    expect(
      fake.sentCdp
        .filter((c) => c.method === "Emulation.clearDeviceMetricsOverride")
        .map((c) => c.sessionId),
    ).toEqual(["cdp-popup", "cdp-opener"]);
  });

  it("persists and restores encrypted session-only cookies, rejects tampering, and enforces 30s flush hold", () => {
    const dir = mkdtempSync(join(tmpdir(), "squire-cookie-journal-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const cookies: CdpCookie[] = [
      {
        name: "SID_SESSION",
        value: "ephemeral-sso-secret",
        domain: ".bank.example",
        path: "/",
        httpOnly: true,
        secure: true,
        session: true,
        sameSite: "Lax",
      },
      {
        name: "PERSISTENT_PREF",
        value: "owned-by-chrome-sqlite",
        domain: ".bank.example",
        path: "/",
        httpOnly: false,
        secure: true,
        session: false,
        expires: Math.floor(Date.now() / 1000) + 86_400,
        sameSite: "Lax",
      },
    ];
    saveCookieJournal(dir, cookies);
    expect(statSync(join(dir, ".squire-cookie-journal.key")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, ".squire-cookie-journal.enc")).mode & 0o777).toBe(0o600);

    // Only session-only cookies are persisted/replayed; persistent cookies remain owned by Chrome.
    const loaded = loadCookieJournal(dir);
    expect(loaded).not.toBeNull();
    expect(loaded!.cookies).toEqual([cookies[0]]);

    // Replacing with an empty snapshot overwrites previously journaled session cookies (logout safety).
    saveCookieJournal(dir, []);
    const afterLogout = loadCookieJournal(dir);
    expect(afterLogout).not.toBeNull();
    expect(afterLogout!.cookies).toEqual([]);

    // Tampered ciphertext fails closed cleanly (returns null).
    writeFileSync(
      join(dir, ".squire-cookie-journal.enc"),
      Buffer.from("corrupted-bytes-123456789012345678901234567890"),
    );
    expect(loadCookieJournal(dir)).toBeNull();

    // 30-second flush hold tracker extends graceful quit timeout AND writes on-disk hold marker.
    let nowMs = 1_000_000;
    const hold = new CookieFlushHoldTracker({ now: () => nowMs });
    expect(hold.isHoldActive(dir)).toBe(false);
    expect(hold.effectiveGracefulQuitTimeoutMs(3_000, dir)).toBe(3_000);
    hold.markHandback(dir);
    expect(hold.isHoldActive(dir)).toBe(true);
    expect(hold.effectiveGracefulQuitTimeoutMs(3_000, dir)).toBe(30_000);
    expect(readCookieFlushHoldRemainingMs(dir, nowMs)).toBe(30_000);
    nowMs += 31_000;
    expect(hold.isHoldActive(dir)).toBe(false);
    expect(hold.effectiveGracefulQuitTimeoutMs(3_000, dir)).toBe(3_000);
    expect(readCookieFlushHoldRemainingMs(dir, nowMs)).toBe(0);
  });

  it("coalesces concurrent takeovers per (profile, registrableOrigin) and tears down idle quick tunnels", async () => {
    expect(deriveRegistrableOrigin("https://accounts.google.com/signin")).toBe("google.com");
    expect(deriveRegistrableOrigin("https://mail.google.com/mail")).toBe("google.com");
    expect(deriveRegistrableOrigin("https://login.shop.co.uk/auth")).toBe("shop.co.uk");
    expect(deriveRegistrableOrigin("https://foo.github.io/app")).toBe("foo.github.io");
    expect(deriveRegistrableOrigin("https://bar.github.io/app")).toBe("bar.github.io");

    const api: TakeoverApiAdapter = {
      notifyHumanTakeover: vi.fn(async () => ({
        sent: true,
        deduped: false,
        attempt_id: "att_123456789012",
        relay_url: "https://trustysquire.ai/t/att_123456789012",
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        delivery: { channel: "telegram" as const, status: "sent" as const },
      })),
      updateTakeoverUpstream: vi.fn(async () => undefined),
      revokeTakeover: vi.fn(async () => undefined),
    };

    // Concurrent acquireOrCoalesce reserves BEFORE starting a second share!
    const coordinator = new BrokerTakeoverCoordinator();
    const startShareSpy = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 25));
      return {
        url: "https://t1.trycloudflare.com/s/11111111111111111111/",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        control: "human" as const,
      };
    });
    const [first, second] = await Promise.all([
      coordinator.acquireOrCoalesce({
        accountId: "acct-1",
        profileId: "/profiles/work",
        sessionId: "sess-1",
        realOrigin: "https://accounts.google.com",
        service: "Google",
        notifyChannel: "auto",
        api,
        startShare: startShareSpy,
      }),
      coordinator.acquireOrCoalesce({
        accountId: "acct-1",
        profileId: "/profiles/work",
        sessionId: "sess-2",
        realOrigin: "https://mail.google.com",
        service: "Google",
        notifyChannel: "auto",
        api,
        startShare: startShareSpy,
      }),
    ]);

    expect(first.coalesced).toBe(false);
    expect(second.coalesced).toBe(true);
    expect(second.attemptId).toBe(first.attemptId);
    expect(startShareSpy).toHaveBeenCalledTimes(1);
    expect(api.notifyHumanTakeover).toHaveBeenCalledTimes(1);

    // Different account or different profile does NOT coalesce onto acct-1's work profile.
    const otherProfile = await coordinator.acquireOrCoalesce({
      accountId: "acct-1",
      profileId: "/profiles/personal",
      sessionId: "sess-3",
      realOrigin: "https://accounts.google.com",
      service: "Google",
      notifyChannel: "auto",
      api,
      startShare: startShareSpy,
    });
    expect(otherProfile.coalesced).toBe(false);
    expect(startShareSpy).toHaveBeenCalledTimes(2);

    let waiterWoke = false;
    const waiting = second.waitForCompletion().then(() => {
      waiterWoke = true;
    });
    await coordinator.completeForSession("sess-1", { revoke: true });
    await waiting;
    expect(waiterWoke).toBe(true);
    expect(api.revokeTakeover).toHaveBeenCalledWith(
      "att_123456789012",
      "sess-1",
      expect.any(AbortSignal),
    );

    // Local-only ShareGateway starts zero external tunnels.
    const localGateway = new ShareGateway({
      env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" },
    });
    cleanups.push(() => localGateway.close());
    const reg = await localGateway.registerShare({
      token: "localtoken1234567890",
      html: "<html></html>",
      onViewerConnected: () => undefined,
    });
    expect(reg.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/s\/localtoken1234567890\/$/);
    reg.unregister();
  });

  it("enforces fail-fast human_control_active, paused observe/screenshot, and vault-fill refusal in ReplBrokerBridge", async () => {
    const authority = new BrokerAuthority();
    const principal = { agentId: "agent-phase1", clientId: "client-phase1" };
    const ctxId = asOpaqueContextId("ctx-p1");
    const pageId = asOpaquePageId("page-p1");
    const docGen = asDocumentGeneration(1);
    const pageInfo = {
      handle: { contextId: ctxId, pageId, docGen },
      url: "https://app.example/login",
      origin: "https://app.example",
      title: "Login",
    };

    const fakeDriver: Partial<ReplDriverBackend> = {
      listPages: async () => [pageInfo],
      currentPage: async () => pageInfo,
      observe: vi.fn(async () => ({ text: "SHOULD_NEVER_BE_CALLED" }) as never),
      screenshot: vi.fn(async () => "BASE64_SHOULD_NEVER_BE_CALLED"),
      click: vi.fn(async () => undefined as never),
      listFrames: async () => [],
    };
    const fakeVault: ReplVaultProvider = {
      list: async () => [],
      cards: async () => [],
      resolveLoginSecret: vi.fn(async () => ({ username: "u", password: "p" })),
      resolveOtpSecret: vi.fn(async () => null),
      resolveCardSecret: vi.fn(async () => null),
      requestApproval: vi.fn(async () => ({ approved: false as const, pending: false as const })),
      capture: vi.fn(async () => ({ entryId: "e1", stored: true as const })),
    };

    const sessionId = await authority.open(principal, async () => ({
      targetId: "target-p1",
      invoke: async () => ({ ok: true }),
      close: async () => true,
      orphan: async () => undefined,
    }));

    let shareLive = false;
    let controlState: "agent" | "human" | null = null;
    const bridge = new ReplBrokerBridge({
      authority,
      sessionId,
      principal,
      driver: fakeDriver as ReplDriverBackend,
      vault: fakeVault,
      liveShare: {
        startShare: async ({ mode }) => {
          shareLive = true;
          controlState = mode === "watch" ? "agent" : "human";
          return {
            url: "https://relay.example/s/ticket1234567890abcd/",
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            control: controlState,
          };
        },
        stopShare: async () => {
          shareLive = false;
          controlState = null;
          return { stopped: true };
        },
        isShareLive: () => shareLive,
        getControlState: () => controlState,
      },
    });
    cleanups.push(() => {
      bridge.close("test_done");
    });

    // 1. Start takeover share (`control: "human"`).
    const startTakeover = await bridge.dispatch("c1", "page.share", {
      contextId: ctxId,
      pageId,
      mode: "takeover",
      reason: "Enter 2FA code",
    });
    expect(startTakeover.ok).toBe(true);

    // Observe and screenshot pause without touching DOM/pixels.
    const obs = await bridge.dispatch("c2", "page.observe", { contextId: ctxId, pageId });
    expect(obs.ok).toBe(true);
    expect(obs.result).toEqual({ status: "human_control", control: "human" });
    expect(fakeDriver.observe).not.toHaveBeenCalled();

    const shot = await bridge.dispatch("c3", "page.screenshot", { contextId: ctxId, pageId });
    expect(shot.ok).toBe(true);
    expect(shot.result).toEqual({ status: "human_control", control: "human" });
    expect(fakeDriver.screenshot).not.toHaveBeenCalled();

    // Mutating page.click fails fast with human_control_active.
    const clickRes = await bridge.dispatch("c4", "page.click", {
      contextId: ctxId,
      pageId,
      target: { kind: "selector", selector: "#btn" },
    });
    expect(clickRes.ok).toBe(false);
    expect(clickRes.error?.code).toBe("human_control_active");
    expect(fakeDriver.click).not.toHaveBeenCalled();

    // vault.login and vault.pay both refuse while human holds control.
    const loginWhileHuman = await bridge.dispatch("c5", "vault.login", {
      contextId: ctxId,
      pageId,
      docGen: 1,
      credentialId: "cred-1",
      topOrigin: "https://app.example",
      fields: { passwordTarget: { kind: "selector", selector: "#pw" } },
    });
    expect(loginWhileHuman.ok).toBe(false);
    expect(loginWhileHuman.error?.code).toBe("human_control_active");

    const payWhileHuman = await bridge.dispatch("c6", "vault.pay", {
      contextId: ctxId,
      pageId,
      docGen: 1,
      cardId: "card-1",
      approvalId: "appr-1",
      submitIntentId: "intent-1",
      topOrigin: "https://app.example",
      fields: {},
    });
    expect(payWhileHuman.ok).toBe(false);
    expect(payWhileHuman.error?.code).toBe("human_control_active");

    // 2. Switch to watch-only share (`control: "agent"`): vault.login STILL refuses (`share_active_refused`).
    await bridge.dispatch("c7", "page.stopShare", {});
    await bridge.dispatch("c8", "page.share", {
      contextId: ctxId,
      pageId,
      mode: "watch",
    });
    const loginWhileWatch = await bridge.dispatch("c9", "vault.login", {
      contextId: ctxId,
      pageId,
      docGen: 1,
      credentialId: "cred-1",
      topOrigin: "https://app.example",
      fields: { passwordTarget: { kind: "selector", selector: "#pw" } },
    });
    expect(loginWhileWatch.ok).toBe(false);
    expect(loginWhileWatch.error?.code).toBe("share_active_refused");
  });

  it("binds named tunnels to TS_LOGIN_LOCAL_PORT and recovers dead quick tunnels in place without revoking unredeemed attempts", async () => {
    // 1. Simultaneous first shares on a fresh named-tunnel ShareGateway share one
    //    listener startup (no EADDRINUSE) and both viewer URLs work through the ingress.
    const configuredPort = await findFreeLoginPort();
    const namedGateway = new ShareGateway({
      env: {
        TS_LOGIN_PUBLIC_HOSTNAME: "squire-share.example.test",
        TS_LOGIN_LOCAL_PORT: String(configuredPort),
      },
    });
    cleanups.push(() => namedGateway.close());
    const [namedRegA, namedRegB] = await Promise.all([
      namedGateway.registerShare({
        token: "namedtokenA_1234567890",
        html: "<html><body>named-A-ok</body></html>",
        onViewerConnected: (ws) => ws.send(JSON.stringify({ type: "hello", id: "A" })),
      }),
      namedGateway.registerShare({
        token: "namedtokenB_1234567890",
        html: "<html><body>named-B-ok</body></html>",
        onViewerConnected: (ws) => ws.send(JSON.stringify({ type: "hello", id: "B" })),
      }),
    ]);
    expect(namedGateway.listeningPort()).toBe(configuredPort);
    expect(namedRegA.url).toBe("https://squire-share.example.test/s/namedtokenA_1234567890/");
    expect(namedRegB.url).toBe("https://squire-share.example.test/s/namedtokenB_1234567890/");
    for (const [token, expectedBody] of [
      ["namedtokenA_1234567890", "named-A-ok"],
      ["namedtokenB_1234567890", "named-B-ok"],
    ] as const) {
      const directRes = await fetch(`http://127.0.0.1:${configuredPort}/s/${token}/`);
      expect(directRes.status).toBe(200);
      expect(await directRes.text()).toContain(expectedBody);
      const cookie = (directRes.headers.get("set-cookie") ?? "").split(";")[0]!;
      const ws = new WebSocket(`ws://127.0.0.1:${configuredPort}/s/${token}/stream`, {
        headers: {
          cookie,
          origin: "https://squire-share.example.test",
          "x-forwarded-host": "squire-share.example.test",
          "x-forwarded-proto": "https",
        },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      ws.close();
    }
    namedRegA.unregister();
    namedRegB.unregister();

    // 2. Quick tunnel death recovers in place, rotates the unredeemed ticket URL, and fires onTunnelRecovered (NOT onTunnelDied).
    let tunnelAlive = true;
    let launchCount = 0;
    const recoveryGateway = new ShareGateway({
      tunnelFactory: async (port) => {
        launchCount += 1;
        const currentLaunch = launchCount;
        return {
          url: `http://127.0.0.1:${port}`,
          alive: () => (currentLaunch === 1 ? tunnelAlive : true),
          close: async () => undefined,
        };
      },
    });
    cleanups.push(() => recoveryGateway.close());

    const fake = createFakeDriver();
    const pageId = asOpaquePageId("p-rec");
    fake.setPageMeta(pageId, "cdp-rec", "https://app.example/auth", "https://app.example");
    const recoveredUrls: string[] = [];
    let diedCount = 0;
    const provider = createSquirewrightLiveShareProvider(fake.driver, {
      gateway: recoveryGateway,
      onTunnelRecovered: (newUrl) => recoveredUrls.push(newUrl),
      onTunnelDied: () => {
        diedCount += 1;
      },
    });
    cleanups.push(async () => {
      await provider.stopShare();
    });
    const started = await provider.startShare({
      handle: {
        contextId: asOpaqueContextId("c-rec"),
        pageId,
        docGen: asDocumentGeneration(1),
      },
    });

    // Kill the first tunnel before the viewer redeems; watchdog recovers automatically.
    tunnelAlive = false;
    await vi.waitFor(() => expect(recoveredUrls).toHaveLength(1), { timeout: 2_000 });
    expect(diedCount).toBe(0);
    expect(launchCount).toBe(2);
    expect(recoveredUrls[0]).not.toBe(started.url);
    expect(provider.isShareLive?.()).toBe(true);
    // The recovered ticket URL opens cleanly while the dead token returns 404.
    expect((await fetch(started.url)).status).toBe(404);
    expect((await fetch(recoveredUrls[0]!)).status).toBe(200);

    // 3. When tunnel recovery returns an already-dead tunnel (`alive() === false`),
    //    ShareGateway rejects it and notifies `onTunnelDied` instead of looping.
    let deadLoopAlive = true;
    const deadLoopGateway = new ShareGateway({
      tunnelFactory: async (port) => ({
        url: `http://127.0.0.1:${port}`,
        alive: () => deadLoopAlive,
        close: async () => undefined,
      }),
    });
    cleanups.push(() => deadLoopGateway.close());
    let deadLoopDied = 0;
    const deadLoopProvider = createSquirewrightLiveShareProvider(fake.driver, {
      gateway: deadLoopGateway,
      onTunnelDied: () => {
        deadLoopDied += 1;
      },
    });
    cleanups.push(async () => {
      await deadLoopProvider.stopShare();
    });
    await deadLoopProvider.startShare({
      handle: {
        contextId: asOpaqueContextId("c-rec"),
        pageId,
        docGen: asDocumentGeneration(1),
      },
    });
    deadLoopAlive = false;
    await vi.waitFor(() => expect(deadLoopDied).toBe(1), { timeout: 2_000 });
    expect(deadLoopProvider.isShareLive?.()).toBe(false);
  });

  it("discards queued input from a replaced socket, drops stale popup fallback frames, and follows the popup opener chain", async () => {
    const fake = createFakeDriver();
    const rootPageId = asOpaquePageId("p-root");
    const popup1Id = asOpaquePageId("p-sib-1");
    const popup2Id = asOpaquePageId("p-sib-2");
    fake.setPageMeta(rootPageId, "cdp-root", "https://root.example/", "https://root.example");
    fake.setPageMeta(popup1Id, "cdp-sib-1", "https://sib1.example/", "https://sib1.example");
    fake.setPageMeta(popup2Id, "cdp-sib-2", "https://sib2.example/", "https://sib2.example");

    // Control fallback capture resolution so we can adopt popup1 while root's capture is in flight.
    let resolveSlowShot!: (v: { data: string }) => void;
    let slowShotPending = false;
    const origSend = fake.driver.client.send.bind(fake.driver.client);
    (fake.driver.client as unknown as { send: typeof origSend }).send = (async (
      method: string,
      params?: Record<string, unknown>,
      opts?: { sessionId?: string },
    ) => {
      if (
        method === "Page.captureScreenshot" &&
        opts?.sessionId === "cdp-root" &&
        !slowShotPending
      ) {
        slowShotPending = true;
        return await new Promise<{ data: string }>((resolve) => {
          resolveSlowShot = resolve;
        });
      }
      return await origSend(method, params, opts);
    }) as typeof origSend;

    const gateway = new ShareGateway({
      tunnelFactory: async (port) => ({
        url: `http://127.0.0.1:${port}`,
        close: async () => undefined,
      }),
    });
    cleanups.push(() => gateway.close());

    let releaseAtomic!: () => void;
    const atomicGate = new Promise<void>((resolve) => {
      releaseAtomic = resolve;
    });
    let gateUsed = false;

    const provider = createSquirewrightLiveShareProvider(fake.driver, {
      gateway,
      disconnectGraceMs: 500,
      waitForAtomicOperation: async () => {
        if (!gateUsed) {
          gateUsed = true;
          await atomicGate;
        }
      },
    });
    cleanups.push(async () => {
      await provider.stopShare();
    });

    const started = await provider.startShare({
      handle: {
        contextId: asOpaqueContextId("c1"),
        pageId: rootPageId,
        docGen: asDocumentGeneration(1),
      },
      mode: "watch",
    });

    const viewer1 = await openViewer(started.url);
    cleanups.push(() => viewer1.ws.close());
    await viewer1.waitFor((m) => m.type === "navigation");

    // 1. Stale fallback frame started on root resolves AFTER popup1 is adopted -> must be discarded!
    await vi.waitFor(() => expect(slowShotPending).toBe(true), { timeout: 1_000 });
    fake.emitLifecycle({
      kind: "created",
      pageId: popup1Id,
      cdpSessionId: "cdp-sib-1",
      openerPageId: rootPageId,
      url: "https://sib1.example/oauth",
      origin: "https://sib1.example",
    });
    await viewer1.waitFor((m) => m.type === "navigation" && m.origin === "https://sib1.example");
    const staleFrameMarker = Buffer.from("STALE_ROOT_PIXELS").toString("base64");
    resolveSlowShot({ data: staleFrameMarker });
    await new Promise((r) => setTimeout(r, 30));
    expect(viewer1.messages.some((m) => m.type === "frame" && m.data === staleFrameMarker)).toBe(
      false,
    );

    // 2. Root opens a second sibling popup2; closing popup2 must return to root (its actual opener), NOT sibling popup1!
    fake.emitLifecycle({
      kind: "created",
      pageId: popup2Id,
      cdpSessionId: "cdp-sib-2",
      openerPageId: rootPageId,
      url: "https://sib2.example/oauth",
      origin: "https://sib2.example",
    });
    await viewer1.waitFor((m) => m.type === "navigation" && m.origin === "https://sib2.example");
    fake.emitLifecycle({
      kind: "closed",
      pageId: popup2Id,
      cdpSessionId: "cdp-sib-2",
      openerPageId: rootPageId,
    });
    const returnedNav = await viewer1.waitFor(
      (m) => m.type === "navigation" && m.origin === "https://root.example",
    );
    expect(returnedNav.origin).toBe("https://root.example");

    // 3. Queued input from a replaced socket is discarded when a reconnect replaces it.
    viewer1.ws.send(JSON.stringify({ type: "text", text: "STALE_SOCKET_INPUT" }));
    await new Promise((r) => setTimeout(r, 20));
    const viewer2 = new WebSocket(viewer1.streamUrl.toString(), {
      headers: { cookie: viewer1.cookieHeader, origin: viewer1.origin },
    });
    cleanups.push(() => viewer2.close());
    await new Promise<void>((resolve, reject) => {
      viewer2.once("open", () => resolve());
      viewer2.once("error", reject);
    });
    releaseAtomic();
    await new Promise((r) => setTimeout(r, 40));
    expect(
      fake.sentCdp.some(
        (c) =>
          (c.method === "Input.dispatchKeyEvent" || c.method === "Input.insertText") &&
          String(c.params?.text ?? "").length > 0,
      ),
    ).toBe(false);
  });

  it("blocks page.answerDialog and vault.verifyEmail during human control and fences in-flight observe/screenshot against a human claim", async () => {
    const authority = new BrokerAuthority();
    const principal = { agentId: "agent-fence", clientId: "client-fence" };
    const ctxId = asOpaqueContextId("ctx-f");
    const pageId = asOpaquePageId("page-f");
    const docGen = asDocumentGeneration(1);
    const pageInfo = {
      handle: { contextId: ctxId, pageId, docGen },
      url: "https://app.example/login",
      origin: "https://app.example",
      title: "Login",
    };

    let resolveObserve!: (v: unknown) => void;
    let resolveScreenshot!: (v: string) => void;
    const answerPendingDialog = vi.fn(async () => ({ answered: true }));
    const navigate = vi.fn(async () => undefined);

    const fakeDriver: Partial<ReplDriverBackend> = {
      listPages: async () => [pageInfo],
      currentPage: async () => pageInfo,
      observe: vi.fn(
        async () =>
          (await new Promise<unknown>((resolve) => {
            resolveObserve = resolve;
          })) as never,
      ),
      screenshot: vi.fn(
        async () =>
          await new Promise<string>((resolve) => {
            resolveScreenshot = resolve;
          }),
      ),
      answerPendingDialog: answerPendingDialog as never,
      navigate: navigate as never,
      listFrames: async () => [],
    };
    const fakeVault: ReplVaultProvider = {
      list: async () => [],
      cards: async () => [],
      resolveLoginSecret: async () => null,
      resolveOtpSecret: async () => null,
      resolveCardSecret: async () => null,
    };

    const sessionId = await authority.open(principal, async () => ({
      targetId: "target-f",
      invoke: async () => ({ ok: true }),
      close: async () => true,
      orphan: async () => undefined,
    }));

    let shareLive = false;
    let controlState: "agent" | "human" | null = null;
    const bridge = new ReplBrokerBridge({
      authority,
      sessionId,
      principal,
      driver: fakeDriver as ReplDriverBackend,
      vault: fakeVault,
      gmail: {
        contextId: ctxId,
        read: async () =>
          ({ status: "available", value: "https://app.example/verify?t=abc" }) as never,
      },
      liveShare: {
        startShare: async ({ mode }) => {
          shareLive = true;
          controlState = mode === "watch" ? "agent" : "human";
          return {
            url: "https://relay.example/s/ticket1234567890abcd/",
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            control: controlState,
          };
        },
        stopShare: async () => {
          shareLive = false;
          controlState = null;
          return { stopped: true };
        },
        isShareLive: () => shareLive,
        getControlState: () => controlState,
      },
    });
    cleanups.push(() => {
      bridge.close("test_done");
    });

    // Start in watch mode (`control: "agent"`), launch in-flight observe & screenshot,
    // then human claims control before they finish -> both must discard results and return human_control!
    await bridge.dispatch("sh-w", "page.share", { contextId: ctxId, pageId, mode: "watch" });
    const inFlightObs = bridge.dispatch("obs-1", "page.observe", { contextId: ctxId, pageId });
    const inFlightShot = bridge.dispatch("shot-1", "page.screenshot", { contextId: ctxId, pageId });
    await vi.waitFor(() => {
      expect(typeof resolveObserve).toBe("function");
      expect(typeof resolveScreenshot).toBe("function");
    });
    controlState = "human";
    bridge.noteHumanControlChanged("human");
    resolveObserve({ text: "SECRET_OTP_123456" });
    resolveScreenshot("RAW_PIXELS_BASE64");

    const obsRes = await inFlightObs;
    const shotRes = await inFlightShot;
    expect(obsRes.ok).toBe(true);
    expect(obsRes.result).toEqual({ status: "human_control", control: "human" });
    expect(shotRes.ok).toBe(true);
    expect(shotRes.result).toEqual({ status: "human_control", control: "human" });

    // page.answerDialog and vault.verifyEmail are both refused during human control!
    const dialogRes = await bridge.dispatch("dlg-1", "page.answerDialog", {
      contextId: ctxId,
      pageId,
      action: "accept",
    });
    expect(dialogRes.ok).toBe(false);
    expect(dialogRes.error?.code).toBe("human_control_active");
    expect(answerPendingDialog).not.toHaveBeenCalled();

    const verifyRes = await bridge.dispatch("ver-1", "vault.verifyEmail", {
      contextId: ctxId,
      pageId,
      docGen: 1,
      topOrigin: "https://app.example",
    });
    expect(verifyRes.ok).toBe(false);
    expect(verifyRes.error?.code).toBe("human_control_active");
    expect(navigate).not.toHaveBeenCalled();
  });

  it("upgrades notify:none shares when a later coalesced caller requests notification, supports cancellable waitForHandback, gates popup frames until navigation is sent, ends stream when opener chain has no ancestor, and enforces flush hold on Linux scope crash recovery", async () => {
    // 1. Coalescing upgrade from notify:"none" -> notified, plus cancellable waitForCompletion.
    const api: TakeoverApiAdapter = {
      notifyHumanTakeover: vi.fn(async () => ({
        sent: true,
        deduped: false,
        attempt_id: "att_upgrade_123456",
        relay_url: "https://trustysquire.ai/t/att_upgrade_123456",
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        delivery: { channel: "telegram" as const, status: "sent" as const },
      })),
      updateTakeoverUpstream: vi.fn(async () => undefined),
      revokeTakeover: vi.fn(async () => undefined),
    };
    const coordinator = new BrokerTakeoverCoordinator();
    const startShareSpy = vi.fn(async () => ({
      url: "https://t1.trycloudflare.com/s/11111111111111111111/",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      control: "human" as const,
    }));
    const silent = await coordinator.acquireOrCoalesce({
      accountId: "acct-up",
      profileId: "/profiles/durable",
      sessionId: "sess-silent",
      realOrigin: "https://accounts.google.com",
      service: "Google",
      notifyChannel: "none",
      api,
      startShare: startShareSpy,
    });
    expect(silent.sent).toBe(false);
    expect(silent.attemptId).toBeUndefined();
    expect(api.notifyHumanTakeover).toHaveBeenCalledTimes(0);

    // Later caller on the same key requests notify:"auto" -> MUST upgrade once and deliver notification!
    const [upgradedA, upgradedB] = await Promise.all([
      coordinator.acquireOrCoalesce({
        accountId: "acct-up",
        profileId: "/profiles/durable",
        sessionId: "sess-notify-a",
        realOrigin: "https://mail.google.com",
        service: "Google",
        notifyChannel: "auto",
        api,
        startShare: startShareSpy,
      }),
      coordinator.acquireOrCoalesce({
        accountId: "acct-up",
        profileId: "/profiles/durable",
        sessionId: "sess-notify-b",
        realOrigin: "https://drive.google.com",
        service: "Google",
        notifyChannel: "auto",
        api,
        startShare: startShareSpy,
      }),
    ]);
    expect(startShareSpy).toHaveBeenCalledTimes(1);
    expect(api.notifyHumanTakeover).toHaveBeenCalledTimes(1);
    expect(upgradedA.attemptId).toBe("att_upgrade_123456");
    expect(upgradedB.attemptId).toBe("att_upgrade_123456");
    expect(upgradedA.sent || upgradedB.sent).toBe(true);

    // Cancellable waitForCompletion rejects cleanly on AbortSignal without blocking handback.
    const cancelCtl = new AbortController();
    const waitPromise = upgradedA.waitForCompletion(cancelCtl.signal);
    cancelCtl.abort(new Error("caller_cancelled"));
    await expect(waitPromise).rejects.toThrow("caller_cancelled");

    // Another waiter still wakes on owner handback.
    let woke = false;
    const liveWait = upgradedB.waitForCompletion().then(() => {
      woke = true;
    });
    await coordinator.completeForSession("sess-silent", { revoke: true });
    await liveWait;
    expect(woke).toBe(true);
    expect(api.revokeTakeover).toHaveBeenCalledWith(
      "att_upgrade_123456",
      "sess-silent",
      expect.any(AbortSignal),
    );

    // 1b. ReplBrokerBridge passes isolatedContextId for browser.newContext pages and supports
    //     cancellable `page.share({ waitForHandback: true })` via AbortSignal.
    const isoAuthority = new BrokerAuthority();
    const isoPrincipal = { agentId: "agent-iso", clientId: "client-iso" };
    const defaultCtxId = asOpaqueContextId("ctx-default");
    const defaultPageId = asOpaquePageId("page-default");
    const isoCtxId = asOpaqueContextId("ctx-iso");
    const isoPageId = asOpaquePageId("page-iso");
    const defaultPageInfo = {
      handle: { contextId: defaultCtxId, pageId: defaultPageId, docGen: asDocumentGeneration(1) },
      url: "https://accounts.google.com/",
      origin: "https://accounts.google.com",
      title: "Sign in",
    };
    const isoPageInfo = {
      handle: { contextId: isoCtxId, pageId: isoPageId, docGen: asDocumentGeneration(1) },
      url: "https://accounts.google.com/",
      origin: "https://accounts.google.com",
      title: "Sign in",
    };
    const recordedIsolatedIds: Array<string | undefined> = [];
    const isoCoordinator = new BrokerTakeoverCoordinator();
    const isoDriver: Partial<ReplDriverBackend> = {
      listPages: async () => [defaultPageInfo, isoPageInfo],
      currentPage: async () => defaultPageInfo,
      newContext: async () => isoPageInfo,
      listFrames: async () => [],
    };
    const isoVault: ReplVaultProvider = {
      list: async () => [],
      cards: async () => [],
      resolveLoginSecret: async () => null,
      resolveOtpSecret: async () => null,
      resolveCardSecret: async () => null,
    };
    const isoSessionId = await isoAuthority.open(isoPrincipal, async () => ({
      targetId: "target-iso",
      invoke: async () => ({ ok: true }),
      close: async () => true,
      orphan: async () => undefined,
    }));
    const isoBridge = new ReplBrokerBridge({
      authority: isoAuthority,
      sessionId: isoSessionId,
      principal: isoPrincipal,
      driver: isoDriver as ReplDriverBackend,
      vault: isoVault,
      liveShare: {
        startShare: async () => ({
          url: "https://t-iso.trycloudflare.com/s/99999999999999999999/",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          control: "human",
        }),
        stopShare: async () => ({ stopped: true }),
      },
      acquireCoordinatedTakeover: async (input, signal) => {
        recordedIsolatedIds.push(input.isolatedContextId);
        const profileKey =
          input.isolatedContextId !== undefined
            ? `/profiles/durable::ctx:${input.isolatedContextId}`
            : "/profiles/durable";
        return await isoCoordinator.acquireOrCoalesce({
          accountId: "acct-iso",
          profileId: profileKey,
          sessionId: input.sessionId,
          realOrigin: input.realOrigin,
          service: input.service,
          notifyChannel: input.notifyChannel,
          api: null,
          startShare: input.startShare,
          ...(signal !== undefined ? { signal } : {}),
        });
      },
    });
    cleanups.push(() => {
      isoBridge.close("test_done");
    });
    await isoBridge.dispatch("iso-ctx", "browser.newContext", { ephemeral: false });
    const defaultShare = await isoBridge.dispatch("iso-s1", "page.share", {
      contextId: defaultCtxId,
      pageId: defaultPageId,
      mode: "takeover",
    });
    expect(defaultShare.ok).toBe(true);
    const isoShare = await isoBridge.dispatch("iso-s2", "page.share", {
      contextId: isoCtxId,
      pageId: isoPageId,
      mode: "takeover",
    });
    expect(isoShare.ok).toBe(true);
    expect(recordedIsolatedIds).toEqual([undefined, isoCtxId]);
    // Both shares started independently (not coalesced because isoCtxId has its own profile key).
    expect((isoShare.result as { coalesced?: boolean }).coalesced).toBeFalsy();

    // Cancellable waitForHandback on ReplBrokerBridge rejects cleanly with `cancelled` on AbortSignal.
    const bridgeAbort = new AbortController();
    const cancelledWait = isoBridge.dispatch(
      "iso-s3",
      "page.share",
      { contextId: defaultCtxId, pageId: defaultPageId, mode: "takeover", waitForHandback: true },
      bridgeAbort.signal,
    );
    await new Promise((r) => setTimeout(r, 20));
    bridgeAbort.abort();
    const cancelledReply = await cancelledWait;
    expect(cancelledReply.ok).toBe(false);
    expect(cancelledReply.error?.code).toBe("cancelled");

    // Non-cancelled waitForHandback resolves with `handbackCompleted: true` when owner hands back.
    const resumingWait = isoBridge.dispatch("iso-s4", "page.share", {
      contextId: defaultCtxId,
      pageId: defaultPageId,
      mode: "takeover",
      waitForHandback: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    await isoCoordinator.completeForSession(isoSessionId, { revoke: false });
    const resumedReply = await resumingWait;
    expect(resumedReply.ok).toBe(true);
    expect((resumedReply.result as { handbackCompleted?: boolean }).handbackCompleted).toBe(true);

    // 2. Popup origin ordering: frames on popup emitted BEFORE navigation are dropped,
    //    and closing a popup whose opener chain has no surviving ancestor ends the stream
    //    instead of jumping to an unrelated sibling!
    const fake = createFakeDriver();
    const rootId = asOpaquePageId("p-order-root");
    const sib1Id = asOpaquePageId("p-order-sib1");
    const sib2Id = asOpaquePageId("p-order-sib2");
    fake.setPageMeta(rootId, "cdp-oroot", "https://root.example/", "https://root.example");
    fake.setPageMeta(sib1Id, "cdp-osib1", "https://sib1.example/", "https://sib1.example");
    fake.setPageMeta(sib2Id, "cdp-osib2", "https://sib2.example/", "https://sib2.example");

    let releaseStopScreencast!: () => void;
    let stopHoldArmed = false;
    const origSend = fake.driver.client.send.bind(fake.driver.client);
    (fake.driver.client as unknown as { send: typeof origSend }).send = (async (
      method: string,
      params?: Record<string, unknown>,
      opts?: { sessionId?: string },
    ) => {
      if (method === "Page.stopScreencast" && opts?.sessionId === "cdp-oroot" && !stopHoldArmed) {
        stopHoldArmed = true;
        await new Promise<void>((resolve) => {
          releaseStopScreencast = resolve;
        });
      }
      return await origSend(method, params, opts);
    }) as typeof origSend;

    const gw = new ShareGateway({
      tunnelFactory: async (port) => ({
        url: `http://127.0.0.1:${port}`,
        close: async () => undefined,
      }),
    });
    cleanups.push(() => gw.close());
    const provider = createSquirewrightLiveShareProvider(fake.driver, { gateway: gw });
    cleanups.push(async () => {
      await provider.stopShare();
    });
    const started = await provider.startShare({
      handle: {
        contextId: asOpaqueContextId("c-ord"),
        pageId: rootId,
        docGen: asDocumentGeneration(1),
      },
      mode: "takeover",
    });
    const viewer = await openViewer(started.url);
    cleanups.push(() => viewer.ws.close());
    await viewer.waitFor((m) => m.type === "navigation" && m.origin === "https://root.example");
    await viewer.waitFor((m) => m.type === "frame");

    // Adopt sib1; while switchStreamTarget is still awaiting stopScreencast (navigation NOT sent yet),
    // emit a premature screencast frame on sib1 -> MUST NOT be broadcast!
    fake.emitLifecycle({
      kind: "created",
      pageId: sib1Id,
      cdpSessionId: "cdp-osib1",
      openerPageId: rootId,
      url: "https://sib1.example/auth",
      origin: "https://sib1.example",
    });
    await vi.waitFor(() => expect(stopHoldArmed).toBe(true), { timeout: 1_000 });
    const earlyMarker = Buffer.from("EARLY_BEFORE_NAV").toString("base64");
    fake.emitScreencastFrame("cdp-osib1", earlyMarker, 10);
    await new Promise((r) => setTimeout(r, 20));
    expect(viewer.messages.some((m) => m.type === "frame" && m.data === earlyMarker)).toBe(false);

    // Release switch -> navigation for sib1 is broadcast BEFORE any subsequent frame is permitted.
    releaseStopScreencast();
    await viewer.waitFor((m) => m.type === "navigation" && m.origin === "https://sib1.example");
    const afterNavMarker = Buffer.from("AFTER_NAV_OK").toString("base64");
    fake.emitScreencastFrame("cdp-osib1", afterNavMarker, 11);
    await viewer.waitFor((m) => m.type === "frame" && m.data === afterNavMarker);
    const navIdx = viewer.messages.findIndex(
      (m) => m.type === "navigation" && m.origin === "https://sib1.example",
    );
    const frameIdx = viewer.messages.findIndex(
      (m) => m.type === "frame" && m.data === afterNavMarker,
    );
    expect(navIdx).toBeGreaterThanOrEqual(0);
    expect(frameIdx).toBeGreaterThan(navIdx);
    expect(viewer.messages.some((m) => m.type === "blank")).toBe(false);

    // Open sibling sib2 from root, close root (so sib2 has no surviving opener), then close sib2:
    // stream MUST end cleanly instead of jumping to unrelated sibling sib1!
    fake.emitLifecycle({
      kind: "created",
      pageId: sib2Id,
      cdpSessionId: "cdp-osib2",
      openerPageId: rootId,
      url: "https://sib2.example/auth",
      origin: "https://sib2.example",
    });
    await viewer.waitFor((m) => m.type === "navigation" && m.origin === "https://sib2.example");
    fake.emitLifecycle({
      kind: "closed",
      pageId: rootId,
      cdpSessionId: "cdp-oroot",
      openerPageId: null,
    });
    fake.emitLifecycle({
      kind: "closed",
      pageId: sib2Id,
      cdpSessionId: "cdp-osib2",
      openerPageId: rootId,
    });
    await vi.waitFor(() => expect(provider.isShareLive?.()).toBe(false), { timeout: 2_000 });

    // 3. Scoped Linux crash recovery passes persisted cookie flush hold deadline to stopScope BEFORE escalation.
    const crashDir = mkdtempSync(join(tmpdir(), "squire-scoped-crash-"));
    cleanups.push(() => rmSync(crashDir, { recursive: true, force: true }));
    writeFileSync(
      join(crashDir, PROFILE_BROKER_OWNER_FILE),
      JSON.stringify({
        version: 1,
        host: "test-host",
        pid: 424242,
        start_time: "old-start",
        launch_marker: "marker-1",
        updated_at: new Date().toISOString(),
      }),
    );
    writeCookieFlushHold(crashDir, 25_000);
    const stopScopeCalls: Array<{ dir: string; graceMs: number }> = [];
    await fenceStaleProfileOwner(crashDir, {
      nowHost: "test-host",
      currentPid: 999999,
      readStartTime: () => ({ state: "missing" }),
      readLockHolder: () => null,
      findMarkedProcesses: () => [],
      gracefulExitTimeoutMs: 5_000,
      usesScope: () => true,
      stopScope: async (dir, graceMs) => {
        stopScopeCalls.push({ dir, graceMs });
      },
    });
    expect(stopScopeCalls).toHaveLength(1);
    expect(stopScopeCalls[0]!.dir).toBe(crashDir);
    expect(stopScopeCalls[0]!.graceMs).toBeGreaterThanOrEqual(20_000);
  });

  it("resumes opener when a popup closes mid-adoption, binds queued input to target generation across async waits, and revokes/ends notification upgrades that finish after owner handback", async () => {
    // 1. Popup closes WHILE opener's Page.stopScreencast is still pending -> MUST NOT start
    //    screencast or publish navigation for the dead popup, and MUST resume streaming opener.
    const fake1 = createFakeDriver();
    const openerId = asOpaquePageId("p-adopt-opener");
    const popupId = asOpaquePageId("p-adopt-popup");
    fake1.setPageMeta(
      openerId,
      "cdp-adopt-opener",
      "https://opener.example/",
      "https://opener.example",
    );
    fake1.setPageMeta(
      popupId,
      "cdp-adopt-popup",
      "https://popup.example/auth",
      "https://popup.example",
    );

    let releaseStop!: () => void;
    let stopBlocked = false;
    const origSend1 = fake1.driver.client.send.bind(fake1.driver.client);
    (fake1.driver.client as unknown as { send: typeof origSend1 }).send = (async (
      method: string,
      params?: Record<string, unknown>,
      opts?: { sessionId?: string },
    ) => {
      if (
        method === "Page.stopScreencast" &&
        opts?.sessionId === "cdp-adopt-opener" &&
        !stopBlocked
      ) {
        stopBlocked = true;
        await new Promise<void>((resolve) => {
          releaseStop = resolve;
        });
      }
      return await origSend1(method, params, opts);
    }) as typeof origSend1;

    const gw1 = new ShareGateway({
      tunnelFactory: async (port) => ({
        url: `http://127.0.0.1:${port}`,
        close: async () => undefined,
      }),
    });
    cleanups.push(() => gw1.close());
    const provider1 = createSquirewrightLiveShareProvider(fake1.driver, { gateway: gw1 });
    cleanups.push(async () => {
      await provider1.stopShare();
    });

    const started1 = await provider1.startShare({
      handle: {
        contextId: asOpaqueContextId("c-adopt"),
        pageId: openerId,
        docGen: asDocumentGeneration(1),
      },
      mode: "takeover",
    });
    const viewer1 = await openViewer(started1.url);
    cleanups.push(() => viewer1.ws.close());
    await viewer1.waitFor((m) => m.type === "navigation" && m.origin === "https://opener.example");
    const openerStartCountBefore = fake1.sentCdp.filter(
      (c) => c.method === "Page.startScreencast" && c.sessionId === "cdp-adopt-opener",
    ).length;

    // Open popup -> switchStreamTarget blocks on Page.stopScreencast(opener).
    fake1.emitLifecycle({
      kind: "created",
      pageId: popupId,
      cdpSessionId: "cdp-adopt-popup",
      openerPageId: openerId,
      url: "https://popup.example/auth",
      origin: "https://popup.example",
    });
    await vi.waitFor(() => expect(stopBlocked).toBe(true), { timeout: 2_000 });

    // Close popup BEFORE Page.stopScreencast finishes!
    fake1.emitLifecycle({
      kind: "closed",
      pageId: popupId,
      cdpSessionId: "cdp-adopt-popup",
      openerPageId: openerId,
    });
    viewer1.messages.length = 0;
    releaseStop();

    // Opener MUST resume streaming (new navigation + new Page.startScreencast on opener),
    // and the dead popup MUST NEVER receive Page.startScreencast or a navigation event.
    await viewer1.waitFor((m) => m.type === "navigation" && m.origin === "https://opener.example");
    await vi.waitFor(
      () => {
        const openerStarts = fake1.sentCdp.filter(
          (c) => c.method === "Page.startScreencast" && c.sessionId === "cdp-adopt-opener",
        ).length;
        expect(openerStarts).toBeGreaterThan(openerStartCountBefore);
      },
      { timeout: 2_000 },
    );
    expect(
      fake1.sentCdp.some(
        (c) => c.method === "Page.startScreencast" && c.sessionId === "cdp-adopt-popup",
      ),
    ).toBe(false);
    expect(
      viewer1.messages.some((m) => m.type === "navigation" && m.origin === "https://popup.example"),
    ).toBe(false);

    // Resumed opener delivers live frames normally.
    fake1.emitScreencastFrame("cdp-adopt-opener", "OPENER_RESUMED_FRAME", 44);
    await viewer1.waitFor((m) => m.type === "frame" && m.data === "OPENER_RESUMED_FRAME");

    // 2. Queued viewer input is bound to the target generation at arrival and rechecked
    //    after async claimHumanControl() waits so opener input NEVER reaches a newly adopted popup.
    const fake2 = createFakeDriver();
    const inOpenerId = asOpaquePageId("p-in-opener");
    const inPopupId = asOpaquePageId("p-in-popup");
    fake2.setPageMeta(
      inOpenerId,
      "cdp-in-opener",
      "https://opener.example/",
      "https://opener.example",
    );
    fake2.setPageMeta(
      inPopupId,
      "cdp-in-popup",
      "https://popup.example/oauth",
      "https://popup.example",
    );

    let releaseAtomic!: () => void;
    let atomicBlocked = false;
    const gw2 = new ShareGateway({
      tunnelFactory: async (port) => ({
        url: `http://127.0.0.1:${port}`,
        close: async () => undefined,
      }),
    });
    cleanups.push(() => gw2.close());
    const provider2 = createSquirewrightLiveShareProvider(fake2.driver, {
      gateway: gw2,
      waitForAtomicOperation: async () => {
        atomicBlocked = true;
        await new Promise<void>((resolve) => {
          releaseAtomic = resolve;
        });
      },
    });
    cleanups.push(async () => {
      await provider2.stopShare();
    });

    const started2 = await provider2.startShare({
      handle: {
        contextId: asOpaqueContextId("c-in"),
        pageId: inOpenerId,
        docGen: asDocumentGeneration(1),
      },
      mode: "watch",
    });
    const viewer2 = await openViewer(started2.url);
    cleanups.push(() => viewer2.ws.close());
    await viewer2.waitFor((m) => m.type === "navigation" && m.origin === "https://opener.example");

    // Viewer sends pointer click + queued text intended for opener (generation 0).
    // First message blocks in claimHumanControl() awaiting waitForAtomicOperation;
    // second message waits behind it in inputTail.
    viewer2.ws.send(
      JSON.stringify({ type: "pointer", phase: "down", x: 0.5, y: 0.5, button: "left" }),
    );
    viewer2.ws.send(JSON.stringify({ type: "text", text: "secret-for-opener" }));
    await vi.waitFor(() => expect(atomicBlocked).toBe(true), { timeout: 2_000 });

    // While opener input is waiting, popup opens and completes adoption (generation 1).
    fake2.emitLifecycle({
      kind: "created",
      pageId: inPopupId,
      cdpSessionId: "cdp-in-popup",
      openerPageId: inOpenerId,
      url: "https://popup.example/oauth",
      origin: "https://popup.example",
    });
    await viewer2.waitFor((m) => m.type === "navigation" && m.origin === "https://popup.example");

    // Release claimHumanControl() -> BOTH generation-0 inputs MUST be dropped, never reaching popup!
    releaseAtomic();
    await new Promise((r) => setTimeout(r, 40));
    expect(
      fake2.sentCdp.some(
        (c) =>
          c.sessionId === "cdp-in-popup" &&
          (c.method === "Input.dispatchMouseEvent" || c.method === "Input.dispatchKeyEvent"),
      ),
    ).toBe(false);

    // Fresh input sent AFTER popup is visible (generation 1) DOES reach popup.
    viewer2.ws.send(
      JSON.stringify({ type: "pointer", phase: "down", x: 0.25, y: 0.25, button: "left" }),
    );
    await vi.waitFor(
      () =>
        expect(
          fake2.sentCdp.some(
            (c) => c.sessionId === "cdp-in-popup" && c.method === "Input.dispatchMouseEvent",
          ),
        ).toBe(true),
      { timeout: 2_000 },
    );

    // 3. Notification upgrade racing with owner handback -> attempt created after handback
    //    MUST be revoked immediately and waiting callers receive an ended-share result.
    type NotifyResp = {
      sent: boolean;
      deduped: boolean;
      attempt_id: string;
      relay_url: string;
      expires_at: string;
      delivery: { channel: "telegram"; status: "sent" };
    };
    let resolveNotify!: (v: NotifyResp) => void;
    let notifyStarted = false;
    const raceApi: TakeoverApiAdapter = {
      notifyHumanTakeover: vi.fn(async () => {
        notifyStarted = true;
        return await new Promise<NotifyResp>((resolve) => {
          resolveNotify = resolve;
        });
      }),
      updateTakeoverUpstream: vi.fn(async () => undefined),
      revokeTakeover: vi.fn(async () => undefined),
    };
    const raceCoord = new BrokerTakeoverCoordinator();
    const ownerSilent = await raceCoord.acquireOrCoalesce({
      accountId: "acct-race",
      profileId: "/profiles/durable",
      sessionId: "sess-owner-race",
      realOrigin: "https://accounts.google.com",
      service: "Google",
      notifyChannel: "none",
      api: raceApi,
      startShare: async () => ({
        url: "https://t-race.trycloudflare.com/s/11111111111111111111/",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        control: "human",
      }),
    });
    expect(ownerSilent.ended).toBe(false);

    // Later caller starts a notification upgrade (in-flight API call).
    const waiterPromise = raceCoord.acquireOrCoalesce({
      accountId: "acct-race",
      profileId: "/profiles/durable",
      sessionId: "sess-waiter-race",
      realOrigin: "https://mail.google.com",
      service: "Google",
      notifyChannel: "auto",
      api: raceApi,
      startShare: async () => {
        throw new Error("should_not_start_second_share");
      },
    });
    await vi.waitFor(() => expect(notifyStarted).toBe(true), { timeout: 2_000 });

    // Owner hands back WHILE notifyHumanTakeover is still pending!
    await raceCoord.completeForSession("sess-owner-race", { revoke: true });

    // API responds after handback with a newly created relay attempt.
    resolveNotify({
      sent: true,
      deduped: false,
      attempt_id: "att_dead_after_handback",
      relay_url: "https://trustysquire.ai/t/att_dead_after_handback",
      expires_at: new Date(Date.now() + 600_000).toISOString(),
      delivery: { channel: "telegram", status: "sent" },
    });

    const waiterResult = await waiterPromise;
    expect(waiterResult.ended).toBe(true);
    expect(waiterResult.sent).toBe(false);
    expect(waiterResult.attemptId).toBeUndefined();
    expect(waiterResult.relayUrl).toBeUndefined();
    expect(waiterResult.share.control).toBe("agent");
    // Both the broker-generated clientAttemptId (immediately on handback) AND the
    // server-returned attempt_id (once the un-aborted response resolves) are revoked.
    await vi.waitFor(
      () =>
        expect(raceApi.revokeTakeover).toHaveBeenCalledWith(
          "att_dead_after_handback",
          "sess-owner-race",
          expect.any(AbortSignal),
        ),
      { timeout: 2_000 },
    );
    await expect(waiterResult.waitForCompletion()).resolves.toBeUndefined();

    // ReplBrokerBridge surfaces an ended-share result (never needs_owner_action / dead URL).
    const endAuth = new BrokerAuthority();
    const endPrincipal = { agentId: "agent-end", clientId: "client-end" };
    const endCtx = asOpaqueContextId("ctx-end");
    const endPage = asOpaquePageId("page-end");
    const endPageInfo = {
      handle: { contextId: endCtx, pageId: endPage, docGen: asDocumentGeneration(1) },
      url: "https://mail.google.com/",
      origin: "https://mail.google.com",
      title: "Mail",
    };
    const endSessionId = await endAuth.open(endPrincipal, async () => ({
      targetId: "target-end",
      invoke: async () => ({ ok: true }),
      close: async () => true,
      orphan: async () => undefined,
    }));
    const endBridge = new ReplBrokerBridge({
      authority: endAuth,
      sessionId: endSessionId,
      principal: endPrincipal,
      driver: {
        listPages: async () => [endPageInfo],
        currentPage: async () => endPageInfo,
        listFrames: async () => [],
      } as unknown as ReplDriverBackend,
      vault: {
        list: async () => [],
        cards: async () => [],
        resolveLoginSecret: async () => null,
        resolveOtpSecret: async () => null,
        resolveCardSecret: async () => null,
      },
      liveShare: {
        startShare: async () => {
          throw new Error("should_not_start");
        },
        stopShare: async () => ({ stopped: true }),
      },
      acquireCoordinatedTakeover: async () => waiterResult,
    });
    cleanups.push(() => {
      endBridge.close("test_done");
    });
    const endedShareReply = await endBridge.dispatch("end-share-1", "page.share", {
      contextId: endCtx,
      pageId: endPage,
      mode: "takeover",
      notify: "auto",
    });
    expect(endedShareReply.ok).toBe(true);
    expect(endedShareReply.receipt.status).toBe("ok");
    expect(endedShareReply.result).toMatchObject({
      status: "share_ended",
      ended: true,
      control: "agent",
      coalesced: true,
      notified: false,
      handbackCompleted: true,
    });
    expect((endedShareReply.result as Record<string, unknown>).shareUrl).toBeUndefined();
    expect((endedShareReply.result as Record<string, unknown>).relayUrl).toBeUndefined();
    expect((endedShareReply.result as Record<string, unknown>).attemptId).toBeUndefined();

    // 4. Real HTTP ApiClient + BrokerTakeoverCoordinator race: API reserves attempt and pauses
    //    email delivery; owner hands back mid-delivery -> waiting caller immediately receives
    //    ended-share result, API finishes sending email, and the emailed relay link is ALREADY
    //    revoked (410 Gone on redemption). Also verifies fallback cleanup when server returns
    //    a distinct coalesced attempt_id after handback.
    const attempts = new Map<string, { revoked: boolean; sessionId: string }>();
    const emailedLinks: string[] = [];
    let deliveryPaused = false;
    let releaseDelivery!: () => void;
    let notifyMode: "broker_id" | "server_coalesced_id" | "pause_before_reserve" = "broker_id";
    let coalescedPaused = false;
    let releaseCoalesced!: () => void;
    let preReservePaused = false;
    let releasePreReserve!: () => void;
    let preReserveRejected410 = false;
    let preReserveAttemptId = "";
    const preReserveEmails: string[] = [];

    const mockApiServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const url = req.url ?? "/";

      if (req.method === "POST" && url === "/v1/notify/heightened-auth") {
        const body = JSON.parse(rawBody) as { attempt_id?: string; session_id: string };
        if (notifyMode === "pause_before_reserve") {
          const id = body.attempt_id ?? "missing_broker_id";
          preReserveAttemptId = id;
          preReservePaused = true;
          await new Promise<void>((resolve) => {
            releasePreReserve = resolve;
          });
          // Atomic check against persisted revocation tombstone before reserving or emailing!
          const existing = attempts.get(id);
          if (existing?.revoked === true) {
            preReserveRejected410 = true;
            res.writeHead(410, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "takeover_revoked", attempt_id: id }));
            return;
          }
          attempts.set(id, { revoked: false, sessionId: body.session_id });
          preReserveEmails.push(`/t/${id}`);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              sent: true,
              deduped: false,
              attempt_id: id,
              relay_url: `https://trustysquire.ai/t/${id}`,
              expires_at: new Date(Date.now() + 600_000).toISOString(),
              delivery: { channel: "email", status: "sent" },
            }),
          );
          return;
        }
        if (notifyMode === "broker_id") {
          const id = body.attempt_id ?? "server_fallback_id_1234";
          attempts.set(id, { revoked: false, sessionId: body.session_id });
          deliveryPaused = true;
          await new Promise<void>((resolve) => {
            releaseDelivery = resolve;
          });
          emailedLinks.push(`/t/${id}`);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              sent: true,
              deduped: false,
              attempt_id: id,
              relay_url: `https://trustysquire.ai/t/${id}`,
              expires_at: new Date(Date.now() + 600_000).toISOString(),
              delivery: { channel: "email", status: "sent" },
            }),
          );
          return;
        }
        // Simulate server coalescing onto a different existing attempt_id that arrives after handback.
        const serverId = "server_coalesced_id_987654";
        attempts.set(serverId, { revoked: false, sessionId: body.session_id });
        coalescedPaused = true;
        await new Promise<void>((resolve) => {
          releaseCoalesced = resolve;
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            sent: false,
            deduped: true,
            attempt_id: serverId,
            relay_url: `https://trustysquire.ai/t/${serverId}`,
            expires_at: new Date(Date.now() + 600_000).toISOString(),
            delivery: { channel: null, status: "sent" },
          }),
        );
        return;
      }

      const revokeMatch = /^\/v1\/takeovers\/([^/]+)\/revoke$/.exec(url);
      if (req.method === "POST" && revokeMatch !== null) {
        const id = decodeURIComponent(revokeMatch[1]!);
        const body = rawBody.length > 0 ? (JSON.parse(rawBody) as { session_id?: string }) : {};
        const rec = attempts.get(id);
        if (rec !== undefined) {
          rec.revoked = true;
        } else {
          // Persist pre-revocation tombstone matching the API store contract.
          attempts.set(id, { revoked: true, sessionId: body.session_id ?? "" });
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, revoked: true, attempt_id: id }));
        return;
      }

      const openMatch = /^\/t\/([^/]+)\/open$/.exec(url);
      if (req.method === "POST" && openMatch !== null) {
        const id = decodeURIComponent(openMatch[1]!);
        const rec = attempts.get(id);
        if (rec === undefined || rec.revoked) {
          res.writeHead(410, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "revoked" }));
          return;
        }
        res.writeHead(303, { location: "https://viewer.example/s/live/" });
        res.end();
        return;
      }

      res.writeHead(404).end();
    });
    await new Promise<void>((resolveListen) => mockApiServer.listen(0, "127.0.0.1", resolveListen));
    cleanups.push(
      () =>
        new Promise<void>((resolveClose) => {
          mockApiServer.closeAllConnections?.();
          mockApiServer.close(() => resolveClose());
        }),
    );
    const mockApiBase = `http://127.0.0.1:${(mockApiServer.address() as AddressInfo).port}`;
    const realHttpApi = new ApiClient({
      apiBaseUrl: mockApiBase,
      registryBaseUrl: mockApiBase,
      agentSessionToken: "sess-tok",
      machineToken: "mach-tok",
    });

    const httpCoord = new BrokerTakeoverCoordinator();
    await httpCoord.acquireOrCoalesce({
      accountId: "acct-http",
      profileId: "/profiles/http",
      sessionId: "sess-http-owner",
      realOrigin: "https://accounts.google.com",
      service: "Google",
      notifyChannel: "none",
      api: realHttpApi,
      startShare: async () => ({
        url: "https://t-http.trycloudflare.com/s/11111111111111111111/",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        control: "human",
      }),
    });

    const httpWaiter = httpCoord.acquireOrCoalesce({
      accountId: "acct-http",
      profileId: "/profiles/http",
      sessionId: "sess-http-waiter",
      realOrigin: "https://mail.google.com",
      service: "Google",
      notifyChannel: "email",
      api: realHttpApi,
      startShare: async () => {
        throw new Error("should_not_start_second_share");
      },
    });
    await vi.waitFor(() => expect(deliveryPaused).toBe(true), { timeout: 2_000 });

    // Handback while email delivery is still paused on the API!
    await httpCoord.completeForSession("sess-http-owner", { revoke: true });

    // Waiting caller immediately gets ended-share result WITHOUT waiting for paused SMTP!
    const httpWaiterRes = await httpWaiter;
    expect(httpWaiterRes.ended).toBe(true);
    expect(httpWaiterRes.sent).toBe(false);
    expect(httpWaiterRes.attemptId).toBeUndefined();
    expect(httpWaiterRes.relayUrl).toBeUndefined();

    // Unpause email delivery -> API finishes emailing the relay link.
    releaseDelivery();
    await vi.waitFor(() => expect(emailedLinks).toHaveLength(1), { timeout: 2_000 });

    // Attempting to redeem the emailed link MUST fail with 410 Gone!
    const redeemRes = await fetch(`${mockApiBase}${emailedLinks[0]}/open`, { method: "POST" });
    expect(redeemRes.status).toBe(410);

    // Fallback check: even when the API returns a different coalesced attempt_id AFTER handback,
    // the un-aborted background registration response still revokes that server-returned ID!
    notifyMode = "server_coalesced_id";
    await httpCoord.acquireOrCoalesce({
      accountId: "acct-http",
      profileId: "/profiles/http-2",
      sessionId: "sess-http-owner-2",
      realOrigin: "https://github.com",
      service: "GitHub",
      notifyChannel: "none",
      api: realHttpApi,
      startShare: async () => ({
        url: "https://t-http2.trycloudflare.com/s/22222222222222222222/",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        control: "human",
      }),
    });
    const waiter2 = httpCoord.acquireOrCoalesce({
      accountId: "acct-http",
      profileId: "/profiles/http-2",
      sessionId: "sess-http-waiter-2",
      realOrigin: "https://gist.github.com",
      service: "GitHub",
      notifyChannel: "email",
      api: realHttpApi,
      startShare: async () => {
        throw new Error("should_not_start_second_share");
      },
    });
    await vi.waitFor(() => expect(coalescedPaused).toBe(true), { timeout: 2_000 });
    await httpCoord.completeForSession("sess-http-owner-2", { revoke: true });
    expect((await waiter2).ended).toBe(true);
    releaseCoalesced();
    await vi.waitFor(
      async () => {
        const res = await fetch(`${mockApiBase}/t/server_coalesced_id_987654/open`, {
          method: "POST",
        });
        expect(res.status).toBe(410);
      },
      { timeout: 2_000 },
    );

    // 5. Handback BEFORE reservation arrives: registration pauses before reserving, owner hands back
    //    (persisting tombstone), registration resumes -> rejected 410 with zero email and unredeemable link!
    notifyMode = "pause_before_reserve";
    await httpCoord.acquireOrCoalesce({
      accountId: "acct-http",
      profileId: "/profiles/http-3",
      sessionId: "sess-http-owner-3",
      realOrigin: "https://linear.app",
      service: "Linear",
      notifyChannel: "none",
      api: realHttpApi,
      startShare: async () => ({
        url: "https://t-http3.trycloudflare.com/s/33333333333333333333/",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        control: "human",
      }),
    });
    const waiter3 = httpCoord.acquireOrCoalesce({
      accountId: "acct-http",
      profileId: "/profiles/http-3",
      sessionId: "sess-http-waiter-3",
      realOrigin: "https://linear.app",
      service: "Linear",
      notifyChannel: "email",
      api: realHttpApi,
      startShare: async () => {
        throw new Error("should_not_start_second_share");
      },
    });
    await vi.waitFor(() => expect(preReservePaused).toBe(true), { timeout: 2_000 });
    await httpCoord.completeForSession("sess-http-owner-3", { revoke: true });
    expect((await waiter3).ended).toBe(true);
    releasePreReserve();
    await vi.waitFor(() => expect(preReserveRejected410).toBe(true), { timeout: 2_000 });
    expect(preReserveEmails).toHaveLength(0);
    const preReserveRedeem = await fetch(`${mockApiBase}/t/${preReserveAttemptId}/open`, {
      method: "POST",
    });
    expect(preReserveRedeem.status).toBe(410);
  });

  it("liveshare-touch-slowscroll-1: coalesces burst touch and pointer moves in server input queue without delaying end", async () => {
    const fake = createFakeDriver();
    const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
    cleanups.push(() => gateway.close());
    const provider = createSquirewrightLiveShareProvider(fake.driver, { gateway });
    cleanups.push(async () => {
      await provider.stopShare();
    });
    const share = await provider.startShare({
      mode: "takeover",
      handle: {
        contextId: asOpaqueContextId("ctx-coalesce"),
        pageId: asOpaquePageId("page-coalesce"),
        docGen: asDocumentGeneration(1),
      },
    });
    const viewer = await openViewer(share.url, "w=390&h=750&dpr=3&m=1&kb=0&frameInput=1");
    cleanups.push(() => viewer.ws.close());

    expect(viewer.html).toContain('id="paste-toggle"');
    expect(viewer.html).not.toContain('id="paste-panel"');
    expect(viewer.html).not.toContain('id="paste-input"');
    expect(viewer.html).not.toContain("Paste password or 2FA code here");

    const initial = await viewer.waitFor((m) => m.type === "frame");
    const frameRevision = initial.frameRevision as number;

    const sendRaw = fake.driver.client.send.bind(fake.driver.client);
    const slowDelayMs = 25;
    vi.spyOn(fake.driver.client, "send").mockImplementation(async (method, params, opts) => {
      if (method === "Input.dispatchTouchEvent" || method === "Input.dispatchMouseEvent") {
        await new Promise((r) => setTimeout(r, slowDelayMs));
      }
      return sendRaw(method, params, opts);
    });

    const sendMsg = (msg: Record<string, unknown>) => viewer.ws.send(JSON.stringify(msg));

    // Burst 50 touch moves + touchEnd while CDP dispatch has realistic 25ms latency.
    const swipeStartedAt = Date.now();
    sendMsg({ type: "touch", phase: "start", frameRevision, x: 0.5, y: 0.8 });
    for (let i = 1; i <= 50; i++) {
      sendMsg({
        type: "touch",
        phase: "move",
        frameRevision,
        x: 0.5,
        y: Number((0.8 - i * 0.01).toFixed(4)),
      });
    }
    sendMsg({ type: "touch", phase: "end", frameRevision, x: 0.5, y: 0.3 });

    await vi.waitFor(
      () => {
        expect(
          fake.sentCdp.some(
            (c) => c.method === "Input.dispatchTouchEvent" && c.params?.type === "touchEnd",
          ),
        ).toBe(true);
      },
      { timeout: 3_000 },
    );
    const swipeElapsedMs = Date.now() - swipeStartedAt;
    const touchEvents = fake.sentCdp.filter((c) => c.method === "Input.dispatchTouchEvent");
    const touchMoves = touchEvents.filter((c) => c.params?.type === "touchMove");
    expect(touchMoves.length).toBeLessThanOrEqual(2);
    expect(touchMoves.length).toBeGreaterThanOrEqual(1);
    const lastTouchMove = touchMoves[touchMoves.length - 1]!.params as {
      touchPoints: Array<{ x: number; y: number }>;
    };
    expect(lastTouchMove.touchPoints[0]!.y).toBeCloseTo(0.3 * 750, 1);
    expect(touchEvents[touchEvents.length - 1]!.params?.type).toBe("touchEnd");
    expect(swipeElapsedMs).toBeLessThan(400);

    // Burst 30 desktop pointer moves + pointerup: intermediate moves coalesce to latest point.
    fake.sentCdp.length = 0;
    const dragStartedAt = Date.now();
    sendMsg({ type: "pointer", phase: "down", button: "left", frameRevision, x: 0.2, y: 0.2 });
    for (let i = 1; i <= 30; i++) {
      sendMsg({
        type: "pointer",
        phase: "move",
        frameRevision,
        x: Number((0.2 + i * 0.01).toFixed(4)),
        y: 0.2,
      });
    }
    sendMsg({ type: "pointer", phase: "up", button: "left", frameRevision, x: 0.5, y: 0.2 });

    await vi.waitFor(
      () => {
        expect(
          fake.sentCdp.some(
            (c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mouseReleased",
          ),
        ).toBe(true);
      },
      { timeout: 3_000 },
    );
    const dragElapsedMs = Date.now() - dragStartedAt;
    const mouseEvents = fake.sentCdp.filter((c) => c.method === "Input.dispatchMouseEvent");
    const mouseMoves = mouseEvents.filter((c) => c.params?.type === "mouseMoved");
    expect(mouseMoves.length).toBeLessThanOrEqual(2);
    expect(mouseMoves.length).toBeGreaterThanOrEqual(1);
    expect(mouseMoves[mouseMoves.length - 1]!.params?.x).toBeCloseTo(0.5 * 390, 1);
    expect(mouseEvents[mouseEvents.length - 1]!.params?.type).toBe("mouseReleased");
    expect(dragElapsedMs).toBeLessThan(400);
  });

  it("preserves queued input order, touch release, and handback under queue saturation and coalesces superseded viewport work", async () => {
    const fake = createFakeDriver();
    const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
    cleanups.push(() => gateway.close());
    const provider = createSquirewrightLiveShareProvider(fake.driver, { gateway });
    cleanups.push(async () => {
      await provider.stopShare();
    });
    const share = await provider.startShare({
      mode: "takeover",
      handle: {
        contextId: asOpaqueContextId("ctx-sat"),
        pageId: asOpaquePageId("page-sat"),
        docGen: asDocumentGeneration(1),
      },
    });
    const viewer = await openViewer(share.url, "w=390&h=750&dpr=3&m=1&kb=0&frameInput=1");
    cleanups.push(() => viewer.ws.close());
    const initial = await viewer.waitFor((m) => m.type === "frame");
    const frameRevision = initial.frameRevision as number;

    const sendRaw = fake.driver.client.send.bind(fake.driver.client);
    let releaseFirstTouch!: () => void;
    let firstTouchHeld = false;
    const firstTouchGate = new Promise<void>((resolve) => {
      releaseFirstTouch = resolve;
    });
    let setMetricsCalls = 0;
    vi.spyOn(fake.driver.client, "send").mockImplementation(async (method, params, opts) => {
      if (method === "Input.dispatchTouchEvent" && params?.type === "touchStart" && !firstTouchHeld) {
        firstTouchHeld = true;
        await firstTouchGate;
      }
      if (method === "Emulation.setDeviceMetricsOverride") {
        setMetricsCalls++;
      }
      return sendRaw(method, params, opts);
    });

    const sendMsg = (msg: Record<string, unknown>) => viewer.ws.send(JSON.stringify(msg));

    // Hold touchStart in flight while flooding 265 ordered keys (exceeds 256 cap),
    // followed by a touch release and handback.
    sendMsg({ type: "touch", phase: "start", frameRevision, x: 0.5, y: 0.5 });
    await vi.waitFor(() => expect(firstTouchHeld).toBe(true));

    for (let i = 0; i < 265; i++) {
      const ch = i === 0 ? "A" : i === 255 ? "Z" : i >= 256 ? "!" : "x";
      sendMsg({ type: "text", text: ch });
    }
    for (let i = 0; i < 20; i++) {
      sendMsg({ type: `unknown_client_type_${i}` });
    }
    sendMsg({ type: "touch", phase: "end", frameRevision, x: 0.5, y: 0.5 });
    sendMsg({ type: "handback" });

    // Ensure every WS frame has reached the server before releasing the in-flight touchStart.
    await new Promise<void>((resolve) => {
      viewer.ws.once("pong", () => resolve());
      viewer.ws.ping();
    });

    releaseFirstTouch();

    await vi.waitFor(() => expect(provider.getControlState()).toBe("agent"), { timeout: 3_000 });

    const keyDowns = fake.sentCdp
      .filter((c) => c.method === "Input.dispatchKeyEvent" && c.params?.type === "keyDown")
      .map((c) => String(c.params?.key ?? ""));
    // First 256 discrete text chunks execute in exact order with zero silent eviction; excess drops at ingress.
    expect(keyDowns).toHaveLength(256);
    expect(keyDowns[0]).toBe("A");
    expect(keyDowns[255]).toBe("Z");
    expect(keyDowns).not.toContain("!");

    // Sender is explicitly notified when excess text is rejected due to queue saturation,
    // and repeated unknown input types normalize to a single bounded "other" notice per period.
    const rejectedNotices = viewer.messages.filter((m) => m.type === "input_rejected");
    expect(rejectedNotices).toHaveLength(2);
    expect(rejectedNotices).toContainEqual(
      expect.objectContaining({
        type: "input_rejected",
        reason: "queue_full",
        inputType: "text",
        message: expect.any(String),
      }),
    );
    expect(rejectedNotices).toContainEqual(
      expect.objectContaining({
        type: "input_rejected",
        reason: "queue_full",
        inputType: "other",
        message: expect.any(String),
      }),
    );

    // Touch release executes after the queued text chunks and before handback clears control.
    const touchTypes = fake.sentCdp
      .filter((c) => c.method === "Input.dispatchTouchEvent")
      .map((c) => c.params?.type);
    expect(touchTypes).toEqual(["touchStart", "touchEnd"]);
    let lastKeyIdx = -1;
    for (let i = fake.sentCdp.length - 1; i >= 0; i--) {
      const c = fake.sentCdp[i]!;
      if (c.method === "Input.dispatchKeyEvent" && c.params?.key === "Z") {
        lastKeyIdx = i;
        break;
      }
    }
    const touchEndIdx = fake.sentCdp.findIndex(
      (c) => c.method === "Input.dispatchTouchEvent" && c.params?.type === "touchEnd",
    );
    const clearViewportIdx = fake.sentCdp.findIndex(
      (c) => c.method === "Emulation.clearDeviceMetricsOverride",
    );
    expect(touchEndIdx).toBeGreaterThan(lastKeyIdx);
    expect(clearViewportIdx).toBeGreaterThan(touchEndIdx);

    // Re-claim human control, verify rapid superseded viewport requests coalesce to the latest
    // height, and verify documentId validation rejects stale-document text after same-URL reload.
    const viewer2 = await connectViewer(viewer.streamUrl, viewer.cookieHeader, viewer.origin);
    cleanups.push(() => viewer2.ws.close());
    const v2Nav1 = await viewer2.waitFor(
      (m) => m.type === "navigation" && typeof m.documentId === "string",
    );
    const oldDocId = String(v2Nav1.documentId);
    const v2Frame = await viewer2.waitFor((m) => m.type === "frame");
    const v2Rev = v2Frame.frameRevision as number;
    viewer2.ws.send(
      JSON.stringify({ type: "pointer", phase: "down", frameRevision: v2Rev, x: 0.5, y: 0.5, button: "left" }),
    );
    viewer2.ws.send(
      JSON.stringify({ type: "pointer", phase: "up", frameRevision: v2Rev, x: 0.5, y: 0.5, button: "left" }),
    );
    await vi.waitFor(() => expect(provider.getControlState()).toBe("human"));

    setMetricsCalls = 0;
    for (let h = 600; h < 612; h++) {
      viewer2.ws.send(
        JSON.stringify({
          type: "viewport",
          width: 390,
          height: h,
          deviceScaleFactor: 3,
          mobile: true,
          keyboardOpen: false,
          viewportId: h,
        }),
      );
    }
    await viewer2.waitFor((m) => m.type === "frame" && m.viewportId === 611);
    expect(setMetricsCalls).toBeLessThanOrEqual(2);

    // Simulate a same-URL reload (`Page.frameNavigated` on the same URL): documentId advances.
    fake.emitCdpEvent(
      "Page.frameNavigated",
      { frame: { id: "main-frame", url: "https://app.example/login" }, type: "Navigation" },
      "cdp-main",
    );
    const v2Nav2 = await viewer2.waitFor(
      (m) => m.type === "navigation" && typeof m.documentId === "string" && m.documentId !== oldDocId,
    );
    const newDocId = String(v2Nav2.documentId);

    fake.sentCdp.length = 0;
    viewer2.ws.send(JSON.stringify({ type: "text", text: "STALE", documentId: oldDocId }));
    viewer2.ws.send(JSON.stringify({ type: "text", text: "OK", documentId: newDocId }));
    await vi.waitFor(() => {
      const dispatched = fake.sentCdp
        .filter((c) => c.method === "Input.dispatchKeyEvent" && c.params?.type === "keyDown")
        .map((c) => String(c.params?.key ?? ""));
      expect(dispatched).toEqual(["O", "K"]);
    });
  });

  it("defers takeover cleanup across MCP client disconnect, preserves redeemed/expired outcomes, and bounds stalled remote revokes", async () => {
    const prevLocalOnly = process.env.TRUSTY_SQUIRE_SHARE_LOCAL_ONLY;
    process.env.TRUSTY_SQUIRE_SHARE_LOCAL_ONLY = "1";
    const stderrLines: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrLines.push(String(chunk));
      return true;
    });
    cleanups.push(() => {
      stderrSpy.mockRestore();
      if (prevLocalOnly === undefined) delete process.env.TRUSTY_SQUIRE_SHARE_LOCAL_ONLY;
      else process.env.TRUSTY_SQUIRE_SHARE_LOCAL_ONLY = prevLocalOnly;
    });

    const runScenario = async (mode: "handback" | "expiry" | "stalled_revoke" | "explicit_close") => {
      stderrLines.length = 0;
      const fake = createFakeDriver();
      const pageHandle = {
        contextId: asOpaqueContextId("ctx_disc"),
        pageId: asOpaquePageId("page_disc"),
        docGen: asDocumentGeneration(1),
      };
      const targetUrl = "https://accounts.shopify.com/lookup";
      const targetOrigin = "https://accounts.shopify.com";
      fake.setPageMeta(pageHandle.pageId, "cdp-main", targetUrl, targetOrigin);

      let driverClosed = false;
      const driverObj = fake.driver as unknown as Record<string, unknown>;
      driverObj.listPages = async () => [{ handle: pageHandle, url: targetUrl, origin: targetOrigin }];
      driverObj.currentPage = async () => ({ handle: pageHandle, url: targetUrl, origin: targetOrigin });
      driverObj.navigate = async () => undefined;
      driverObj.bindCeremonyGate = () => () => undefined;
      driverObj.close = async () => {
        driverClosed = true;
      };
      driverObj.attemptLocalCaptcha = async () => ({
        status: "needs_owner_action" as const,
        kind: "hcaptcha",
        reason: "captcha_challenge_wall" as const,
        attempts: 0,
        frameUrl: "https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=challenge&sitekey=SECRET",
        detail: "vision_unreadable",
      });

      const revokedCalls: Array<{ attemptId: string; sessionId: string }> = [];
      let capturedUpstreamTicketUrl = "";
      const attemptId = `attempt_${mode}_1234567890`;
      // Mirrors apps/api's InMemoryHumanTakeoverStore outcome preservation semantics:
      // once redeemed or expired, revoke must not overwrite the recorded outcome.
      const attemptState: {
        expiresAtMs: number;
        redeemedAtMs: number | null;
        revokedAtMs: number | null;
      } = { expiresAtMs: 0, redeemedAtMs: null, revokedAtMs: null };
      const resolveUnavailableReason = (nowMs: number): "redeemed" | "revoked" | "expired" | "active" => {
        if (attemptState.redeemedAtMs !== null) return "redeemed";
        if (attemptState.revokedAtMs !== null && attemptState.revokedAtMs < attemptState.expiresAtMs) {
          return "revoked";
        }
        if (attemptState.expiresAtMs <= nowMs) return "expired";
        return attemptState.revokedAtMs !== null ? "revoked" : "active";
      };

      const broker = new OperatorBroker({
        registryBaseUrl: "https://registry.invalid",
        takeoverRevokeTimeoutMs: 120,
        squirewrightDriverFactory: async () => fake.driver,
        apiFactory: () =>
          ({
            notifyHumanTakeover: async (input: { upstream_ticket_url: string }) => {
              capturedUpstreamTicketUrl = input.upstream_ticket_url;
              attemptState.expiresAtMs = Date.now() + (mode === "expiry" ? 180 : 60_000);
              return {
                sent: true,
                deduped: false,
                attempt_id: attemptId,
                relay_url: `https://trustysquire.ai/t/${attemptId}`,
                expires_at: new Date(attemptState.expiresAtMs).toISOString(),
              };
            },
            updateTakeoverUpstream: async () => undefined,
            revokeTakeover: async (id: string, sid: string) => {
              revokedCalls.push({ attemptId: id, sessionId: sid });
              if (mode === "stalled_revoke") {
                // Simulate an indefinitely stalled API endpoint that ignores AbortSignal.
                await new Promise<void>(() => undefined);
              }
              const nowMs = Date.now();
              if (
                attemptState.revokedAtMs === null &&
                attemptState.redeemedAtMs === null &&
                attemptState.expiresAtMs > nowMs
              ) {
                attemptState.revokedAtMs = nowMs;
                return { revoked: true };
              }
              return { revoked: false };
            },
            listCredentials: async () => ({ credentials: [] }),
          }) as unknown as ApiClient,
      });
      cleanups.push(() => broker.shutdown());

      const principal = { clientId: `client_${mode}`, agentId: "agent-test" };
      const opened = await broker.open(
        principal,
        {
          serviceUrl: targetUrl,
          ephemeral: true,
          account: {
            accountId: "acct_shopify",
            agentSessionToken: "mcp_session_test",
            apiBaseUrl: "https://api.trustysquire.test",
            machineToken: "tsm_test",
          },
        },
        `req_open_${mode}`,
      );
      expect(opened.observation).toMatchObject({
        status: "needs_owner_action",
        needsOwnerAction: {
          reason: "captcha_challenge_wall",
          kind: "hcaptcha",
          detail: "vision_unreadable",
          frameHost: "newassets.hcaptcha.com",
          shareUrl: `https://trustysquire.ai/t/${attemptId}`,
        },
      });
      expect(capturedUpstreamTicketUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/s\//);

      if (mode === "explicit_close") {
        // Explicit agent close before the owner opens the link -> API confirms revoked: true.
        await broker.closeSession(principal, { sessionId: opened.sessionId }, `req_close_${mode}`);
        await vi.waitFor(() => expect(driverClosed).toBe(true), { timeout: 3_000 });
        expect(revokedCalls).toEqual([{ attemptId, sessionId: opened.sessionId }]);
        expect(stderrLines.join("")).toContain(`revoked takeover ${attemptId}`);
        expect(resolveUnavailableReason(Date.now())).toBe("revoked");
        return;
      }

      // MCP client disconnects while owner is about to tap the Telegram link!
      await broker.disconnect(principal, true);

      // Takeover MUST NOT be revoked and browser tab/live share MUST stay alive.
      expect(revokedCalls).toHaveLength(0);
      expect(driverClosed).toBe(false);

      if (mode === "handback") {
        // Owner redeems the link, connects to the live share (200 OK), and hands back control.
        attemptState.redeemedAtMs = Date.now();
        const viewer = await openViewer(capturedUpstreamTicketUrl, "w=390&h=750&dpr=2&m=1&kb=0");
        cleanups.push(() => viewer.ws.close());
        await viewer.waitFor((m) => m.type === "frame");
        viewer.ws.send(JSON.stringify({ type: "handback" }));
        await vi.waitFor(() => expect(driverClosed).toBe(true), { timeout: 3_000 });
        expect(revokedCalls).toEqual([{ attemptId, sessionId: opened.sessionId }]);
        // API returned { revoked: false } because the attempt was already redeemed:
        // broker MUST NOT log "revoked takeover" as if it revoked the row.
        expect(stderrLines.join("")).toContain(
          `takeover revoke no-op ${attemptId} reason=handback`,
        );
        expect(stderrLines.join("")).not.toContain(`revoked takeover ${attemptId}`);
        // Reopening after redemption + handback MUST still report "redeemed", not "revoked".
        expect(resolveUnavailableReason(Date.now())).toBe("redeemed");
      } else if (mode === "expiry") {
        // Owner never opens link -> takeover expiry timer fires and cleans up locally WITHOUT revoking!
        await vi.waitFor(() => expect(driverClosed).toBe(true), { timeout: 3_000 });
        expect(revokedCalls).toHaveLength(0);
        expect(stderrLines.join("")).toContain(`takeover ended ${attemptId} reason=takeover_expired`);
        expect(stderrLines.join("")).not.toContain(`revoked takeover ${attemptId}`);
        // Reopening after broker expiry cleanup MUST report "expired", not "revoked".
        expect(resolveUnavailableReason(Date.now())).toBe("expired");
        // Once expired & cleaned up, the viewer ticket is gone (410/404).
        const afterExpiryRes = await fetch(capturedUpstreamTicketUrl);
        expect([404, 410]).toContain(afterExpiryRes.status);
      } else {
        // Stalled API revoke MUST NOT block local live-share / driver teardown,
        // and MUST NOT log false revocation success.
        const viewer = await openViewer(capturedUpstreamTicketUrl, "w=390&h=750&dpr=2&m=1&kb=0");
        cleanups.push(() => viewer.ws.close());
        await viewer.waitFor((m) => m.type === "frame");
        viewer.ws.send(JSON.stringify({ type: "handback" }));
        await vi.waitFor(() => expect(driverClosed).toBe(true), { timeout: 3_000 });
        await vi.waitFor(
          () => expect(stderrLines.join("")).toContain(`revoke takeover failed ${attemptId} reason=handback`),
          { timeout: 3_000 },
        );
        expect(stderrLines.join("")).not.toContain(`revoked takeover ${attemptId}`);
      }
    };

    await runScenario("handback");
    await runScenario("explicit_close");
    await runScenario("expiry");
    await runScenario("stalled_revoke");
  });

  it("preserves live takeover across caller abort during initial notify, populates active entry for coalesced waiters and handback, and cleans up real failures", async () => {
    const coord = new BrokerTakeoverCoordinator();
    const revokes: Array<{ attemptId: string; sessionId: string }> = [];
    let releaseNotify!: () => void;
    let notifyInFlight = false;
    let lastRequestedAttemptId = "";
    const api: TakeoverApiAdapter = {
      notifyHumanTakeover: async (input) => {
        notifyInFlight = true;
        lastRequestedAttemptId = input.attempt_id ?? "att_fallback";
        await new Promise<void>((resolve) => {
          releaseNotify = resolve;
        });
        return {
          sent: true,
          deduped: false,
          attempt_id: lastRequestedAttemptId,
          relay_url: `https://trustysquire.ai/t/${lastRequestedAttemptId}`,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          delivery: { channel: "telegram", status: "sent" },
        };
      },
      updateTakeoverUpstream: async () => undefined,
      revokeTakeover: async (attemptId, sessionId) => {
        revokes.push({ attemptId, sessionId });
        return { revoked: true };
      },
    };

    // (a) req.signal abort during initialNotifyTask preserves live entry, does not revoke,
    // populates attemptId/relayUrl on resolve, and delivers them to a coalesced waiter.
    const ownerAbort = new AbortController();
    const ownerPromise = coord.acquireOrCoalesce({
      accountId: "acct-r1",
      profileId: "/profiles/r1",
      sessionId: "sess-owner-r1",
      realOrigin: "https://accounts.shopify.com",
      service: "Shopify",
      notifyChannel: "auto",
      api,
      signal: ownerAbort.signal,
      startShare: async () => ({
        url: "https://r1.trycloudflare.com/s/11111111111111111111/",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        control: "human",
      }),
    });
    await vi.waitFor(() => expect(notifyInFlight).toBe(true));

    const waiterPromise = coord.acquireOrCoalesce({
      accountId: "acct-r1",
      profileId: "/profiles/r1",
      sessionId: "sess-waiter-r1",
      realOrigin: "https://admin.shopify.com",
      service: "Shopify",
      notifyChannel: "auto",
      api,
      startShare: async () => {
        throw new Error("should_not_start_second_share");
      },
    });

    ownerAbort.abort(new Error("turn_timeout"));
    await expect(ownerPromise).rejects.toThrow("turn_timeout");
    expect(revokes).toHaveLength(0);
    expect(coord.getActiveForSession("sess-owner-r1")).not.toBeNull();

    releaseNotify();
    const waiterResult = await waiterPromise;
    expect(waiterResult.coalesced).toBe(true);
    expect(waiterResult.ended).toBe(false);
    expect(waiterResult.attemptId).toBe(lastRequestedAttemptId);
    expect(waiterResult.relayUrl).toBe(`https://trustysquire.ai/t/${lastRequestedAttemptId}`);
    expect(coord.getActiveForSession("sess-owner-r1")?.attemptId).toBe(lastRequestedAttemptId);
    expect(revokes).toHaveLength(0);

    // (b) Subsequent genuine handback/close DOES revoke the populated attemptId.
    await coord.completeForSession("sess-owner-r1", { revoke: true, reason: "handback" });
    expect(revokes).toEqual([{ attemptId: lastRequestedAttemptId, sessionId: "sess-owner-r1" }]);
    expect(coord.getActiveForSession("sess-owner-r1")).toBeNull();

    // (b2) Genuine completeForSession while initialNotifyTask is still in flight still revokes both
    // pendingAttemptId and server-returned attempt_id and returns ended: true.
    revokes.length = 0;
    let releaseHandbackNotify!: () => void;
    let handbackNotifyStarted = false;
    let handbackPendingId = "";
    const handbackApi: TakeoverApiAdapter = {
      notifyHumanTakeover: async (input) => {
        handbackNotifyStarted = true;
        handbackPendingId = input.attempt_id ?? "";
        await new Promise<void>((resolve) => {
          releaseHandbackNotify = resolve;
        });
        return {
          sent: true,
          deduped: false,
          attempt_id: "att_server_coalesced_hb",
          relay_url: "https://trustysquire.ai/t/att_server_coalesced_hb",
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          delivery: { channel: "telegram", status: "sent" },
        };
      },
      updateTakeoverUpstream: async () => undefined,
      revokeTakeover: async (attemptId, sessionId) => {
        revokes.push({ attemptId, sessionId });
        return { revoked: true };
      },
    };
    const hbOwner = coord.acquireOrCoalesce({
      accountId: "acct-r1",
      profileId: "/profiles/r1-hb",
      sessionId: "sess-owner-hb",
      realOrigin: "https://accounts.shopify.com",
      service: "Shopify",
      notifyChannel: "auto",
      api: handbackApi,
      startShare: async () => ({
        url: "https://r1.trycloudflare.com/s/22222222222222222222/",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        control: "human",
      }),
    });
    await vi.waitFor(() => expect(handbackNotifyStarted).toBe(true));
    await coord.completeForSession("sess-owner-hb", { revoke: true, reason: "handback" });
    expect((await hbOwner).ended).toBe(true);
    releaseHandbackNotify();
    await vi.waitFor(() =>
      expect(revokes.map((r) => r.attemptId)).toContain("att_server_coalesced_hb"),
    );
    expect(revokes.map((r) => r.attemptId)).toContain(handbackPendingId);

    // (d1) startShare() failure cleans up entry and rejects coalesced waiter.
    let rejectStart!: (err: Error) => void;
    const failStartOwner = coord.acquireOrCoalesce({
      accountId: "acct-r1",
      profileId: "/profiles/r1-fail-start",
      sessionId: "sess-fail-start",
      realOrigin: "https://accounts.shopify.com",
      service: "Shopify",
      notifyChannel: "auto",
      api,
      startShare: () =>
        new Promise((_resolve, reject) => {
          rejectStart = reject;
        }),
    });
    const failStartWaiter = coord.acquireOrCoalesce({
      accountId: "acct-r1",
      profileId: "/profiles/r1-fail-start",
      sessionId: "sess-fail-start-w",
      realOrigin: "https://accounts.shopify.com",
      service: "Shopify",
      notifyChannel: "auto",
      api,
      startShare: async () => {
        throw new Error("should_not_run");
      },
    });
    rejectStart(new Error("tunnel_start_failed"));
    await expect(failStartOwner).rejects.toThrow("tunnel_start_failed");
    await expect(failStartWaiter).rejects.toThrow("tunnel_start_failed");
    expect(coord.getActiveForSession("sess-fail-start")).toBeNull();

    // (d2) Non-abort notifyHumanTakeover failure (API 500) still cleans up entry.
    const failingApi: TakeoverApiAdapter = {
      notifyHumanTakeover: async () => {
        throw new Error("api_500");
      },
      updateTakeoverUpstream: async () => undefined,
      revokeTakeover: async () => ({ revoked: true }),
    };
    await expect(
      coord.acquireOrCoalesce({
        accountId: "acct-r1",
        profileId: "/profiles/r1-api500",
        sessionId: "sess-api500",
        realOrigin: "https://accounts.shopify.com",
        service: "Shopify",
        notifyChannel: "auto",
        api: failingApi,
        startShare: async () => ({
          url: "https://r1.trycloudflare.com/s/33333333333333333333/",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          control: "human",
        }),
      }),
    ).rejects.toThrow("api_500");
    expect(coord.getActiveForSession("sess-api500")).toBeNull();

    // (e) initialNotifyTask rejection AFTER caller abort causes no unhandled rejection,
    // and leaves the live share upgradeable by a subsequent caller.
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => {
      unhandled.push(err);
    };
    process.on("unhandledRejection", onUnhandled);
    cleanups.push(() => {
      process.off("unhandledRejection", onUnhandled);
    });

    let rejectAfterAbort!: (err: Error) => void;
    let postAbortCalls = 0;
    const flakyApi: TakeoverApiAdapter = {
      notifyHumanTakeover: async (input) => {
        postAbortCalls += 1;
        if (postAbortCalls === 1) {
          return await new Promise((_resolve, reject) => {
            rejectAfterAbort = reject;
          });
        }
        const id = input.attempt_id ?? "att_retry_upgrade";
        return {
          sent: true,
          deduped: false,
          attempt_id: id,
          relay_url: `https://trustysquire.ai/t/${id}`,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          delivery: { channel: "telegram", status: "sent" },
        };
      },
      updateTakeoverUpstream: async () => undefined,
      revokeTakeover: async () => ({ revoked: true }),
    };
    const abort2 = new AbortController();
    const owner2 = coord.acquireOrCoalesce({
      accountId: "acct-r1",
      profileId: "/profiles/r1-post-abort-reject",
      sessionId: "sess-post-abort-reject",
      realOrigin: "https://accounts.shopify.com",
      service: "Shopify",
      notifyChannel: "auto",
      api: flakyApi,
      signal: abort2.signal,
      startShare: async () => ({
        url: "https://r1.trycloudflare.com/s/44444444444444444444/",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        control: "human",
      }),
    });
    await vi.waitFor(() => expect(postAbortCalls).toBe(1));
    abort2.abort(new Error("caller_timed_out"));
    await expect(owner2).rejects.toThrow("caller_timed_out");
    rejectAfterAbort(new Error("late_network_error"));
    await new Promise((r) => setTimeout(r, 30));
    expect(unhandled).toEqual([]);
    expect(coord.getActiveForSession("sess-post-abort-reject")).not.toBeNull();
    expect(coord.getActiveForSession("sess-post-abort-reject")?.attemptId).toBeUndefined();

    const upgraded = await coord.acquireOrCoalesce({
      accountId: "acct-r1",
      profileId: "/profiles/r1-post-abort-reject",
      sessionId: "sess-post-abort-upgrade",
      realOrigin: "https://accounts.shopify.com",
      service: "Shopify",
      notifyChannel: "auto",
      api: flakyApi,
      startShare: async () => {
        throw new Error("should_not_start_second_share");
      },
    });
    expect(upgraded.coalesced).toBe(true);
    expect(upgraded.sent).toBe(true);
    expect(upgraded.attemptId).toBeTruthy();
    expect(coord.getActiveForSession("sess-post-abort-reject")?.attemptId).toBe(upgraded.attemptId);

    expect(DEFAULT_REPL_RESOURCE_LIMITS.turnWallTimeoutMs).toBe(45_000);
    expect(DEFAULT_SESSION_RESOURCE_LIMITS.turnWallTimeoutMs).toBe(45_000);
    expect(DEFAULT_REPL_RESOURCE_LIMITS.turnCpuTimeoutMs).toBe(5_000);
    expect(DEFAULT_SESSION_RESOURCE_LIMITS.turnCpuTimeoutMs).toBe(5_000);
  });

  it("keeps Telegram handoff link redeemable when MCP client disconnects while notifyHumanTakeover is in flight", async () => {
    const prevLocalOnly = process.env.TRUSTY_SQUIRE_SHARE_LOCAL_ONLY;
    process.env.TRUSTY_SQUIRE_SHARE_LOCAL_ONLY = "1";
    cleanups.push(() => {
      if (prevLocalOnly === undefined) delete process.env.TRUSTY_SQUIRE_SHARE_LOCAL_ONLY;
      else process.env.TRUSTY_SQUIRE_SHARE_LOCAL_ONLY = prevLocalOnly;
    });

    const attempts = new Map<
      string,
      { revoked: boolean; upstreamTicketUrl: string; sessionId: string }
    >();
    const revokedIds: string[] = [];
    let notifyPaused = false;
    let releaseNotify!: () => void;
    let deliveredAttemptId = "";

    const mockApiServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const url = req.url ?? "/";

      if (req.method === "POST" && url === "/v1/notify/heightened-auth") {
        const body = JSON.parse(rawBody) as {
          attempt_id?: string;
          session_id: string;
          upstream_ticket_url: string;
        };
        const id = body.attempt_id ?? "att_disconnect_inflight";
        notifyPaused = true;
        await new Promise<void>((resolve) => {
          releaseNotify = resolve;
        });
        const existing = attempts.get(id);
        if (existing?.revoked === true) {
          res.writeHead(410, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "takeover_revoked", attempt_id: id }));
          return;
        }
        attempts.set(id, {
          revoked: false,
          upstreamTicketUrl: body.upstream_ticket_url,
          sessionId: body.session_id,
        });
        deliveredAttemptId = id;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            sent: true,
            deduped: false,
            attempt_id: id,
            relay_url: `https://trustysquire.ai/t/${id}`,
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            delivery: { channel: "telegram", status: "sent" },
          }),
        );
        return;
      }

      const revokeMatch = /^\/v1\/takeovers\/([^/]+)\/revoke$/.exec(url);
      if (req.method === "POST" && revokeMatch !== null) {
        const id = decodeURIComponent(revokeMatch[1]!);
        revokedIds.push(id);
        const rec = attempts.get(id);
        if (rec !== undefined) rec.revoked = true;
        else attempts.set(id, { revoked: true, upstreamTicketUrl: "", sessionId: "" });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, revoked: true, attempt_id: id }));
        return;
      }

      const openMatch = /^\/t\/([^/]+)\/open$/.exec(url);
      if (req.method === "POST" && openMatch !== null) {
        const id = decodeURIComponent(openMatch[1]!);
        const rec = attempts.get(id);
        if (rec === undefined || rec.revoked) {
          res.writeHead(410, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "revoked" }));
          return;
        }
        res.writeHead(303, { location: rec.upstreamTicketUrl });
        res.end();
        return;
      }

      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mockApiServer.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          mockApiServer.closeAllConnections?.();
          mockApiServer.close(() => resolve());
        }),
    );
    const mockApiBase = `http://127.0.0.1:${(mockApiServer.address() as AddressInfo).port}`;
    const httpApi = new ApiClient({
      apiBaseUrl: mockApiBase,
      registryBaseUrl: mockApiBase,
      agentSessionToken: "mcp_session_test",
      machineToken: "tsm_test",
    });

    const fake = createFakeDriver();
    const pageHandle = {
      contextId: asOpaqueContextId("ctx_r1"),
      pageId: asOpaquePageId("page_r1"),
      docGen: asDocumentGeneration(1),
    };
    const landingUrl = "https://accounts.shopify.com/start";
    const challengeUrl = "https://accounts.shopify.com/lookup";
    const origin = "https://accounts.shopify.com";
    let currentUrl = landingUrl;
    let triggerCaptcha = false;
    let driverClosed = false;
    fake.setPageMeta(pageHandle.pageId, "cdp-main", landingUrl, origin);

    const driverObj = fake.driver as unknown as Record<string, unknown>;
    driverObj.listPages = async () => [{ handle: pageHandle, url: currentUrl, origin }];
    driverObj.currentPage = async () => ({ handle: pageHandle, url: currentUrl, origin });
    driverObj.getPageOwnershipInfo = () => ({ targetId: "t_r1", openerTargetId: null });
    driverObj.beginActionLineage = () => () => ({ openedPages: [], closedPages: [] });
    driverObj.navigate = async (nextUrl: string) => {
      currentUrl = nextUrl;
      fake.setPageMeta(pageHandle.pageId, "cdp-main", currentUrl, origin);
    };
    driverObj.bindCeremonyGate = () => () => undefined;
    driverObj.close = async () => {
      driverClosed = true;
    };
    driverObj.attemptLocalCaptcha = async () =>
      triggerCaptcha
        ? {
            status: "needs_owner_action" as const,
            kind: "hcaptcha",
            reason: "captcha_unsolved" as const,
            attempts: 2,
            frameUrl: "https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html",
          }
        : { status: "none" as const };

    const broker = new OperatorBroker({
      registryBaseUrl: mockApiBase,
      squirewrightDriverFactory: async () => fake.driver,
      apiFactory: () => httpApi,
    });
    cleanups.push(() => broker.shutdown());

    const principal = { clientId: "client_r1_inflight", agentId: "agent-r1" };
    const account = {
      accountId: "acct_shopify",
      agentSessionToken: "mcp_session_test",
      apiBaseUrl: mockApiBase,
      machineToken: "tsm_test",
    };
    const opened = await broker.open(
      principal,
      { serviceUrl: landingUrl, ephemeral: true, account },
      "req_open_r1",
    );

    triggerCaptcha = true;
    const navRpc = broker.withRegisteredRequest(principal, "req_nav_r1", (signal) =>
      broker.rpc(
        principal,
        {
          rpcVersion: 1,
          sessionId: opened.sessionId,
          method: "page.navigate",
          params: { ...pageHandle, url: challengeUrl },
          account,
        },
        "req_nav_r1",
        signal,
      ),
    );
    let navOutcome: unknown = null;
    navRpc.then(
      (r) => {
        navOutcome = r;
      },
      (err) => {
        navOutcome = err;
      },
    );

    await vi.waitFor(
      () => {
        if (navOutcome !== null) {
          throw new Error(`navRpc settled early: ${JSON.stringify(navOutcome)}`);
        }
        expect(notifyPaused).toBe(true);
      },
      { timeout: 3_000 },
    );

    // Client disconnects while notifyHumanTakeover is in flight (aborts requestControllers
    // and triggers close("disconnect")).
    await broker.disconnect(principal, true);
    await navRpc.catch(() => undefined);

    // Release in-flight Telegram notification -> must NOT self-revoke and must defer teardown.
    releaseNotify();
    await vi.waitFor(() => expect(deliveredAttemptId).not.toBe(""), { timeout: 3_000 });
    await new Promise((r) => setTimeout(r, 50));

    expect(revokedIds).toEqual([]);
    expect(driverClosed).toBe(false);

    // Tapping the Telegram link immediately returns 303 to the live viewer (NOT 410) and opens 200 OK!
    const openRes = await fetch(`${mockApiBase}/t/${deliveredAttemptId}/open`, {
      method: "POST",
      redirect: "manual",
    });
    expect(openRes.status).toBe(303);
    const viewerUrl = openRes.headers.get("location")!;
    const viewer = await openViewer(viewerUrl, "w=390&h=750&dpr=2&m=1&kb=0");
    cleanups.push(() => viewer.ws.close());
    await viewer.waitFor((m) => m.type === "frame");

    // Genuine owner handback tears down the deferred session and revokes the delivered attemptId.
    viewer.ws.send(JSON.stringify({ type: "handback" }));
    await vi.waitFor(() => expect(driverClosed).toBe(true), { timeout: 3_000 });
    await vi.waitFor(() => expect(revokedIds).toContain(deliveredAttemptId), { timeout: 3_000 });
  });
});
