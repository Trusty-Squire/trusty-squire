import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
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
  saveCookieJournal,
} from "../../../cookie-journal.js";
import {
  BrokerTakeoverCoordinator,
  deriveRegistrableOrigin,
  type TakeoverApiAdapter,
} from "../../../broker/takeover-coordinator.js";
import { BrokerAuthority } from "../../../broker/authority.js";
import { ReplBrokerBridge, type ReplVaultProvider } from "../../../repl/broker-bridge.js";
import type { ReplDriverBackend } from "../../types.js";

function createFakeDriver() {
  const cdpEvents = new Map<string, Set<(params: Record<string, unknown>, sid?: string) => void>>();
  const lifecycleListeners = new Set<(event: SquirewrightPageLifecycleEvent) => void>();
  const dialogListeners = new Set<(pageId: OpaquePageId) => void>();
  const closeListeners = new Set<() => void>();
  const sentCdp: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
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
        if (method === "Page.getLayoutMetrics") {
          return { cssVisualViewport: { clientWidth: 1280, clientHeight: 720 } };
        }
        if (method === "Page.captureScreenshot") {
          return { data: Buffer.from("fake-jpeg-bytes").toString("base64") };
        }
        return {};
      },
      onEvent: (
        name: string,
        handler: (params: Record<string, unknown>, sid?: string) => void,
      ) => {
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
    emitScreencastFrame: (sid: string, data: string, sessionId = 1) => {
      for (const fn of cdpEvents.get("Page.screencastFrame") ?? []) {
        fn({ data, sessionId, metadata: { deviceWidth: 1280, deviceHeight: 720 } }, sid);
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

async function openViewer(shareUrl: string) {
  const res = await fetch(shareUrl);
  expect(res.status).toBe(200);
  const html = await res.text();
  const cookieHeader = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  const streamUrl = new URL("stream", shareUrl);
  streamUrl.protocol = "ws:";
  const origin = new URL(shareUrl).origin;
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
  return { res, html, cookieHeader, streamUrl, origin, ws, messages, waitFor };
}

describe("Model B Phase 1 — Live share security, popup adoption, cookie journal & coalescing", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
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
    // share.html includes verified origin bar, handback button, paste panel, and does NOT suppress Cmd/Ctrl+V.
    expect(viewer.html).toContain('id="origin-bar"');
    expect(viewer.html).toContain('id="handback"');
    expect(viewer.html).toContain('id="paste-panel"');
    expect(viewer.html).toContain('event.key.toLowerCase() === "v"');
    expect(viewer.html).toContain('data-handoff-base="https://trustysquire.ai"');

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
    const fake = createFakeDriver();
    const openerId = asOpaquePageId("p-opener");
    const popupId = asOpaquePageId("p-popup");
    const unownedId = asOpaquePageId("p-other");
    fake.setPageMeta(openerId, "cdp-opener", "https://app.example/login", "https://app.example");
    fake.setPageMeta(popupId, "cdp-popup", "https://accounts.google.com/o/oauth2", "https://accounts.google.com");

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

    const viewer = await openViewer(started.url);
    cleanups.push(() => viewer.ws.close());

    // Viewer clicks while atomic vault op is in flight -> control stays "agent" until atomic op completes.
    viewer.ws.send(JSON.stringify({ type: "pointer", phase: "down", button: "left", x: 0.5, y: 0.5 }));
    await new Promise((r) => setTimeout(r, 30));
    expect(provider.getControlState()).toBe("agent");

    releaseAtomic();
    const claimed = await viewer.waitFor((m) => m.type === "control" && m.state === "human");
    expect(claimed).toEqual({ type: "control", state: "human" });
    expect(provider.getControlState()).toBe("human");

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
    expect(viewer.messages.some((m) => m.type === "navigation" && m.origin === "https://sibling.example")).toBe(false);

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
    await new Promise((r) => setTimeout(r, 140));
    expect(provider.getControlState()).toBe("agent");
    expect(handbacks).toBe(1);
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
    ];
    saveCookieJournal(dir, cookies);
    expect(statSync(join(dir, ".squire-cookie-journal.key")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, ".squire-cookie-journal.enc")).mode & 0o777).toBe(0o600);

    const loaded = loadCookieJournal(dir);
    expect(loaded).not.toBeNull();
    expect(loaded!.cookies).toEqual(cookies);

    // Tampered ciphertext fails closed cleanly (returns null).
    writeFileSync(join(dir, ".squire-cookie-journal.enc"), Buffer.from("corrupted-bytes-123456789012345678901234567890"));
    expect(loadCookieJournal(dir)).toBeNull();

    // 30-second flush hold tracker extends graceful quit timeout right after handback.
    let nowMs = 1_000_000;
    const hold = new CookieFlushHoldTracker({ now: () => nowMs });
    expect(hold.isHoldActive()).toBe(false);
    expect(hold.effectiveGracefulQuitTimeoutMs(3_000)).toBe(3_000);
    hold.markHandback();
    expect(hold.isHoldActive()).toBe(true);
    expect(hold.effectiveGracefulQuitTimeoutMs(3_000)).toBe(30_000);
    nowMs += 31_000;
    expect(hold.isHoldActive()).toBe(false);
    expect(hold.effectiveGracefulQuitTimeoutMs(3_000)).toBe(3_000);
  });

  it("coalesces concurrent takeovers per (profile, registrableOrigin) and tears down idle quick tunnels", async () => {
    expect(deriveRegistrableOrigin("https://accounts.google.com/signin")).toBe("google.com");
    expect(deriveRegistrableOrigin("https://mail.google.com/mail")).toBe("google.com");
    expect(deriveRegistrableOrigin("https://login.shop.co.uk/auth")).toBe("shop.co.uk");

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

    const coordinator = new BrokerTakeoverCoordinator();
    const first = await coordinator.registerOrCoalesce({
      profileId: "default",
      sessionId: "sess-1",
      realOrigin: "https://accounts.google.com",
      service: "Google",
      upstreamTicketUrl: "https://t1.trycloudflare.com/s/11111111111111111111/",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      notifyChannel: "auto",
      api,
    });
    const second = await coordinator.registerOrCoalesce({
      profileId: "default",
      sessionId: "sess-2",
      realOrigin: "https://mail.google.com",
      service: "Google",
      upstreamTicketUrl: "https://t1.trycloudflare.com/s/22222222222222222222/",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      notifyChannel: "auto",
      api,
    });

    expect(first.coalesced).toBe(false);
    expect(second.coalesced).toBe(true);
    expect(second.attemptId).toBe(first.attemptId);
    expect(api.notifyHumanTakeover).toHaveBeenCalledTimes(1);

    let waiterWoke = false;
    const waiting = second.waitForCompletion().then(() => {
      waiterWoke = true;
    });
    await coordinator.completeForSession("sess-1", { revoke: true });
    await waiting;
    expect(waiterWoke).toBe(true);
    expect(api.revokeTakeover).toHaveBeenCalledWith("att_123456789012");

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
});
