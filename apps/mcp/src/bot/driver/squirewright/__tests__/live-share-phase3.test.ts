import { describe, expect, it, vi } from "vitest";
import {
  normalizeAllowedCookieOrigins,
  type BrokerCapabilities,
} from "../../../broker/protocol.js";
import { OperatorForwarder, type OperatorRpcTransport } from "../../../broker/forwarder.js";
import { openSession, BrokerRefusal } from "../../../../client.js";
import { createSquirewrightLiveShareProvider } from "../live-share.js";
import { ShareGateway } from "../share-gateway.js";
import { asDocumentGeneration, asOpaqueContextId, asOpaquePageId } from "../../types.js";
import { RawCdpClient, type CdpTransport } from "../cdp-client.js";
import { SquirewrightDriver } from "../driver.js";
import { SquirewrightSessionView } from "../session-view.js";
import type { LaunchedSquirewrightChrome } from "../launcher.js";

describe("Model B Phase 3 — allowedCookieOrigins validation & Fetch composition", () => {
  it("normalizes and deduplicates valid http/https origins and allows empty allowlist", () => {
    expect(normalizeAllowedCookieOrigins([])).toEqual([]);
    expect(
      normalizeAllowedCookieOrigins([
        "https://App.Example.COM/some/path?ignored=1",
        "https://app.example.com/",
        "http://127.0.0.1:4321",
      ]),
    ).toEqual(["https://app.example.com", "http://127.0.0.1:4321"]);
  });

  it("rejects malformed, non-http(s), empty, or credential-bearing origins", () => {
    expect(() => normalizeAllowedCookieOrigins([""])).toThrow(/non-empty/);
    expect(() => normalizeAllowedCookieOrigins(["not-a-url"])).toThrow(/Invalid/);
    expect(() => normalizeAllowedCookieOrigins(["javascript:alert(1)"])).toThrow(/http: or https:/);
    expect(() => normalizeAllowedCookieOrigins(["file:///etc/passwd"])).toThrow(/http: or https:/);
    expect(() => normalizeAllowedCookieOrigins(["https://user:pass@example.com"])).toThrow(
      /credentials/,
    );
  });

  it("validates allowedCookieOrigins in openSession() before calling transport and forwards normalized origins", async () => {
    const openReplSession = vi.fn(async () => ({
      sessionId: "sess_allowed_1",
      observation: { session_id: "sess_allowed_1", url: "https://app.example.com" },
    }));
    const transport: OperatorRpcTransport = {
      capabilities: async (): Promise<BrokerCapabilities> => ({
        rpcV1: true,
        multiSessionV1: true,
        clientSdkV1: true,
      }),
      assertRpcV1: async () => undefined,
      rpc: async () => ({
        rpcVersion: 1,
        ok: true,
        result: {},
        receipt: {
          version: 1,
          callId: "c1",
          method: "browser.currentPage",
          status: "ok",
          principal: { agentId: "a", clientId: "c" },
          startedAt: 0,
          finishedAt: 0,
        },
      }),
      abortRpc: async () => undefined,
      createRpcClient: async () => ({ call: vi.fn(), abort: vi.fn() }),
      openReplSession,
      closeReplSession: async () => ({ closed: true }),
      hasSession: () => true,
      defaultSessionId: () => "sess_allowed_1",
    };

    await expect(
      openSession({
        url: "https://app.example.com",
        allowedCookieOrigins: ["javascript:alert(1)"],
        transport,
      }),
    ).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(openReplSession).not.toHaveBeenCalled();

    const sess = await openSession({
      url: "https://app.example.com",
      allowedCookieOrigins: ["https://App.Example.COM/foo", "https://app.example.com"],
      transport,
    });
    expect(openReplSession).toHaveBeenCalledWith(
      "https://app.example.com",
      expect.any(String),
      undefined,
      undefined,
      expect.objectContaining({
        allowedCookieOrigins: ["https://app.example.com"],
      }),
    );
    await sess.close();
  });

  it("fails fast in OperatorForwarder when allowedCookieOrigins is passed to a broker lacking clientSdkV1", async () => {
    const forwarder = new OperatorForwarder("/tmp/nonexistent.sock", {
      bind: async () => null,
    });
    // Stub ensureClient directly to simulate an older broker without clientSdkV1.
    (
      forwarder as unknown as {
        ensureClient: () => Promise<{
          welcome: { capabilities: BrokerCapabilities };
          call: ReturnType<typeof vi.fn>;
          abort: ReturnType<typeof vi.fn>;
        }>;
      }
    ).ensureClient = async () => ({
      welcome: { capabilities: { rpcV1: true, multiSessionV1: true, clientSdkV1: false } },
      call: vi.fn(),
      abort: vi.fn(),
    });

    await expect(
      forwarder.openReplSession("https://app.example.com", "req-1", undefined, undefined, {
        allowedCookieOrigins: ["https://app.example.com"],
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof BrokerRefusal && err.code === "broker_upgrade_required",
    );
  });

  it("preserves Fetch.enable (handleAuthRequests: false) instead of Fetch.disable when live-share stops on a session with allowedCookieOrigins", async () => {
    const sentCdp: Array<{
      method: string;
      params: Record<string, unknown> | undefined;
      sessionId: string | undefined;
    }> = [];
    const fakeDriver = {
      client: {
        isClosed: false,
        send: vi.fn(
          async (
            method: string,
            params?: Record<string, unknown>,
            opts?: { sessionId?: string },
          ) => {
            sentCdp.push({ method, params, sessionId: opts?.sessionId });
            if (method === "WebAuthn.addVirtualAuthenticator") {
              return { authenticatorId: `auth_${sentCdp.length}` };
            }
            return {};
          },
        ),
        onEvent: vi.fn(() => () => undefined),
        onClose: vi.fn(() => () => undefined),
      },
      getPageCdpSessionId: vi.fn(() => "cdp_sess_1"),
      getPageUrlAndOrigin: vi.fn(() => ({
        url: "https://app.example.test/",
        origin: "https://app.example.test",
      })),
      pendingDialogs: vi.fn(() => []),
      maskOutput: (s: string) => s,
      getPageOwnershipInfo: vi.fn(() => ({ targetId: "target_1", openerTargetId: null })),
      ensureDedicatedShareWindow: vi.fn(async () => undefined),
      hasProxyAuth: vi.fn(() => false),
      hasAllowedCookieOriginsForSession: vi.fn(() => true),
      registerAuthChallengeHandler: vi.fn(() => () => undefined),
      onPageLifecycle: vi.fn(() => () => undefined),
      onFileChooserOpened: vi.fn(() => () => undefined),
      onDialogsChanged: vi.fn(() => () => undefined),
      isCardMaskActive: vi.fn(() => false),
      isCeremonySilenced: vi.fn(() => false),
      listPendingDialogs: vi.fn(async () => []),
      listPages: vi.fn(async () => [
        {
          handle: {
            contextId: asOpaqueContextId("ctx_1"),
            pageId: asOpaquePageId("page_1"),
            docGen: asDocumentGeneration(1),
          },
          url: "https://app.example.test/",
          origin: "https://app.example.test",
          title: "App",
        },
      ]),
    } as unknown as SquirewrightDriver;

    const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
    try {
      const provider = createSquirewrightLiveShareProvider(fakeDriver, { gateway });
      await provider.startShare({
        handle: {
          contextId: asOpaqueContextId("ctx_1"),
          pageId: asOpaquePageId("page_1"),
          docGen: asDocumentGeneration(1),
        },
        mode: "takeover",
      });
      await provider.stopShare();

      expect(sentCdp.some((c) => c.method === "Fetch.disable")).toBe(false);
      expect(
        sentCdp.some(
          (c) =>
            c.method === "Fetch.enable" &&
            c.params?.handleAuthRequests === false &&
            Array.isArray(c.params?.patterns),
        ),
      ).toBe(true);
    } finally {
      await gateway.close();
    }
  });
});

interface RecordedCdpCommand {
  id: number;
  method: string;
  params: Record<string, unknown> | undefined;
  sessionId: string | undefined;
}

class ProgrammableCdpTransport implements CdpTransport {
  readonly commands: RecordedCdpCommand[] = [];
  private onMsg: ((msg: string) => void) | null = null;
  private onCls: ((err?: Error) => void) | null = null;
  private handler: (cmd: RecordedCdpCommand) => void;

  constructor(handler: (cmd: RecordedCdpCommand, transport: ProgrammableCdpTransport) => void) {
    this.handler = (cmd) => handler(cmd, this);
  }

  send(message: string): void {
    const parsed = JSON.parse(message) as {
      id: number;
      method: string;
      params?: Record<string, unknown>;
      sessionId?: string;
    };
    const cmd: RecordedCdpCommand = {
      id: parsed.id,
      method: parsed.method,
      params: parsed.params,
      sessionId: parsed.sessionId,
    };
    this.commands.push(cmd);
    queueMicrotask(() => this.handler(cmd));
  }

  onMessage(handler: (message: string) => void): void {
    this.onMsg = handler;
  }

  onClose(handler: (error?: Error) => void): void {
    this.onCls = handler;
  }

  replyOk(id: number, result: Record<string, unknown> = {}): void {
    this.onMsg?.(JSON.stringify({ id, result }));
  }

  replyError(id: number, message: string, code = -32000): void {
    this.onMsg?.(JSON.stringify({ id, error: { code, message } }));
  }

  emitEvent(method: string, params: Record<string, unknown>, sessionId?: string): void {
    this.onMsg?.(
      JSON.stringify({
        method,
        params,
        ...(sessionId !== undefined ? { sessionId } : {}),
      }),
    );
  }

  async close(): Promise<void> {
    this.onCls?.();
  }
}

async function createFakeDriver(
  customHandler?: (cmd: RecordedCdpCommand, transport: ProgrammableCdpTransport) => boolean,
  options: { transportKind?: "pipe" | "websocket"; attachOnlyOwned?: boolean } = {},
): Promise<{ driver: SquirewrightDriver; transport: ProgrammableCdpTransport }> {
  const transport = new ProgrammableCdpTransport((cmd, t) => {
    if (customHandler?.(cmd, t) === true) return;
    if (cmd.method === "Target.getTargets") {
      t.replyOk(cmd.id, {
        targetInfos: [
          {
            targetId: "t_main",
            type: "page",
            url: "https://allowed.test/",
            title: "Main",
            attached: false,
          },
        ],
      });
      return;
    }
    if (cmd.method === "Target.attachToTarget") {
      t.replyOk(cmd.id, { sessionId: `sess_${String(cmd.params?.targetId ?? "main")}` });
      return;
    }
    if (cmd.method === "Page.getFrameTree") {
      t.replyOk(cmd.id, {
        frameTree: {
          frame: {
            id: `frame_${cmd.sessionId ?? "main"}`,
            url: "https://allowed.test/",
            securityOrigin: "https://allowed.test",
          },
        },
      });
      return;
    }
    if (cmd.method === "Target.closeTarget") {
      const targetId = String(cmd.params?.targetId ?? "");
      t.replyOk(cmd.id, { success: true });
      t.emitEvent("Target.targetDestroyed", { targetId });
      return;
    }
    t.replyOk(cmd.id, {});
  });
  const client = new RawCdpClient(transport, { defaultTimeoutMs: 5_000 });
  const launcher = {
    client,
    transportKind: options.transportKind ?? ("pipe" as const),
    locale: "en-US",
    timezoneId: "UTC",
    proxy: null,
    egressGeo: null,
    process: null,
    close: async () => {
      await client.close();
    },
  } as unknown as LaunchedSquirewrightChrome;
  const driver = await SquirewrightDriver.createFromLauncher(
    launcher,
    options.attachOnlyOwned === true ? { attachOnlyOwned: true } : undefined,
  );
  return { driver, transport };
}

describe("Model B Phase 3 — fail-closed cookie interception lifecycle", () => {
  it("fails closed (closes target and throws) when Fetch.enable rejects during setPageAllowedCookieOrigins", async () => {
    const { driver, transport } = await createFakeDriver((cmd, t) => {
      if (cmd.method === "Fetch.enable") {
        t.replyError(cmd.id, "Fetch domain unavailable");
        return true;
      }
      return false;
    });
    const page = await driver.currentPage();

    await expect(
      driver.setPageAllowedCookieOrigins(page.handle.pageId, ["https://allowed.test"]),
    ).rejects.toThrow(/allowed_cookie_origins_interception_failed/);

    expect(
      transport.commands.some(
        (c) => c.method === "Target.closeTarget" && c.params?.targetId === "t_main",
      ),
    ).toBe(true);
    await expect(driver.listPages()).resolves.toEqual([]);
    await driver.close();
  });

  it("pauses auto-attached popups and OOPIFs and arms Fetch.enable strictly before Runtime.runIfWaitingForDebugger", async () => {
    const events: string[] = [];
    const { driver, transport } = await createFakeDriver((cmd, t) => {
      if (
        cmd.method === "Target.setAutoAttach" ||
        cmd.method === "Fetch.enable" ||
        cmd.method === "Runtime.runIfWaitingForDebugger"
      ) {
        const sid = cmd.sessionId ?? "browser";
        const waitFlag =
          cmd.method === "Target.setAutoAttach"
            ? `:wait=${String(cmd.params?.waitForDebuggerOnStart)}`
            : "";
        events.push(`${sid}:${cmd.method}${waitFlag}`);
      }
      if (
        cmd.method === "Fetch.enable" &&
        (cmd.sessionId === "sess_popup" || cmd.sessionId === "sess_oopif")
      ) {
        // Delay Fetch.enable resolution slightly to prove Runtime.runIfWaitingForDebugger waits for it.
        setTimeout(() => t.replyOk(cmd.id, {}), 20);
        return true;
      }
      return false;
    });
    const page = await driver.currentPage();
    await driver.setPageAllowedCookieOrigins(page.handle.pageId, ["https://allowed.test"]);

    expect(events).toContain("browser:Target.setAutoAttach:wait=true");
    expect(events).toContain("sess_t_main:Target.setAutoAttach:wait=true");

    // Simulate Chromium pausing a new popup from the scoped page.
    transport.emitEvent("Target.attachedToTarget", {
      sessionId: "sess_popup",
      waitingForDebugger: true,
      targetInfo: {
        targetId: "t_popup",
        type: "page",
        openerId: "t_main",
        url: "https://disallowed.test/first-request",
        title: "",
      },
    });

    // Simulate Chromium pausing a new OOPIF inside the scoped page.
    transport.emitEvent(
      "Target.attachedToTarget",
      {
        sessionId: "sess_oopif",
        waitingForDebugger: true,
        targetInfo: {
          targetId: "t_oopif",
          type: "iframe",
          url: "https://disallowed.test/iframe-first",
          title: "",
        },
      },
      "sess_t_main",
    );

    await vi.waitFor(() => {
      expect(events).toContain("sess_popup:Runtime.runIfWaitingForDebugger");
      expect(events).toContain("sess_oopif:Runtime.runIfWaitingForDebugger");
    });

    expect(events.indexOf("sess_popup:Fetch.enable")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("sess_popup:Fetch.enable")).toBeLessThan(
      events.indexOf("sess_popup:Runtime.runIfWaitingForDebugger"),
    );
    expect(events.indexOf("sess_popup:Target.setAutoAttach:wait=true")).toBeLessThan(
      events.indexOf("sess_popup:Runtime.runIfWaitingForDebugger"),
    );

    expect(events.indexOf("sess_oopif:Fetch.enable")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("sess_oopif:Fetch.enable")).toBeLessThan(
      events.indexOf("sess_oopif:Runtime.runIfWaitingForDebugger"),
    );
    expect(events.indexOf("sess_oopif:Target.setAutoAttach:wait=true")).toBeLessThan(
      events.indexOf("sess_oopif:Runtime.runIfWaitingForDebugger"),
    );

    await driver.close();
  });

  it("never resumes a paused scoped popup or OOPIF when Fetch.enable fails (fails closed by closing target)", async () => {
    const { driver, transport } = await createFakeDriver((cmd, t) => {
      if (
        cmd.method === "Fetch.enable" &&
        (cmd.sessionId === "sess_bad_popup" || cmd.sessionId === "sess_bad_oopif")
      ) {
        t.replyError(cmd.id, "Fetch.enable refused");
        return true;
      }
      return false;
    });
    const page = await driver.currentPage();
    await driver.setPageAllowedCookieOrigins(page.handle.pageId, ["https://allowed.test"]);

    transport.emitEvent("Target.attachedToTarget", {
      sessionId: "sess_bad_popup",
      waitingForDebugger: true,
      targetInfo: {
        targetId: "t_bad_popup",
        type: "page",
        openerId: "t_main",
        url: "https://disallowed.test/secret",
        title: "",
      },
    });

    await vi.waitFor(() => {
      expect(
        transport.commands.some(
          (c) => c.method === "Target.closeTarget" && c.params?.targetId === "t_bad_popup",
        ),
      ).toBe(true);
    });
    expect(
      transport.commands.some(
        (c) => c.method === "Runtime.runIfWaitingForDebugger" && c.sessionId === "sess_bad_popup",
      ),
    ).toBe(false);

    // Now test a failing OOPIF under the scoped main page -> closes the scoped main page without resuming the OOPIF.
    transport.emitEvent(
      "Target.attachedToTarget",
      {
        sessionId: "sess_bad_oopif",
        waitingForDebugger: true,
        targetInfo: {
          targetId: "t_bad_oopif",
          type: "iframe",
          url: "https://disallowed.test/frame",
          title: "",
        },
      },
      "sess_t_main",
    );

    await vi.waitFor(() => {
      expect(
        transport.commands.some(
          (c) => c.method === "Target.closeTarget" && c.params?.targetId === "t_main",
        ),
      ).toBe(true);
    });
    expect(
      transport.commands.some(
        (c) => c.method === "Runtime.runIfWaitingForDebugger" && c.sessionId === "sess_bad_oopif",
      ),
    ).toBe(false);

    await driver.close();
  });

  it("keeps cookie interception active throughout session teardown until Target.targetDestroyed (never sends Fetch.disable before close)", async () => {
    let finishCloseTarget: (() => void) | null = null;
    const { driver, transport } = await createFakeDriver((cmd, t) => {
      if (cmd.method === "Target.closeTarget" && cmd.params?.targetId === "t_main") {
        finishCloseTarget = () => {
          t.replyOk(cmd.id, { success: true });
          t.emitEvent("Target.detachedFromTarget", { sessionId: "sess_t_main" });
          t.emitEvent("Target.targetDestroyed", { targetId: "t_main" });
        };
        return true;
      }
      return false;
    });
    const page = await driver.currentPage();
    const origins = new Set(["https://allowed.test"]);
    await driver.setPageAllowedCookieOrigins(page.handle.pageId, origins);
    const view = new SquirewrightSessionView(driver, page.handle.pageId, origins);

    const closePromise = view.closeOwnedPages();
    await vi.waitFor(() => {
      expect(finishCloseTarget).not.toBeNull();
    });

    // Fetch.disable MUST NOT have been sent before Target.closeTarget.
    expect(transport.commands.some((c) => c.method === "Fetch.disable")).toBe(false);

    // Simulate an unload/pagehide beacon firing while Target.closeTarget is still in flight.
    transport.emitEvent(
      "Fetch.requestPaused",
      {
        requestId: "req_unload_1",
        request: {
          url: "https://disallowed.test/unload-beacon",
          headers: { Cookie: "secret=should_strip", "X-Test": "1" },
        },
      },
      "sess_t_main",
    );

    await vi.waitFor(() => {
      expect(
        transport.commands.some(
          (c) => c.method === "Fetch.continueRequest" && c.params?.requestId === "req_unload_1",
        ),
      ).toBe(true);
    });

    const continueCmd = transport.commands.find(
      (c) => c.method === "Fetch.continueRequest" && c.params?.requestId === "req_unload_1",
    );
    expect(continueCmd?.params?.headers).toEqual([
      { name: "X-Test", value: "1" },
      { name: "Cookie", value: "" },
    ]);

    finishCloseTarget!();
    await closePromise;
    expect(driver.hasAllowedCookieOriginsForSession("sess_t_main")).toBe(false);
    await driver.close();
  });

  it("retains cookie policy and target ownership when Target.closeTarget fails until Chrome confirms Target.targetDestroyed", async () => {
    let failCloseTarget = true;
    const { driver, transport } = await createFakeDriver(
      (cmd, t) => {
        if (cmd.method === "Target.createTarget") {
          t.replyOk(cmd.id, { targetId: "t_scoped_new" });
          return true;
        }
        if (cmd.method === "Target.closeTarget" && cmd.params?.targetId === "t_scoped_new") {
          if (failCloseTarget) {
            t.replyError(cmd.id, "beforeunload prevented close");
            return true;
          }
          t.replyOk(cmd.id, { success: true });
          t.emitEvent("Target.detachedFromTarget", { sessionId: "sess_t_scoped_new" });
          t.emitEvent("Target.targetDestroyed", { targetId: "t_scoped_new" });
          return true;
        }
        return false;
      },
      { transportKind: "websocket", attachOnlyOwned: true },
    );

    const created = await driver.newPage({ allowedCookieOrigins: ["https://allowed.test"] });
    await driver.closePage(created.handle);

    // Target survived failed close: cookie policy MUST stay active.
    expect(driver.hasAllowedCookieOriginsForSession("sess_t_scoped_new")).toBe(true);

    transport.emitEvent(
      "Fetch.requestPaused",
      {
        requestId: "req_surviving_after_err",
        request: {
          url: "https://disallowed.test/still-alive",
          headers: { Cookie: "secret=must_strip" },
        },
      },
      "sess_t_scoped_new",
    );

    await vi.waitFor(() => {
      expect(
        transport.commands.some(
          (c) =>
            c.method === "Fetch.continueRequest" &&
            c.params?.requestId === "req_surviving_after_err",
        ),
      ).toBe(true);
    });
    const continueCmd = transport.commands.find(
      (c) =>
        c.method === "Fetch.continueRequest" && c.params?.requestId === "req_surviving_after_err",
    );
    expect(continueCmd?.params?.headers).toEqual([{ name: "Cookie", value: "" }]);

    // Ownership was retained, so a later driver.close() retries Target.closeTarget and clears policy on confirmation.
    failCloseTarget = false;
    const closeCountBefore = transport.commands.filter(
      (c) => c.method === "Target.closeTarget" && c.params?.targetId === "t_scoped_new",
    ).length;
    await driver.close();
    const closeCountAfter = transport.commands.filter(
      (c) => c.method === "Target.closeTarget" && c.params?.targetId === "t_scoped_new",
    ).length;
    expect(closeCountAfter).toBeGreaterThan(closeCountBefore);
    expect(driver.hasAllowedCookieOriginsForSession("sess_t_scoped_new")).toBe(false);
  });

  it("retains cookie policy and target ownership when Target.targetDestroyed times out, clearing only when Chrome confirms destruction", async () => {
    const { driver, transport } = await createFakeDriver((cmd, t) => {
      if (cmd.method === "Target.createTarget") {
        t.replyOk(cmd.id, { targetId: "t_timeout_close" });
        return true;
      }
      if (cmd.method === "Target.closeTarget" && cmd.params?.targetId === "t_timeout_close") {
        // Reply ok without emitting Target.targetDestroyed so teardown confirmation times out.
        t.replyOk(cmd.id, { success: true });
        return true;
      }
      return false;
    });

    const created = await driver.newPage({ allowedCookieOrigins: ["https://allowed.test"] });
    await driver.closePage(created.handle);

    // Destruction timed out: policy MUST remain active on the surviving target.
    expect(driver.hasAllowedCookieOriginsForSession("sess_t_timeout_close")).toBe(true);

    transport.emitEvent(
      "Fetch.requestPaused",
      {
        requestId: "req_surviving_after_timeout",
        request: {
          url: "https://disallowed.test/late-request",
          headers: { Cookie: "secret=must_strip_timeout" },
        },
      },
      "sess_t_timeout_close",
    );

    await vi.waitFor(() => {
      expect(
        transport.commands.some(
          (c) =>
            c.method === "Fetch.continueRequest" &&
            c.params?.requestId === "req_surviving_after_timeout",
        ),
      ).toBe(true);
    });
    const continueCmd = transport.commands.find(
      (c) =>
        c.method === "Fetch.continueRequest" &&
        c.params?.requestId === "req_surviving_after_timeout",
    );
    expect(continueCmd?.params?.headers).toEqual([{ name: "Cookie", value: "" }]);

    // Once Chrome actually emits Target.targetDestroyed, the policy clears.
    transport.emitEvent("Target.targetDestroyed", { targetId: "t_timeout_close" });
    expect(driver.hasAllowedCookieOriginsForSession("sess_t_timeout_close")).toBe(false);
    await driver.close();
  });

  it("restores the retained target cookie policy before resuming when Chrome reattaches a surviving target after a failed close", async () => {
    const replacementEvents: string[] = [];
    const { driver, transport } = await createFakeDriver((cmd, t) => {
      if (cmd.method === "Target.createTarget") {
        t.replyOk(cmd.id, { targetId: "t_reattach" });
        return true;
      }
      if (cmd.method === "Target.closeTarget" && cmd.params?.targetId === "t_reattach") {
        t.replyError(cmd.id, "beforeunload prevented close");
        return true;
      }
      if (cmd.sessionId === "sess_t_reattach_replacement") {
        if (
          cmd.method === "Fetch.enable" ||
          cmd.method === "Target.setAutoAttach" ||
          cmd.method === "Runtime.runIfWaitingForDebugger"
        ) {
          const waitFlag =
            cmd.method === "Target.setAutoAttach"
              ? `:wait=${String(cmd.params?.waitForDebuggerOnStart)}`
              : "";
          replacementEvents.push(`${cmd.method}${waitFlag}`);
        }
        if (cmd.method === "Fetch.enable") {
          setTimeout(() => t.replyOk(cmd.id, {}), 20);
          return true;
        }
      }
      return false;
    });

    const created = await driver.newPage({ allowedCookieOrigins: ["https://allowed.test"] });
    await driver.closePage(created.handle);

    // Original session detached, target survived close, and Chrome reattaches a replacement session for the same targetId (no openerId).
    transport.emitEvent("Target.detachedFromTarget", { sessionId: "sess_t_reattach" });
    transport.emitEvent("Target.attachedToTarget", {
      sessionId: "sess_t_reattach_replacement",
      waitingForDebugger: true,
      targetInfo: {
        targetId: "t_reattach",
        type: "page",
        url: "https://disallowed.test/reattached",
        title: "Reattached",
      },
    });

    await vi.waitFor(() => {
      expect(replacementEvents).toContain("Runtime.runIfWaitingForDebugger");
    });

    expect(replacementEvents.indexOf("Fetch.enable")).toBeGreaterThanOrEqual(0);
    expect(replacementEvents.indexOf("Fetch.enable")).toBeLessThan(
      replacementEvents.indexOf("Runtime.runIfWaitingForDebugger"),
    );
    expect(replacementEvents.indexOf("Target.setAutoAttach:wait=true")).toBeLessThan(
      replacementEvents.indexOf("Runtime.runIfWaitingForDebugger"),
    );
    expect(driver.hasAllowedCookieOriginsForSession("sess_t_reattach_replacement")).toBe(true);

    // Verify requests on the replacement session still strip disallowed-origin cookies.
    transport.emitEvent(
      "Fetch.requestPaused",
      {
        requestId: "req_reattached_1",
        request: {
          url: "https://disallowed.test/reattached-api",
          headers: { Cookie: "secret=must_strip_reattach" },
        },
      },
      "sess_t_reattach_replacement",
    );

    await vi.waitFor(() => {
      expect(
        transport.commands.some(
          (c) => c.method === "Fetch.continueRequest" && c.params?.requestId === "req_reattached_1",
        ),
      ).toBe(true);
    });
    const continueCmd = transport.commands.find(
      (c) => c.method === "Fetch.continueRequest" && c.params?.requestId === "req_reattached_1",
    );
    expect(continueCmd?.params?.headers).toEqual([{ name: "Cookie", value: "" }]);

    // Once Chrome destroys the target, the restored replacement policy clears cleanly.
    transport.emitEvent("Target.targetDestroyed", { targetId: "t_reattach" });
    expect(driver.hasAllowedCookieOriginsForSession("sess_t_reattach_replacement")).toBe(false);
    await driver.close();
  });
});
