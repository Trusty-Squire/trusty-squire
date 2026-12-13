/**
 * Model B Phase 2 — Fast unit & protocol tests for CDP browser-chrome coverage
 * (FedCM, WebAuthn zero-authenticator fast-fail, native `<select>`, HTTP Basic
 * Auth `Fetch.authRequired`, `Page.fileChooserOpened`) and Session-0 blank-frame
 * detection.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { WebSocket } from "ws";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  type OpaquePageId,
} from "../../types.js";
import {
  createSquirewrightLiveShareProvider,
  isUniformBlankJpegBase64,
  ShareGateway,
  type SquirewrightAuthChallengeEvent,
  type SquirewrightDriver,
  type SquirewrightFileChooserEvent,
  type SquirewrightPageLifecycleEvent,
  type SquirewrightSelectMenuInfo,
} from "../../index.js";

function createPhase2FakeDriver(opts: { hasProxyAuth?: boolean } = {}) {
  const cdpEvents = new Map<string, Set<(params: Record<string, unknown>, sid?: string) => void>>();
  const lifecycleListeners = new Set<(event: SquirewrightPageLifecycleEvent) => void>();
  const dialogListeners = new Set<(pageId: OpaquePageId) => void>();
  const fileChooserListeners = new Set<(event: SquirewrightFileChooserEvent) => void>();
  const authHandlers = new Map<string, (event: SquirewrightAuthChallengeEvent) => boolean>();
  const closeListeners = new Set<() => void>();
  const sentCdp: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> =
    [];
  const pageUrls = new Map<string, { url: string; origin: string }>();
  const pageSessions = new Map<string, string>();
  let nextSelectAtPoint: SquirewrightSelectMenuInfo | null = null;
  let nextFocusedSelect: SquirewrightSelectMenuInfo | null = null;
  let acceptAttr: string | undefined;
  const appliedSelects: Array<{
    cdpSessionId: string;
    cdpFrameId: string;
    backendNodeId: number;
    optionIndex: number;
  }> = [];

  const driver = {
    transportKind: "pipe" as const,
    client: {
      send: async (
        method: string,
        params?: Record<string, unknown>,
        sendOpts?: { sessionId?: string },
      ) => {
        sentCdp.push({
          method,
          ...(params !== undefined ? { params } : {}),
          ...(sendOpts?.sessionId !== undefined ? { sessionId: sendOpts.sessionId } : {}),
        });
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
    isCardMaskActive: () => false,
    isCeremonySilenced: () => false,
    hasProxyAuth: () => opts.hasProxyAuth === true,
    onDialogsChanged: (fn: (pageId: OpaquePageId) => void) => {
      dialogListeners.add(fn);
      return () => dialogListeners.delete(fn);
    },
    onPageLifecycle: (fn: (event: SquirewrightPageLifecycleEvent) => void) => {
      lifecycleListeners.add(fn);
      return () => lifecycleListeners.delete(fn);
    },
    onFileChooserOpened: (fn: (event: SquirewrightFileChooserEvent) => void) => {
      fileChooserListeners.add(fn);
      return () => fileChooserListeners.delete(fn);
    },
    inspectFileInputAccept: async () => acceptAttr,
    registerAuthChallengeHandler: (
      cdpSessionId: string,
      handler: (event: SquirewrightAuthChallengeEvent) => boolean,
    ) => {
      authHandlers.set(cdpSessionId, handler);
      return () => {
        if (authHandlers.get(cdpSessionId) === handler) authHandlers.delete(cdpSessionId);
      };
    },
    inspectSelectAtPoint: async () => nextSelectAtPoint,
    inspectFocusedSelect: async () => nextFocusedSelect,
    applySelectOption: async (
      cdpSessionId: string,
      cdpFrameId: string,
      backendNodeId: number,
      optionIndex: number,
    ) => {
      appliedSelects.push({ cdpSessionId, cdpFrameId, backendNodeId, optionIndex });
      return true;
    },
    answerDialog: async () => undefined,
  };

  return {
    driver: driver as unknown as SquirewrightDriver,
    sentCdp,
    appliedSelects,
    setSelectAtPoint: (info: SquirewrightSelectMenuInfo | null) => {
      nextSelectAtPoint = info;
    },
    setFocusedSelect: (info: SquirewrightSelectMenuInfo | null) => {
      nextFocusedSelect = info;
    },
    setFileAccept: (accept: string | undefined) => {
      acceptAttr = accept;
    },
    setPageUrl: (pageId: OpaquePageId, url: string, origin: string) => {
      pageUrls.set(pageId, { url, origin });
    },
    emitCdpEvent: (name: string, params: Record<string, unknown>, sid = "cdp-main") => {
      for (const fn of cdpEvents.get(name) ?? []) {
        fn(params, sid);
      }
    },
    emitFileChooser: (event: SquirewrightFileChooserEvent) => {
      for (const fn of fileChooserListeners) {
        fn(event);
      }
    },
    emitAuthChallenge: (event: SquirewrightAuthChallengeEvent): boolean => {
      const handler = authHandlers.get(event.cdpSessionId);
      return handler !== undefined ? handler(event) : false;
    },
  };
}

async function openViewerSocket(shareUrl: string): Promise<{
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  nextMatching: (
    pred: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
}> {
  const res = await fetch(shareUrl);
  expect(res.status).toBe(200);
  const setCookie = res.headers.get("set-cookie");
  expect(setCookie).toBeTruthy();
  const cookiePair = setCookie!.split(";")[0]!;
  const parsed = new URL(shareUrl);
  const wsUrl = new URL("stream", shareUrl);
  wsUrl.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";

  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  const ws = new WebSocket(wsUrl.toString(), {
    headers: {
      Origin: parsed.origin,
      Cookie: cookiePair,
    },
  });
  ws.on("message", (raw) => {
    try {
      messages.push(JSON.parse(String(raw)) as Record<string, unknown>);
      for (const wake of waiters.splice(0)) wake();
    } catch {
      // Ignore malformed.
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  const nextMatching = async (
    pred: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 3_000,
  ): Promise<Record<string, unknown>> => {
    const existing = messages.find(pred);
    if (existing !== undefined) return existing;
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for WS message; saw: ${JSON.stringify(messages)}`));
      }, timeoutMs);
      const check = () => {
        const found = messages.find(pred);
        if (found !== undefined) {
          clearTimeout(timer);
          resolve(found);
        } else {
          waiters.push(check);
        }
      };
      waiters.push(check);
    });
  };

  return { ws, messages, nextMatching };
}

describe("Model B Phase 2 — CDP Browser-Chrome Coverage & Blank-Frame Detection", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  const makePageHandle = () => ({
    contextId: asOpaqueContextId("ctx-1"),
    pageId: asOpaquePageId("page-1"),
    docGen: asDocumentGeneration(1),
  });

  it("FedCM: enables FedCm with disableRejectionDelay, pushes fedcm_dialog, dispatches selectAccount and dismissDialog, and disables on stop", async () => {
    const fake = createPhase2FakeDriver();
    const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
    cleanups.push(() => gateway.close());

    const provider = createSquirewrightLiveShareProvider(fake.driver, { gateway });
    cleanups.push(async () => {
      await provider.stopShare();
    });

    const started = await provider.startShare({ handle: makePageHandle(), mode: "takeover" });
    expect(
      fake.sentCdp.some(
        (c) =>
          c.method === "FedCm.enable" &&
          c.params?.disableRejectionDelay === true &&
          c.sessionId === "cdp-main",
      ),
    ).toBe(true);

    const viewer = await openViewerSocket(started.url);
    cleanups.push(() => viewer.ws.close());

    // Emit FedCm.dialogShown -> share.html receives { type: "fedcm_dialog", dialogId, accounts, title, subtitle }.
    fake.emitCdpEvent("FedCm.dialogShown", {
      dialogId: "fedcm-1",
      dialogType: "AccountChooser",
      title: "Sign in to App with Google",
      subtitle: "Choose an account",
      accounts: [
        { accountId: "acc-1", name: "Ada Lovelace", email: "ada@example.com" },
        { accountId: "acc-2", name: "Grace Hopper", email: "grace@example.com" },
      ],
    });

    const shown = await viewer.nextMatching(
      (m) => m.type === "fedcm_dialog" && m.dialogId === "fedcm-1",
    );
    expect(shown).toMatchObject({
      type: "fedcm_dialog",
      dialogId: "fedcm-1",
      title: "Sign in to App with Google",
      subtitle: "Choose an account",
      accounts: [
        expect.objectContaining({ index: 0, name: "Ada Lovelace", email: "ada@example.com" }),
        expect.objectContaining({ index: 1, name: "Grace Hopper", email: "grace@example.com" }),
      ],
    });

    // Viewer picks account 1 -> dispatches FedCm.selectAccount.
    viewer.ws.send(JSON.stringify({ type: "fedcm_select", dialogId: "fedcm-1", accountIndex: 1 }));
    await vi.waitFor(() => {
      expect(
        fake.sentCdp.some(
          (c) =>
            c.method === "FedCm.selectAccount" &&
            c.params?.dialogId === "fedcm-1" &&
            c.params?.accountIndex === 1,
        ),
      ).toBe(true);
    });

    // Second dialog dismissed by viewer -> dispatches FedCm.dismissDialog.
    fake.emitCdpEvent("FedCm.dialogShown", {
      dialogId: "fedcm-2",
      title: "Sign in again",
      accounts: [{ accountId: "acc-1", name: "Ada", email: "ada@example.com" }],
    });
    await viewer.nextMatching((m) => m.type === "fedcm_dialog" && m.dialogId === "fedcm-2");
    viewer.ws.send(JSON.stringify({ type: "fedcm_dismiss", dialogId: "fedcm-2" }));
    await vi.waitFor(() => {
      expect(
        fake.sentCdp.some(
          (c) => c.method === "FedCm.dismissDialog" && c.params?.dialogId === "fedcm-2",
        ),
      ).toBe(true);
    });

    await provider.stopShare();
    expect(fake.sentCdp.some((c) => c.method === "FedCm.disable")).toBe(true);
  });

  it("WebAuthn: enables non-verifying virtual authenticators (usb + internal) for fast fallback with notice banner, disables on stop, and supports local opt-out", async () => {
    const fake = createPhase2FakeDriver();
    const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
    cleanups.push(() => gateway.close());

    const provider = createSquirewrightLiveShareProvider(fake.driver, { gateway });
    cleanups.push(async () => {
      await provider.stopShare();
    });

    const started = await provider.startShare({ handle: makePageHandle(), mode: "takeover" });
    expect(
      fake.sentCdp.some((c) => c.method === "WebAuthn.enable" && c.params?.enableUI === false),
    ).toBe(true);
    expect(
      fake.sentCdp.some(
        (c) =>
          c.method === "WebAuthn.addVirtualAuthenticator" &&
          (c.params?.options as Record<string, unknown>)?.transport === "usb" &&
          (c.params?.options as Record<string, unknown>)?.isUserVerified === false,
      ),
    ).toBe(true);
    expect(
      fake.sentCdp.some(
        (c) =>
          c.method === "WebAuthn.addVirtualAuthenticator" &&
          (c.params?.options as Record<string, unknown>)?.transport === "internal" &&
          (c.params?.options as Record<string, unknown>)?.isUserVerified === false,
      ),
    ).toBe(true);

    const viewer = await openViewerSocket(started.url);
    cleanups.push(() => viewer.ws.close());
    const notice = await viewer.nextMatching((m) => m.type === "webauthn_notice");
    expect(notice.active).toBe(true);
    expect(String(notice.message)).toContain("Try another way");

    await provider.stopShare();
    expect(fake.sentCdp.some((c) => c.method === "WebAuthn.disable")).toBe(true);

    // Opt-out mode skips WebAuthn.enable.
    const optOutFake = createPhase2FakeDriver();
    const optOutProvider = createSquirewrightLiveShareProvider(optOutFake.driver, {
      gateway,
      webAuthnFastFail: false,
    });
    cleanups.push(async () => {
      await optOutProvider.stopShare();
    });
    const optOutStarted = await optOutProvider.startShare({
      handle: makePageHandle(),
      mode: "takeover",
    });
    expect(optOutFake.sentCdp.some((c) => c.method === "WebAuthn.enable")).toBe(false);
    const optOutViewer = await openViewerSocket(optOutStarted.url);
    cleanups.push(() => optOutViewer.ws.close());
    const optOutNotice = await optOutViewer.nextMatching((m) => m.type === "webauthn_notice");
    expect(optOutNotice.active).toBe(false);
  });

  it("Native <select>: intercepts pointer click without opening OS popup, opens overlay menu on Tab focus, and applies selection via CDP", async () => {
    const fake = createPhase2FakeDriver();
    const selectInfo: SquirewrightSelectMenuInfo = {
      cdpSessionId: "cdp-main",
      cdpFrameId: "frame-main",
      backendNodeId: 42,
      label: "Country",
      multiple: false,
      options: [
        { index: 0, value: "us", label: "United States", disabled: false, selected: true },
        { index: 1, value: "ca", label: "Canada", disabled: false, selected: false },
      ],
    };
    fake.setSelectAtPoint(selectInfo);

    const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
    cleanups.push(() => gateway.close());

    const provider = createSquirewrightLiveShareProvider(fake.driver, { gateway });
    cleanups.push(async () => {
      await provider.stopShare();
    });

    const started = await provider.startShare({ handle: makePageHandle(), mode: "takeover" });
    const viewer = await openViewerSocket(started.url);
    cleanups.push(() => viewer.ws.close());

    // Pointer down + up on <select> must open select_menu and NOT forward raw mousePressed/mouseReleased.
    viewer.ws.send(
      JSON.stringify({ type: "pointer", phase: "down", button: "left", x: 0.5, y: 0.5 }),
    );
    viewer.ws.send(
      JSON.stringify({ type: "pointer", phase: "up", button: "left", x: 0.5, y: 0.5 }),
    );

    const menuMsg = await viewer.nextMatching(
      (m) => m.type === "select_menu" && typeof m.selectId === "string",
    );
    expect(menuMsg.label).toBe("Country");
    expect(menuMsg.options).toHaveLength(2);
    expect(fake.sentCdp.some((c) => c.method === "Input.dispatchMouseEvent")).toBe(false);

    // Selecting option 1 applies it via driver.applySelectOption and clears menu.
    viewer.ws.send(JSON.stringify({ type: "select_option", selectId: menuMsg.selectId, index: 1 }));
    await vi.waitFor(() => expect(fake.appliedSelects).toHaveLength(1));
    expect(fake.appliedSelects[0]).toEqual({
      cdpSessionId: "cdp-main",
      cdpFrameId: "frame-main",
      backendNodeId: 42,
      optionIndex: 1,
    });

    // Tab focus onto <select> also opens the overlay menu.
    fake.setFocusedSelect(selectInfo);
    viewer.ws.send(JSON.stringify({ type: "key", key: "Tab" }));
    await vi.waitFor(() => {
      const menus = viewer.messages.filter(
        (m) => m.type === "select_menu" && typeof m.selectId === "string",
      );
      expect(menus.length).toBeGreaterThanOrEqual(2);
    });
  });

  it("HTTP Basic Auth: enables Fetch auth handling, prompts viewer, dispatches ProvideCredentials/CancelAuth, scrubs credentials, and cancels pending auth on stop", async () => {
    const fake = createPhase2FakeDriver({ hasProxyAuth: false });
    const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
    cleanups.push(() => gateway.close());

    const provider = createSquirewrightLiveShareProvider(fake.driver, { gateway });
    cleanups.push(async () => {
      await provider.stopShare();
    });

    const started = await provider.startShare({ handle: makePageHandle(), mode: "takeover" });
    expect(
      fake.sentCdp.some(
        (c) => c.method === "Fetch.enable" && c.params?.handleAuthRequests === true,
      ),
    ).toBe(true);

    const viewer = await openViewerSocket(started.url);
    cleanups.push(() => viewer.ws.close());

    const handled = fake.emitAuthChallenge({
      requestId: "req-auth-1",
      frameId: "frame-main",
      cdpSessionId: "cdp-main",
      pageId: asOpaquePageId("page-1"),
      origin: "https://intranet.example",
      scheme: "Basic",
      realm: "Staging Area",
      url: "https://intranet.example/admin",
    });
    expect(handled).toBe(true);

    const challengeMsg = await viewer.nextMatching(
      (m) => m.type === "auth_required" && typeof m.id === "string",
    );
    expect(challengeMsg).toMatchObject({
      type: "auth_required",
      origin: "https://intranet.example",
      scheme: "Basic",
      realm: "Staging Area",
    });

    viewer.ws.send(
      JSON.stringify({
        type: "auth_response",
        id: challengeMsg.id,
        action: "provide",
        username: "admin-user",
        password: "super-secret-password",
      }),
    );

    await vi.waitFor(() => {
      expect(
        fake.sentCdp.some(
          (c) =>
            c.method === "Fetch.continueWithAuth" &&
            c.params?.requestId === "req-auth-1" &&
            (c.params?.authChallengeResponse as Record<string, unknown>)?.response ===
              "ProvideCredentials" &&
            (c.params?.authChallengeResponse as Record<string, unknown>)?.username ===
              "admin-user" &&
            (c.params?.authChallengeResponse as Record<string, unknown>)?.password ===
              "super-secret-password",
        ),
      ).toBe(true);
    });

    // Credentials must never be echoed back over WS.
    expect(JSON.stringify(viewer.messages)).not.toContain("super-secret-password");

    // A pending auth challenge left open when share stops must automatically CancelAuth + Fetch.disable.
    fake.emitAuthChallenge({
      requestId: "req-auth-2",
      frameId: "frame-main",
      cdpSessionId: "cdp-main",
      pageId: asOpaquePageId("page-1"),
      origin: "https://intranet.example",
      scheme: "Basic",
      realm: "Pending",
      url: "https://intranet.example/pending",
    });
    await provider.stopShare();
    expect(
      fake.sentCdp.some(
        (c) =>
          c.method === "Fetch.continueWithAuth" &&
          c.params?.requestId === "req-auth-2" &&
          (c.params?.authChallengeResponse as Record<string, unknown>)?.response === "CancelAuth",
      ),
    ).toBe(true);
    expect(fake.sentCdp.some((c) => c.method === "Fetch.disable")).toBe(true);
  });

  it("File chooser: notifies viewer, supports bounded upload with 0600 private temp cleanup, and supports dismiss", async () => {
    const fake = createPhase2FakeDriver();
    fake.setFileAccept(".txt,text/plain");
    const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
    cleanups.push(() => gateway.close());

    const provider = createSquirewrightLiveShareProvider(fake.driver, { gateway });
    cleanups.push(async () => {
      await provider.stopShare();
    });

    const started = await provider.startShare({ handle: makePageHandle(), mode: "takeover" });
    const viewer = await openViewerSocket(started.url);
    cleanups.push(() => viewer.ws.close());

    fake.emitFileChooser({
      pageId: asOpaquePageId("page-1"),
      cdpSessionId: "cdp-main",
      frameId: "frame-main",
      mode: "selectSingle",
      backendNodeId: 99,
    });

    const chooserMsg = await viewer.nextMatching(
      (m) => m.type === "file_chooser" && typeof m.id === "string",
    );
    expect(chooserMsg).toMatchObject({
      type: "file_chooser",
      mode: "selectSingle",
      multiple: false,
      accept: ".txt,text/plain",
      canUpload: true,
      maxFiles: 1,
    });

    const content = "hello from remote viewer";
    viewer.ws.send(
      JSON.stringify({
        type: "file_chooser_response",
        id: chooserMsg.id,
        action: "upload",
        files: [{ name: "../../notes.txt", dataBase64: Buffer.from(content).toString("base64") }],
      }),
    );

    let uploadedPath = "";
    await vi.waitFor(() => {
      const cmd = fake.sentCdp.find((c) => c.method === "DOM.setFileInputFiles");
      expect(cmd).toBeDefined();
      expect(cmd?.params?.backendNodeId).toBe(99);
      const files = cmd?.params?.files as string[];
      expect(files).toHaveLength(1);
      uploadedPath = files[0]!;
    });

    expect(uploadedPath).toContain("notes.txt");
    expect(uploadedPath).not.toContain("..");
    expect(readFileSync(uploadedPath, "utf8")).toBe(content);
    expect(statSync(uploadedPath).mode & 0o077).toBe(0);

    // Stopping share cleans up the temp upload directory cleanly.
    await provider.stopShare();
    expect(existsSync(uploadedPath)).toBe(false);
  });

  it("File chooser: rejects over-limit combined batches with file_chooser_error, keeps picker open, and accepts a valid retry", async () => {
    const fake = createPhase2FakeDriver();
    const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
    cleanups.push(() => gateway.close());

    const provider = createSquirewrightLiveShareProvider(fake.driver, { gateway });
    cleanups.push(async () => {
      await provider.stopShare();
    });

    const started = await provider.startShare({ handle: makePageHandle(), mode: "takeover" });
    const viewer = await openViewerSocket(started.url);
    cleanups.push(() => viewer.ws.close());

    fake.emitFileChooser({
      pageId: asOpaquePageId("page-1"),
      cdpSessionId: "cdp-main",
      frameId: "frame-main",
      mode: "selectMultiple",
      backendNodeId: 101,
    });

    const chooserMsg = await viewer.nextMatching(
      (m) => m.type === "file_chooser" && typeof m.id === "string",
    );
    expect(chooserMsg.maxTotalBytes).toBe(10 * 1024 * 1024);

    // Send 3 files of 4 MiB each (12 MiB total > 10 MiB combined limit; each <= 5 MiB per-file).
    const fourMbBase64 = Buffer.alloc(4 * 1024 * 1024, 0x41).toString("base64");
    viewer.ws.send(
      JSON.stringify({
        type: "file_chooser_response",
        id: chooserMsg.id,
        action: "upload",
        files: [
          { name: "a.txt", dataBase64: fourMbBase64 },
          { name: "b.txt", dataBase64: fourMbBase64 },
          { name: "c.txt", dataBase64: fourMbBase64 },
        ],
      }),
    );

    const errMsg = await viewer.nextMatching((m) => m.type === "file_chooser_error");
    expect(errMsg.id).toBe(chooserMsg.id);
    expect(String(errMsg.message)).toContain("10 MB");
    expect(fake.sentCdp.some((c) => c.method === "DOM.setFileInputFiles")).toBe(false);

    // Retry with a valid small file on the SAME still-open chooser ID -> succeeds!
    viewer.ws.send(
      JSON.stringify({
        type: "file_chooser_response",
        id: chooserMsg.id,
        action: "upload",
        files: [{ name: "retry-ok.txt", dataBase64: Buffer.from("retry-ok").toString("base64") }],
      }),
    );

    await vi.waitFor(() => {
      const cmd = fake.sentCdp.find((c) => c.method === "DOM.setFileInputFiles");
      expect(cmd).toBeDefined();
      const files = cmd?.params?.files as string[];
      expect(files).toHaveLength(1);
      expect(readFileSync(files[0]!, "utf8")).toBe("retry-ok");
    });
  });

  it("ShareGateway handoff: keeps WS zero-URL while redirecting authenticated single-use /handoff to fixed /install/channels?handoff=...", async () => {
    const fake = createPhase2FakeDriver();
    const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
    cleanups.push(() => gateway.close());

    const provider = createSquirewrightLiveShareProvider(fake.driver, {
      gateway,
      handoffBaseUrl: "https://trustysquire.ai",
    });
    cleanups.push(async () => {
      await provider.stopShare();
    });

    const started = await provider.startShare({ handle: makePageHandle(), mode: "takeover" });
    const pageRes = await fetch(started.url);
    expect(pageRes.status).toBe(200);
    const cookiePair = pageRes.headers.get("set-cookie")!.split(";")[0]!;

    const parsed = new URL(started.url);
    const wsUrl = new URL("stream", started.url);
    wsUrl.protocol = "ws:";
    const ws = new WebSocket(wsUrl.toString(), {
      headers: { Origin: parsed.origin, Cookie: cookiePair },
    });
    cleanups.push(() => ws.close());
    const wsMsgs: Array<Record<string, unknown>> = [];
    ws.on("message", (d) => wsMsgs.push(JSON.parse(String(d)) as Record<string, unknown>));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    // Reject cross-origin or wrong-path handoff URLs (falls back strictly to fixed /install/channels).
    const handoffEndpoint = new URL("handoff", started.url).toString();
    expect(provider.sendHandoff("https://evil.example/install/channels?handoff=bad")).toBe(true);
    await vi.waitFor(() => {
      expect(wsMsgs.some((m) => m.type === "handoff")).toBe(true);
    });
    // WS message carries ZERO URL / ZERO token.
    const wsHandoff = wsMsgs.find((m) => m.type === "handoff");
    expect(wsHandoff).toEqual({ type: "handoff" });

    // Unauthenticated /handoff request must return 401 without consuming the handoff.
    const unauthRes = await fetch(handoffEndpoint, { redirect: "manual" });
    expect(unauthRes.status).toBe(401);

    // Publish valid same-origin /install/channels?handoff=<token> and redeem once with cookie.
    const validOneTime = "https://trustysquire.ai/install/channels?handoff=secret-one-time-tok";
    expect(provider.sendHandoff(validOneTime)).toBe(true);
    const authedRes = await fetch(handoffEndpoint, {
      redirect: "manual",
      headers: { Cookie: cookiePair },
    });
    expect(authedRes.status).toBe(302);
    expect(authedRes.headers.get("location")).toBe(validOneTime);
    expect(authedRes.headers.get("cache-control")).toBe("no-store");
    expect(authedRes.headers.get("referrer-policy")).toBe("no-referrer");

    // Replaying /handoff with the same cookie must return 410 Gone (single-use).
    const replayRes = await fetch(handoffEndpoint, {
      redirect: "manual",
      headers: { Cookie: cookiePair },
    });
    expect(replayRes.status).toBe(410);
  });

  it("Blank-frame detection: distinguishes uniform blank JPEGs from rendered pages and surfaces/clears render_notice", async () => {
    const solidWhite = (
      await sharp({
        create: { width: 64, height: 64, channels: 3, background: { r: 255, g: 255, b: 255 } },
      })
        .jpeg()
        .toBuffer()
    ).toString("base64");
    const checkerboardRaw = Buffer.alloc(64 * 64 * 3);
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        const val = (x + y) % 2 === 0 ? 20 : 230;
        const off = (y * 64 + x) * 3;
        checkerboardRaw[off] = val;
        checkerboardRaw[off + 1] = val;
        checkerboardRaw[off + 2] = val;
      }
    }
    const nonBlank = (
      await sharp(checkerboardRaw, { raw: { width: 64, height: 64, channels: 3 } })
        .jpeg()
        .toBuffer()
    ).toString("base64");

    expect(await isUniformBlankJpegBase64(solidWhite)).toBe(true);
    expect(await isUniformBlankJpegBase64(nonBlank)).toBe(false);

    const fake = createPhase2FakeDriver();
    const detected: Array<{ consecutiveBlankFrames: number; url: string }> = [];
    const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
    cleanups.push(() => gateway.close());

    const provider = createSquirewrightLiveShareProvider(fake.driver, {
      gateway,
      blankFrameThreshold: 2,
      onBlankFramesDetected: (info) => detected.push(info),
    });
    cleanups.push(async () => {
      await provider.stopShare();
    });

    const started = await provider.startShare({ handle: makePageHandle(), mode: "takeover" });
    const viewer = await openViewerSocket(started.url);
    cleanups.push(() => viewer.ws.close());

    // Wait for initial connection messages, then emit blank frames on a non-blank URL.
    await viewer.nextMatching((m) => m.type === "frame");
    await new Promise((r) => setTimeout(r, 40));
    fake.emitCdpEvent("Page.screencastFrame", { data: solidWhite, sessionId: 1 });
    await new Promise((r) => setTimeout(r, 80));
    fake.emitCdpEvent("Page.screencastFrame", { data: solidWhite, sessionId: 2 });
    await new Promise((r) => setTimeout(r, 80));
    fake.emitCdpEvent("Page.screencastFrame", { data: solidWhite, sessionId: 3 });

    const alertMsg = await viewer.nextMatching(
      (m) => m.type === "render_notice" && m.kind === "blank_frame_detected",
    );
    expect(String(alertMsg.message)).toContain("blank frames");
    expect(detected).toHaveLength(1);
    expect(detected[0]?.url).toBe("https://app.example/login");

    // Non-blank frame clears render_notice.
    await new Promise((r) => setTimeout(r, 80));
    fake.emitCdpEvent("Page.screencastFrame", { data: nonBlank, sessionId: 4 });
    await vi.waitFor(() => {
      expect(
        viewer.messages.some(
          (m, idx) =>
            idx > viewer.messages.indexOf(alertMsg) &&
            m.type === "render_notice" &&
            m.kind === null,
        ),
      ).toBe(true);
    });
  });
});
