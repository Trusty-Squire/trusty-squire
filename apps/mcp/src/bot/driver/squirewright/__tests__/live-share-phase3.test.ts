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
import type { SquirewrightDriver } from "../driver.js";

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
