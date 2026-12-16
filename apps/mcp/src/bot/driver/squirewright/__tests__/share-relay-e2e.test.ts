import { fileURLToPath } from "node:url";
import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  DEFAULT_PRODUCTION_SHARE_RELAY_ORIGIN,
  resolveShareRelayUrl,
  SHARE_SESSION_COOKIE_NAME,
  ShareGateway,
  toRelayWebSocketUrl,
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
  it("resolves relay URLs cleanly across production, explicit override, and custom/local API bases", () => {
    expect(resolveShareRelayUrl({})).toBe(DEFAULT_PRODUCTION_SHARE_RELAY_ORIGIN);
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
  });

  it("ceremony (/c/:shortCode) registers via outbound ShareRelay with zero cloudflared, swaps ticket->cookie, relays frames + input, and completes /handoff", async () => {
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
          html: "<!doctype html><html><body>ceremony-relay-share</body></html>",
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

    // 4. HEAD does not burn ticket; first GET swaps ticket for cookie; replay returns 410.
    expect((await fetch(`${api.httpBase}/s/${ticket}/`, { method: "HEAD" })).status).toBe(405);
    const pageRes = await fetch(`${api.httpBase}/s/${ticket}/`);
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain("ceremony-relay-share");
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

    // 6. Publish handoff URL and verify single-use /s/<ticket>/handoff 302 redirect.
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
      registryBaseUrl: "https://registry.trustysquire.ai",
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
          html: "<!doctype html><html><body>takeover-relay-viewer</body></html>",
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
    expect(await pageRes.text()).toContain("takeover-relay-viewer");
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

  it("auto-reconnects when the broker<->relay WS drops before viewer redemption and rotates the URL via onTunnelRecovered", async () => {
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
      html: "<!doctype html><html><body>reconnected-viewer</body></html>",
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

    // Simulate relay restart / network drop while share is still unredeemed.
    await firstServer.app.close();
    const restartedServer = await startRealApiRelay({
      port: pinnedPort,
      deps: sharedDeps,
    });

    // RelayShareClient automatically reconnects, allocates a fresh ticket, and notifies onTunnelRecovered.
    await vi.waitFor(() => expect(recoveredUrls).toHaveLength(1), { timeout: 4_000 });
    expect(diedCount).toBe(0);
    const recoveredUrl = recoveredUrls[0]!;
    expect(recoveredUrl).not.toBe(initialUrl);
    expect(handle.url).toBe(recoveredUrl);

    // Old ticket returns 404; new ticket opens cleanly and streams frames.
    expect((await fetch(initialUrl)).status).toBe(404);
    const pageRes = await fetch(recoveredUrl);
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain("reconnected-viewer");
    const cookiePair = (pageRes.headers.get("set-cookie") ?? "").split(";")[0]!;

    const ticket = recoveredUrl.split("/s/")[1]!.replace(/\/$/, "");
    const viewerWs = new WebSocket(`${restartedServer.wsBase}/s/${ticket}/stream`, {
      headers: { origin: restartedServer.httpBase, cookie: cookiePair },
    });
    cleanups.push(() => viewerWs.terminate());
    const framePromise = nextMessage(viewerWs);
    await waitForOpen(viewerWs);
    expect(await framePromise).toBe(JSON.stringify({ type: "frame", data: "post-reconnect-frame" }));
  });
});
