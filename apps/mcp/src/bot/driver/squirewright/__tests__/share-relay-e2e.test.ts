import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { DEFAULT_API_BASE_URL } from "@trusty-squire/sdk";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  createSquirewrightLiveShareProvider,
  DEFAULT_PRODUCTION_SHARE_RELAY_ORIGIN,
  resolveShareRelayUrl,
  SHARE_SESSION_COOKIE_NAME,
  ShareGateway,
  toRelayWebSocketUrl,
  type SquirewrightDriver,
} from "../../index.js";
import {
  BrokerCeremonyHost,
  exposeCeremonyDisplay,
  type CeremonyTab,
} from "../../../broker/ceremony.js";
import { BrokerTakeoverCoordinator } from "../../../broker/takeover-coordinator.js";
import { ApiClient } from "../../../../api-client.js";

const apiDir = fileURLToPath(new URL("../../../../../../api/src/", import.meta.url));

interface Cleanup {
  (): Promise<void> | void;
}

const cleanups: Cleanup[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await Promise.resolve(fn()).catch(() => undefined);
  }
});

interface RealApiDeps {
  sessionSecret: string;
  accountStore: {
    createAccount: (email: string, displayName: string) => Promise<{ id: string }>;
  };
  agentSessionStore: {
    insert: (record: unknown) => Promise<void>;
  };
  machineTokenStore: {
    issue: (now: Date) => Promise<{ token: string }>;
    markPaired: (token: string, accountId: string) => Promise<void>;
  };
  sessionStore: {
    insert: (record: unknown) => Promise<void>;
  };
}

async function startRealApiRelay(opts: {
  relayPublicOrigin?: string;
  flyMachineId?: string;
  port?: number;
  deps?: RealApiDeps;
} = {}): Promise<{
  app: { close: () => Promise<void>; listen: (o: { port: number; host: string }) => Promise<string> };
  httpBase: string;
  wsBase: string;
  port: number;
  deps: RealApiDeps;
  issueAgentSession: (input: {
    account_id: string;
    agent_identity: string | null;
    agent_version: string | null;
    now: Date;
  }) => { raw_token: string; record: unknown };
  issueSession: (input: {
    account_id: string;
    ip: string | null;
    user_agent: string | null;
    now: Date;
  }) => { record: unknown; jwt: unknown };
  signSessionJwt: (payload: unknown, secret: string) => string;
  SESSION_COOKIE_NAME: string;
}> {
  const { buildServer } = await import(`${apiDir}server.ts`);
  const { buildInMemoryDeps } = await import(`${apiDir}services/deps.ts`);
  const { issueAgentSession } = await import(`${apiDir}auth/agent.ts`);
  const { issueSession, signSessionJwt, SESSION_COOKIE_NAME } = await import(
    `${apiDir}auth/session.ts`
  );
  const deps =
    opts.deps ?? buildInMemoryDeps({ sessionSecret: "e2e-relay-test-secret-0123456789" });
  const app = await buildServer({
    deps,
    installBaseUrl: "https://trustysquire.ai/install",
    shareRelayPingIntervalMs: 0,
    emailForwarder: { sendDirect: async () => ({ success: true }) },
    ...(opts.relayPublicOrigin !== undefined ? { shareRelayPublicOrigin: opts.relayPublicOrigin } : {}),
    ...(opts.flyMachineId !== undefined ? { shareRelayFlyMachineId: opts.flyMachineId } : {}),
  });
  const address = await app.listen({ port: opts.port ?? 0, host: "127.0.0.1" });
  const port = Number(new URL(address).port);
  cleanups.push(() => app.close());
  return {
    app,
    httpBase: address,
    wsBase: address.replace(/^http:/, "ws:"),
    port,
    deps,
    issueAgentSession,
    issueSession,
    signSessionJwt,
    SESSION_COOKIE_NAME,
  };
}

function waitForOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
}

function nextMessage(ws: WebSocket, timeoutMs = 3_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error(`Timed out waiting for WS message after ${timeoutMs}ms`));
    }, timeoutMs);
    const onMsg = (data: WebSocket.RawData) => {
      clearTimeout(timer);
      const text = typeof data === "string" ? data : Buffer.from(data as Buffer).toString("utf8");
      resolve(text);
    };
    ws.once("message", onMsg);
  });
}

describe("First-party live.trustysquire.ai WebSocket relay end-to-end (zero cloudflared)", () => {
  it("resolves default CLI/SDK production API origin (trusty-squire-api.fly.dev) to wss://live.trustysquire.ai/v1/share/relay", async () => {
    expect(DEFAULT_API_BASE_URL).toBe("https://trusty-squire-api.fly.dev");
    expect(resolveShareRelayUrl({})).toBe(DEFAULT_PRODUCTION_SHARE_RELAY_ORIGIN);
    expect(resolveShareRelayUrl({}, DEFAULT_API_BASE_URL)).toBe("https://live.trustysquire.ai");
    expect(resolveShareRelayUrl({}, "https://api.trustysquire.ai")).toBe(
      "https://live.trustysquire.ai",
    );
    expect(resolveShareRelayUrl({}, "https://trustysquire.ai")).toBe(
      "https://live.trustysquire.ai",
    );
    expect(resolveShareRelayUrl({}, "http://127.0.0.1:43210")).toBe("http://127.0.0.1:43210");
    expect(
      resolveShareRelayUrl({ TRUSTY_SQUIRE_API_BASE: "https://staging.example.test/api" }),
    ).toBe("https://staging.example.test");
    expect(
      resolveShareRelayUrl(
        { TRUSTY_SQUIRE_SHARE_RELAY_URL: "https://custom-live.trustysquire.ai/" },
        "http://127.0.0.1:43210",
      ),
    ).toBe("https://custom-live.trustysquire.ai");
    expect(toRelayWebSocketUrl("https://live.trustysquire.ai")).toBe(
      "wss://live.trustysquire.ai/v1/share/relay",
    );
    expect(toRelayWebSocketUrl("http://127.0.0.1:43210")).toBe(
      "ws://127.0.0.1:43210/v1/share/relay",
    );

    // Prove an unconfigured ShareGateway given the default CLI apiBase opens wss://live.trustysquire.ai/v1/share/relay
    // and sends structured registration metadata (no HTML payload).
    const openedTargets: Array<{ url: string; headers: Record<string, string>; sent: string[] }> = [];
    const gateway = new ShareGateway({
      env: { PATH: "" },
      relayOptions: {
        pingIntervalMs: 0,
        createWebSocket: (url, wsOpts) => {
          const sent: string[] = [];
          openedTargets.push({ url, headers: wsOpts.headers, sent });
          const fakeWs = Object.assign(new EventEmitter(), {
            readyState: WebSocket.OPEN as number,
            bufferedAmount: 0,
            send: (data: string) => {
              sent.push(data);
              const parsed = JSON.parse(data) as { relay?: string };
              if (parsed.relay === "register") {
                queueMicrotask(() => {
                  fakeWs.emit(
                    "message",
                    JSON.stringify({
                      relay: "ready",
                      ticket: "fake_live_ticket_1234567890",
                      url: "https://live.trustysquire.ai/s/fake_live_ticket_1234567890/",
                    }),
                  );
                });
              }
            },
            close: () => {
              fakeWs.readyState = WebSocket.CLOSED;
              fakeWs.emit("close", 1000, Buffer.alloc(0));
            },
            terminate: () => {
              fakeWs.readyState = WebSocket.CLOSED;
              fakeWs.emit("close", 1006, Buffer.alloc(0));
            },
            ping: () => undefined,
          });
          queueMicrotask(() => fakeWs.emit("open"));
          return fakeWs as unknown as WebSocket;
        },
      },
    });
    cleanups.push(() => gateway.close());

    const handle = await gateway.registerShare({
      token: "unused-local-token-1234567890",
      html: "<script>never-sent</script>",
      handoffBaseUrl: "https://trustysquire.ai",
      relayAuth: {
        kind: "ceremony",
        setupCode: "setup_code_123",
        handoffCapability: "cap_secret_456",
        apiBase: DEFAULT_API_BASE_URL,
      },
      onViewerConnected: () => undefined,
    });
    expect(openedTargets).toHaveLength(1);
    expect(openedTargets[0]!.url).toBe("wss://live.trustysquire.ai/v1/share/relay");
    expect(openedTargets[0]!.headers["x-setup-code"]).toBe("setup_code_123");
    expect(openedTargets[0]!.headers["x-handoff-capability"]).toBe("cap_secret_456");
    const registerPayload = JSON.parse(openedTargets[0]!.sent[0]!) as Record<string, unknown>;
    expect(registerPayload.relay).toBe("register");
    expect(registerPayload.html).toBeUndefined();
    expect(handle.url).toBe("https://live.trustysquire.ai/s/fake_live_ticket_1234567890/");
    handle.unregister();
  });

  it("ceremony (/c/:shortCode) registers via outbound ShareRelay with zero cloudflared, redirects slashless URLs before redemption, serves shipped viewer, swaps ticket->cookie, relays frames + input, and completes /handoff", async () => {
    const api = await startRealApiRelay({
      relayPublicOrigin: "https://live.trustysquire.ai",
      flyMachineId: "e82d93a1f04c81",
    });

    // 1. Initiate a real install ceremony on apps/api.
    const initRes = await fetch(`${api.httpBase}/v1/mcp/install/initiate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent_identity: "claude-code" }),
    });
    expect(initRes.status).toBe(201);
    const initBody = (await initRes.json()) as {
      setup_code: string;
      confirm_url: string;
      handoff_capability: string;
    };

    // 2. Default ShareGateway with PATH="" (zero cloudflared binary) and NO local-only/named-tunnel/tunnelFactory.
    const gateway = new ShareGateway({
      env: {
        PATH: "",
        TRUSTY_SQUIRE_SHARE_RELAY_URL: api.httpBase,
      },
    });
    cleanups.push(() => gateway.close());

    const viewerEvents: { reqUrl?: string | undefined; receivedFromViewer: string[] } = {
      receivedFromViewer: [],
    };
    let activeShareHandle: Awaited<ReturnType<ShareGateway["registerShare"]>> | null = null;
    let activeViewerWs: WebSocket | null = null;

    const fakeTab: CeremonyTab = {
      navigate: async () => undefined,
      observe: async () => [],
      click: async () => undefined,
      fetchText: async () => null,
      startLiveShare: async (shareOpts) => {
        expect(shareOpts?.relayAuth).toEqual({
          kind: "ceremony",
          setupCode: initBody.setup_code,
          handoffCapability: initBody.handoff_capability,
          apiBase: api.httpBase,
        });
        activeShareHandle = await gateway.registerShare({
          token: "unused-local-token-1234567890",
          html: "<!doctype html><html><body>ignored-broker-html</body></html>",
          handoffBaseUrl: shareOpts?.handoffBaseUrl ?? "https://trustysquire.ai",
          ...(shareOpts?.relayAuth !== undefined ? { relayAuth: shareOpts.relayAuth } : {}),
          ...(shareOpts?.ttlMs !== undefined ? { ttlMs: shareOpts.ttlMs } : {}),
          ...(shareOpts?.onTunnelRecovered !== undefined
            ? { onTunnelRecovered: shareOpts.onTunnelRecovered }
            : {}),
          onViewerConnected: (ws: WebSocket, req: IncomingMessage) => {
            viewerEvents.reqUrl = req.url;
            activeViewerWs = ws;
            ws.send(JSON.stringify({ type: "frame", data: "ceremony-frame-1" }));
            ws.on("message", (data) => {
              viewerEvents.receivedFromViewer.push(Buffer.from(data as Buffer).toString("utf8"));
            });
          },
        });
        return {
          url: activeShareHandle.url,
          sendHandoff: (handoffUrl?: string) =>
            handoffUrl !== undefined ? activeShareHandle!.publishHandoff(handoffUrl) : false,
          stop: async () => {
            activeShareHandle?.unregister();
          },
        };
      },
      close: async () => undefined,
    };

    const host = new BrokerCeremonyHost({
      profileDir: "/tmp/relay-e2e-profile",
      openTab: async () => fakeTab,
      logoutProviders: async () => undefined,
      expose: async (input) =>
        await exposeCeremonyDisplay(input, {
          platform: "linux",
          checkAlreadyVisible: () => ({ visible: false }),
        }),
      pollStatus: async () => ({ status: "pending" }),
      finalize: async () => {
        throw new Error("not reached");
      },
      writeAgentConfigs: async () => undefined,
      detectProviders: async () => [],
      log: () => undefined,
    });
    cleanups.push(() => host.shutdown());

    const view = await host.start({
      action: "start",
      confirmUrl: initBody.confirm_url,
      setupCode: initBody.setup_code,
      handoffCapability: initBody.handoff_capability,
      apiBase: api.httpBase,
      ttlMs: 60_000,
      callerHasDisplay: false,
      finalize: {
        baseSession: {
          api_base_url: api.httpBase,
          saved_at: new Date().toISOString(),
        },
        applyServerPrefs: false,
        agentConfigs: [],
      },
    });

    expect(view.state).toBe("live");
    if (view.state !== "live" || view.browser_location.kind !== "virtual") {
      throw new Error(`Expected virtual live view, got ${JSON.stringify(view)}`);
    }
    expect(view.browser_location.url).toMatch(/^https:\/\/trustysquire\.ai\/c\/[A-Za-z0-9]{10}$/);
    const shortCode = view.browser_location.url.split("/c/")[1]!;

    // 3. GET /c/:shortCode redirects 303 to https://live.trustysquire.ai/s/<ticket>/ (never trycloudflare).
    const shortRes = await fetch(`${api.httpBase}/c/${shortCode}`, { redirect: "manual" });
    expect(shortRes.status).toBe(303);
    const upstreamLocation = shortRes.headers.get("location")!;
    expect(upstreamLocation).toMatch(/^https:\/\/live\.trustysquire\.ai\/s\/e82d93a1f04c81\.[A-Za-z0-9_-]+\/$/);
    expect(upstreamLocation).not.toContain("trycloudflare.com");

    const ticket = upstreamLocation.split("/s/")[1]!.replace(/\/$/, "");

    // 4. HEAD does not burn ticket; slashless GET redirects 302 before redemption;
    //    GET /s/<ticket>/ serves the shipped viewer and swaps ticket for cookie; replay returns 410.
    expect((await fetch(`${api.httpBase}/s/${ticket}/`, { method: "HEAD" })).status).toBe(405);
    const slashlessRes = await fetch(`${api.httpBase}/s/${ticket}`, { redirect: "manual" });
    expect(slashlessRes.status).toBe(302);
    expect(slashlessRes.headers.get("location")).toBe(`/s/${ticket}/`);
    expect(slashlessRes.headers.get("set-cookie")).toBeNull();

    const pageRes = await fetch(`${api.httpBase}/s/${ticket}/`);
    expect(pageRes.status).toBe(200);
    const viewerHtml = await pageRes.text();
    expect(viewerHtml).toContain('data-handoff-base="https://trustysquire.ai"');
    expect(viewerHtml).not.toContain("ignored-broker-html");
    const cookiePair = (pageRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(cookiePair.startsWith(`${SHARE_SESSION_COOKIE_NAME}=`)).toBe(true);
    expect((await fetch(`${api.httpBase}/s/${ticket}/`)).status).toBe(410);

    // 5. Viewer connects WSS /s/<ticket>/stream with query params and exchanges frames bidirectionally.
    const viewerWs = new WebSocket(`${api.wsBase}/s/${ticket}/stream?frameInput=1&w=390&h=844&dpr=3`, {
      headers: {
        origin: "https://live.trustysquire.ai",
        cookie: cookiePair,
      },
    });
    cleanups.push(() => viewerWs.terminate());
    const firstFramePromise = nextMessage(viewerWs);
    await waitForOpen(viewerWs);

    expect(await firstFramePromise).toBe(JSON.stringify({ type: "frame", data: "ceremony-frame-1" }));
    expect(viewerEvents.reqUrl).toBe(`/s/${ticket}/stream?frameInput=1&w=390&h=844&dpr=3`);

    const pointerInput = JSON.stringify({ type: "pointer", action: "down", x: 120, y: 240 });
    viewerWs.send(pointerInput);
    await vi.waitFor(() => expect(viewerEvents.receivedFromViewer).toContain(pointerInput));

    // 5b. Beeline-proxy-style cached-cookie reload + WS reconnect with updated ?w=&h=&dpr= query params.
    const reloadRes = await fetch(`${api.httpBase}/s/${ticket}/`, {
      headers: { cookie: cookiePair },
    });
    expect(reloadRes.status).toBe(200);
    const rotatedQuery = `/s/${ticket}/stream?frameInput=1&w=844&h=390&dpr=3`;
    const viewerWs2 = new WebSocket(`${api.wsBase}${rotatedQuery}`, {
      headers: {
        origin: "https://live.trustysquire.ai",
        cookie: cookiePair,
      },
    });
    cleanups.push(() => viewerWs2.terminate());
    const reconnectedFramePromise = nextMessage(viewerWs2);
    await waitForOpen(viewerWs2);
    expect(await reconnectedFramePromise).toBe(
      JSON.stringify({ type: "frame", data: "ceremony-frame-1" }),
    );
    expect(viewerEvents.reqUrl).toBe(rotatedQuery);

    // 6. Handoff returns 404 before publish; after publish, redirects 302 once and stays 410.
    expect(
      (
        await fetch(`${api.httpBase}/s/${ticket}/handoff`, {
          headers: { cookie: cookiePair },
          redirect: "manual",
        })
      ).status,
    ).toBe(404);
    const handoffTarget = "https://trustysquire.ai/install/channels?handoff=ceremony_tok_123";
    expect(activeShareHandle!.publishHandoff(handoffTarget)).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    const handoffRes = await fetch(`${api.httpBase}/s/${ticket}/handoff`, {
      headers: { cookie: cookiePair },
      redirect: "manual",
    });
    expect(handoffRes.status).toBe(302);
    expect(handoffRes.headers.get("location")).toBe(handoffTarget);
    expect(
      (
        await fetch(`${api.httpBase}/s/${ticket}/handoff`, {
          headers: { cookie: cookiePair },
          redirect: "manual",
        })
      ).status,
    ).toBe(410);

    expect(activeViewerWs).not.toBeNull();
    expect(gateway.activeShareCount()).toBe(1);
    await host.shutdown();
    expect(gateway.activeShareCount()).toBe(0);
  });

  it("takeover (/t/:attemptId) registers via outbound ShareRelay with session+machine auth, redirects to live.trustysquire.ai, and relays frames with zero cloudflared", async () => {
    const api = await startRealApiRelay({
      relayPublicOrigin: "https://live.trustysquire.ai",
      flyMachineId: "c0ffee12345678",
    });
    const now = new Date();
    const account = await api.deps.accountStore.createAccount(
      "takeover-relay@example.com",
      "Takeover User",
    );
    const agent = api.issueAgentSession({
      account_id: account.id,
      agent_identity: "claude-code",
      agent_version: "1.4.1",
      now,
    });
    await api.deps.agentSessionStore.insert(agent.record);
    const machine = await api.deps.machineTokenStore.issue(now);
    await api.deps.machineTokenStore.markPaired(machine.token, account.id);
    const webSession = api.issueSession({
      account_id: account.id,
      ip: null,
      user_agent: null,
      now,
    });
    await api.deps.sessionStore.insert(webSession.record);
    const webJwt = api.signSessionJwt(webSession.jwt, api.deps.sessionSecret);
    const webCookie = `${api.SESSION_COOKIE_NAME}=${webJwt}`;

    const gateway = new ShareGateway({
      env: {
        PATH: "",
        TRUSTY_SQUIRE_SHARE_RELAY_URL: api.httpBase,
      },
    });
    cleanups.push(() => gateway.close());

    const apiClient = new ApiClient({
      apiBaseUrl: api.httpBase,
      agentSessionToken: agent.raw_token,
      machineToken: machine.token,
      accountId: account.id,
    });
    const coordinator = new BrokerTakeoverCoordinator();

    const receivedInputs: string[] = [];
    let handle: Awaited<ReturnType<ShareGateway["registerShare"]>> | null = null;
    const coordinated = await coordinator.acquireOrCoalesce({
      accountId: account.id,
      profileId: "default-profile",
      sessionId: "sess-takeover-1",
      realOrigin: "https://accounts.google.com",
      service: "google",
      quotedReason: "Solve CAPTCHA to finish login",
      notifyChannel: "auto",
      api: apiClient,
      startShare: async () => {
        handle = await gateway.registerShare({
          token: "unused-takeover-token-123456",
          html: "<!doctype html><html><body>ignored-takeover-html</body></html>",
          relayAuth: {
            kind: "session",
            agentSessionToken: agent.raw_token,
            machineToken: machine.token,
            apiBase: api.httpBase,
          },
          onViewerConnected: (ws) => {
            ws.send(JSON.stringify({ type: "frame", data: "takeover-frame-1" }));
            ws.on("message", (data) => {
              receivedInputs.push(Buffer.from(data as Buffer).toString("utf8"));
            });
          },
        });
        return {
          url: handle.url,
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          control: "human",
        };
      },
    });
    cleanups.push(() => handle?.unregister());

    expect(coordinated.attemptId).toBeTruthy();
    expect(coordinated.share.url).toMatch(
      /^https:\/\/live\.trustysquire\.ai\/s\/c0ffee12345678\.[A-Za-z0-9_-]+\/$/,
    );
    expect(coordinated.share.url).not.toContain("trycloudflare.com");

    // Owner opens /t/:attemptId confirmation page and submits CSRF-protected /t/:attemptId/open.
    const confirmRes = await fetch(`${api.httpBase}/t/${coordinated.attemptId}`, {
      headers: { cookie: webCookie, accept: "text/html" },
      redirect: "manual",
    });
    expect(confirmRes.status).toBe(200);
    const confirmHtml = await confirmRes.text();
    const csrfMatch = /name="csrf_token"\s+value="([^"]+)"/.exec(confirmHtml);
    expect(csrfMatch).not.toBeNull();
    const csrfCookie = (confirmRes.headers.get("set-cookie") ?? "").split(";")[0]!;

    const openRes = await fetch(`${api.httpBase}/t/${coordinated.attemptId}/open`, {
      method: "POST",
      headers: {
        cookie: `${webCookie}; ${csrfCookie}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `csrf_token=${encodeURIComponent(csrfMatch![1]!)}`,
      redirect: "manual",
    });
    expect(openRes.status).toBe(303);
    const redirectedUrl = openRes.headers.get("location")!;
    expect(redirectedUrl).toBe(coordinated.share.url);

    // Viewer redeems ticket on ShareRelay and streams bidirectionally.
    const ticket = redirectedUrl.split("/s/")[1]!.replace(/\/$/, "");
    const pageRes = await fetch(`${api.httpBase}/s/${ticket}/`);
    expect(pageRes.status).toBe(200);
    const pageHtml = await pageRes.text();
    expect(pageHtml).toContain('new URL("stream", location.href)');
    expect(pageHtml).not.toContain("ignored-takeover-html");
    const shareCookie = (pageRes.headers.get("set-cookie") ?? "").split(";")[0]!;

    const viewerWs = new WebSocket(`${api.wsBase}/s/${ticket}/stream`, {
      headers: { origin: "https://live.trustysquire.ai", cookie: shareCookie },
    });
    cleanups.push(() => viewerWs.terminate());
    const framePromise = nextMessage(viewerWs);
    await waitForOpen(viewerWs);
    expect(await framePromise).toBe(JSON.stringify({ type: "frame", data: "takeover-frame-1" }));

    const keyInput = JSON.stringify({ type: "key", action: "press", key: "Enter" });
    viewerWs.send(keyInput);
    await vi.waitFor(() => expect(receivedInputs).toContain(keyInput));
  });

  it("auto-reconnects when the broker<->relay WS drops before GET redemption, and refuses rotation if relay drops AFTER GET redemption and BEFORE viewer WS opens", async () => {
    const firstServer = await startRealApiRelay();
    const sharedDeps = firstServer.deps;
    const pinnedPort = firstServer.port;
    const now = new Date();
    const account = await sharedDeps.accountStore.createAccount(
      "reconnect-relay@example.com",
      "Reconnect User",
    );
    const agent = firstServer.issueAgentSession({
      account_id: account.id,
      agent_identity: "claude-code",
      agent_version: "1.4.1",
      now,
    });
    await sharedDeps.agentSessionStore.insert(agent.record);

    const gateway = new ShareGateway({
      env: { PATH: "" },
      relayOptions: {
        reconnectBaseDelayMs: 40,
        reconnectMaxAttempts: 5,
        pingIntervalMs: 0,
      },
    });
    cleanups.push(() => gateway.close());

    const recoveredUrls: string[] = [];
    let diedCount = 0;

    const handle = await gateway.registerShare({
      token: "unused-local-reconnect-123456",
      html: "<!doctype html><html><body>ignored</body></html>",
      relayAuth: {
        kind: "session",
        agentSessionToken: agent.raw_token,
        apiBase: firstServer.httpBase,
      },
      onTunnelRecovered: (newUrl) => {
        recoveredUrls.push(newUrl);
      },
      onTunnelDied: () => {
        diedCount += 1;
      },
      onViewerConnected: (ws) => {
        ws.send(JSON.stringify({ type: "frame", data: "post-reconnect-frame" }));
      },
    });
    cleanups.push(() => handle.unregister());

    const initialUrl = handle.url;
    expect(initialUrl).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${pinnedPort}/s/[A-Za-z0-9_-]+/$`));

    // 1. Drop relay BEFORE any viewer GET redemption -> rotates cleanly via onTunnelRecovered.
    await firstServer.app.close();
    const secondServer = await startRealApiRelay({
      port: pinnedPort,
      deps: sharedDeps,
    });

    await vi.waitFor(() => expect(recoveredUrls).toHaveLength(1), { timeout: 4_000 });
    expect(diedCount).toBe(0);
    const recoveredUrl = recoveredUrls[0]!;
    expect(recoveredUrl).not.toBe(initialUrl);
    expect(handle.url).toBe(recoveredUrl);
    expect((await fetch(initialUrl)).status).toBe(404);

    // 2. Viewer redeems recoveredUrl via GET (receives cookie), but does NOT open viewer WS yet.
    const pageRes = await fetch(recoveredUrl);
    expect(pageRes.status).toBe(200);
    expect((pageRes.headers.get("set-cookie") ?? "").startsWith(`${SHARE_SESSION_COOKIE_NAME}=`)).toBe(
      true,
    );
    // Allow the broker to process `{ relay: "ticket_redeemed" }`.
    await new Promise((r) => setTimeout(r, 40));

    // 3. Relay drops in the window AFTER GET redemption and BEFORE viewer WS opens ->
    //    broker MUST NOT rotate the redeemed URL; it must call onTunnelDied instead.
    await secondServer.app.close();
    await startRealApiRelay({
      port: pinnedPort,
      deps: sharedDeps,
    });

    await vi.waitFor(() => expect(diedCount).toBe(1), { timeout: 4_000 });
    await new Promise((r) => setTimeout(r, 150));
    expect(recoveredUrls).toHaveLength(1);
    expect(handle.url).toBe(recoveredUrl);
  });

  it("finishes ceremony after permanent handoff-token refusal by explicitly publishing validated /install/channels fallback before broadcasting handoff", async () => {
    const api = await startRealApiRelay({
      relayPublicOrigin: "https://live.trustysquire.ai",
      flyMachineId: "e82d93a1f04c81",
    });

    const initRes = await fetch(`${api.httpBase}/v1/mcp/install/initiate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent_identity: "claude-code" }),
    });
    expect(initRes.status).toBe(201);
    const initBody = (await initRes.json()) as {
      setup_code: string;
      confirm_url: string;
      handoff_capability: string;
    };

    const gateway = new ShareGateway({
      env: {
        PATH: "",
        TRUSTY_SQUIRE_SHARE_RELAY_URL: api.httpBase,
      },
    });
    cleanups.push(() => gateway.close());

    // Minimal fake SquirewrightDriver driving the REAL `createSquirewrightLiveShareProvider`
    // so `sendHandoff(undefined)` executes the production fallback publication path.
    const fakeDriver = {
      transportKind: "pipe" as const,
      client: {
        send: async (method: string) => {
          if (method === "Page.getLayoutMetrics") {
            return { cssVisualViewport: { clientWidth: 1280, clientHeight: 720 } };
          }
          if (method === "Page.captureScreenshot") {
            return { data: Buffer.from("fake-jpeg-bytes").toString("base64") };
          }
          return {};
        },
        onEvent: () => () => undefined,
        onClose: () => () => undefined,
      },
      getPageCdpSessionId: () => "cdp-ceremony-1",
      getPageUrlAndOrigin: () => ({
        url: "https://trustysquire.ai/install",
        origin: "https://trustysquire.ai",
      }),
      pendingDialogs: () => [],
      maskOutput: (s: string) => s,
      isCardMaskActive: () => false,
      isCeremonySilenced: () => false,
      hasProxyAuth: () => false,
      onDialogsChanged: () => () => undefined,
      onPageLifecycle: () => () => undefined,
      onFileChooserOpened: () => () => undefined,
      onFedCmDialogShown: () => () => undefined,
      onFedCmDialogClosed: () => () => undefined,
      registerLiveShareAuthHandler: () => () => undefined,
      resolveSelectAtPoint: async () => null,
      resolveFocusedSelect: async () => null,
      applySelectOption: async () => false,
      respondToFileChooser: async () => undefined,
      respondToAuthChallenge: async () => undefined,
      resolveFileInputAccept: async () => undefined,
      listPages: async () => [],
      respondToDialog: async () => undefined,
      adoptPopup: () => undefined,
    } as unknown as SquirewrightDriver;

    let provider: ReturnType<typeof createSquirewrightLiveShareProvider> | null = null;
    const fakeTab: CeremonyTab = {
      navigate: async () => undefined,
      observe: async () => [],
      click: async () => undefined,
      fetchText: async () => null,
      startLiveShare: async (shareOpts) => {
        provider = createSquirewrightLiveShareProvider(fakeDriver, {
          gateway,
          ...(shareOpts?.handoffBaseUrl !== undefined
            ? { handoffBaseUrl: shareOpts.handoffBaseUrl }
            : {}),
          ...(shareOpts?.relayAuth !== undefined ? { relayAuth: shareOpts.relayAuth } : {}),
          ...(shareOpts?.ttlMs !== undefined ? { lifetimeMs: shareOpts.ttlMs } : {}),
          isFrameUniformBlank: async () => false,
        });
        const started = await provider.startShare({
          handle: {
            contextId: asOpaqueContextId("ctx-ceremony"),
            pageId: asOpaquePageId("page-ceremony"),
            docGen: asDocumentGeneration(1),
          },
          mode: "takeover",
        });
        return {
          url: started.url,
          sendHandoff: (handoffUrl?: string) => provider!.sendHandoff(handoffUrl),
          stop: async () => {
            await provider?.stopShare();
          },
        };
      },
      close: async () => undefined,
    };

    let triggerFinish = false;
    const host = new BrokerCeremonyHost({
      profileDir: "/tmp/relay-e2e-fallback-profile",
      openTab: async () => fakeTab,
      logoutProviders: async () => undefined,
      expose: async (input) =>
        await exposeCeremonyDisplay(input, {
          platform: "linux",
          checkAlreadyVisible: () => ({ visible: false }),
        }),
      pollStatus: async () =>
        triggerFinish
          ? {
              status: "claimed",
              agent_session_token: "mcp_session_claimed_tok",
              account_id: "acct_finish_1",
              finished: true,
            }
          : { status: "pending" },
      // Permanent handoff-token refusal (e.g. HTTP 403/404/410 from /handoff).
      fetchHandoff: async () => ({ kind: "unavailable" }),
      finalize: async () => ({
        account_id: "acct_finish_1",
        agent_session_token: "mcp_session_claimed_tok",
        api_base_url: api.httpBase,
        saved_at: new Date().toISOString(),
      }),
      writeAgentConfigs: async () => undefined,
      detectProviders: async () => [],
      log: () => undefined,
      pollIntervalMs: 25,
      handoffGraceMs: 400,
    });
    cleanups.push(() => host.shutdown());

    const view = await host.start({
      action: "start",
      confirmUrl: initBody.confirm_url,
      setupCode: initBody.setup_code,
      handoffCapability: initBody.handoff_capability,
      apiBase: api.httpBase,
      ttlMs: 60_000,
      callerHasDisplay: false,
      finalize: {
        baseSession: {
          api_base_url: api.httpBase,
          saved_at: new Date().toISOString(),
        },
        applyServerPrefs: false,
        agentConfigs: [],
      },
    });
    expect(view.state).toBe("live");
    if (view.state !== "live" || view.browser_location.kind !== "virtual") {
      throw new Error(`Expected virtual live view, got ${JSON.stringify(view)}`);
    }
    const shortCode = view.browser_location.url.split("/c/")[1]!;
    const shortRes = await fetch(`${api.httpBase}/c/${shortCode}`, { redirect: "manual" });
    expect(shortRes.status).toBe(303);
    const ticket = shortRes.headers.get("location")!.split("/s/")[1]!.replace(/\/$/, "");

    // Viewer redeems ticket; before Finish, /handoff returns 404 (not published yet).
    const pageRes = await fetch(`${api.httpBase}/s/${ticket}/`);
    expect(pageRes.status).toBe(200);
    const cookiePair = (pageRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(
      (
        await fetch(`${api.httpBase}/s/${ticket}/handoff`, {
          headers: { cookie: cookiePair },
          redirect: "manual",
        })
      ).status,
    ).toBe(404);

    // Connect viewer WS and listen for `{ type: "handoff" }`.
    const viewerWs = new WebSocket(`${api.wsBase}/s/${ticket}/stream`, {
      headers: { origin: "https://live.trustysquire.ai", cookie: cookiePair },
    });
    cleanups.push(() => viewerWs.terminate());
    const handoffReceived = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for WS handoff")), 4_000);
      viewerWs.on("message", (raw) => {
        try {
          const parsed = JSON.parse(Buffer.from(raw as Buffer).toString("utf8")) as {
            type?: string;
          };
          if (parsed.type === "handoff") {
            clearTimeout(timer);
            resolve();
          }
        } catch {
          // Ignore non-JSON.
        }
      });
    });
    await waitForOpen(viewerWs);

    // Finish the ceremony while `fetchHandoff` permanently refuses the one-time token.
    triggerFinish = true;
    await handoffReceived;

    // Following the viewer's `/handoff` redirect MUST succeed with 302 to validated
    // `https://trustysquire.ai/install/channels` (NOT 404), and remain single-use (410 on replay).
    const handoffRes = await fetch(`${api.httpBase}/s/${ticket}/handoff`, {
      headers: { cookie: cookiePair },
      redirect: "manual",
    });
    expect(handoffRes.status).toBe(302);
    expect(handoffRes.headers.get("location")).toBe("https://trustysquire.ai/install/channels");

    const replayHandoff = await fetch(`${api.httpBase}/s/${ticket}/handoff`, {
      headers: { cookie: cookiePair },
      redirect: "manual",
    });
    expect(replayHandoff.status).toBe(410);
  });
});
