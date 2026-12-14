// Broker + SDK wiring for bounded vision CAPTCHA handling (no browser):
// - page.click / page.navigate pass the reveal-fence screenshot block and the
//   triggering click to the driver hook, and return a scrubbed
//   `captchaVisionChallenge` alongside the normal result;
// - the SDK `captchaVisionSolver` answers surfaced challenges through normal
//   page.click / page.type primitives for at most 2 waves.

import { afterEach, describe, expect, it, vi } from "vitest";
import { toolResultContent } from "../../../server.js";
import { ReplToolRuntime } from "../../../tools/repl.js";
import type { HeightenedAuthNotificationInput } from "../../../api-client.js";
import { BrokerAuthority } from "../../broker/authority.js";
import { ReplBrokerBridge } from "../broker-bridge.js";
import {
  openSession,
  type CaptchaVisionChallenge,
  type OperatorRpcTransport,
} from "../../../client.js";
import { OperatorBroker } from "../../broker/operator.js";
import { BROKER_CAPABILITIES } from "../../broker/protocol.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  type OpaqueDriverTarget,
  type OpaquePageInfo,
  type ReplDriverBackend,
} from "../../driver/index.js";
import type { LocalCaptchaHookOptions, LocalCaptchaVisionChallenge } from "../../driver/types.js";

const FRAME = {
  frameId: "frame_grid",
  framePath: "0",
  frameOrigin: "https://www.google.com",
  frameUrl: "https://www.google.com/recaptcha/api2/bframe?k=SITEKEY&session=secret",
  frameDocGen: asDocumentGeneration(1),
};

function challengeFor(wave: number): LocalCaptchaVisionChallenge {
  const target = (selector: string): OpaqueDriverTarget => ({
    kind: "frame",
    frame: { ...FRAME },
    selector,
  });
  return {
    kind: "image_grid",
    provider: "recaptcha",
    prompt: `Select all images with buses (wave ${wave})`,
    image: { mimeType: "image/png", base64: "iVBORw0KGgo=", width: 300, height: 400 },
    bounds: { x: 10, y: 10, width: 300, height: 400 },
    tiles: Array.from({ length: 9 }, (_, i) => ({
      index: i,
      selected: false,
      bounds: { x: (i % 3) * 100, y: 50 + Math.floor(i / 3) * 100, width: 96, height: 96 },
      target: target(`td >> nth=${i}`),
    })),
    grid: { rows: 3, cols: 3 },
    verify: {
      bounds: { x: 200, y: 360, width: 80, height: 30 },
      target: target("#recaptcha-verify-button >> nth=0"),
    },
    attempt: wave,
    maxAttempts: 2,
    frameUrl: FRAME.frameUrl,
  };
}

function makeCaptchaMockDriver(): {
  driver: ReplDriverBackend;
  hookCalls: LocalCaptchaHookOptions[];
  clicked: OpaqueDriverTarget[];
  state: { wave: number; solveAfterWave: number; active: boolean };
} {
  const contextId = asOpaqueContextId("ctx_captcha");
  const pageId = asOpaquePageId("page_captcha");
  const pageInfo: OpaquePageInfo = {
    handle: { contextId, pageId, docGen: asDocumentGeneration(1) },
    url: "https://shop.example/checkout",
    origin: "https://shop.example",
  };
  const hookCalls: LocalCaptchaHookOptions[] = [];
  const clicked: OpaqueDriverTarget[] = [];
  const state = { wave: 1, solveAfterWave: 2, active: true };
  const driver = {
    listPages: async () => [pageInfo],
    currentPage: async () => pageInfo,
    newPage: async () => pageInfo,
    closePage: async () => undefined,
    listFrames: async () => [],
    resolveFrameInfo: async () => null,
    navigate: async () => undefined,
    click: async (target: OpaqueDriverTarget) => {
      clicked.push(target);
    },
    type: async () => undefined,
    select: async () => "",
    press: async () => undefined,
    scroll: async () => undefined,
    screenshot: async () => "iVBORw0KGgo=",
    evaluate: async () => null,
    evaluateInFrame: async () => null,
    attemptLocalCaptcha: async (_page: unknown, options?: LocalCaptchaHookOptions) => {
      hookCalls.push({ ...options });
      if (!state.active) return { status: "none" as const };
      if (options?.screenshotsBlocked === true) {
        return {
          status: "needs_owner_action" as const,
          kind: "image_grid",
          reason: "captcha_challenge_wall" as const,
          attempts: 0,
          frameUrl: FRAME.frameUrl,
          detail: "restricted_mode_active",
        };
      }
      const last = options?.lastClick;
      if (last?.kind === "frame" && last.selector.startsWith("#recaptcha-verify-button")) {
        if (state.wave >= state.solveAfterWave) {
          state.active = false;
          return {
            status: "solved" as const,
            kind: "image_grid",
            attempts: state.wave,
            frameUrl: FRAME.frameUrl,
          };
        }
        state.wave += 1;
      }
      return {
        status: "vision_challenge" as const,
        kind: "image_grid" as const,
        attempts: state.wave - 1,
        frameUrl: FRAME.frameUrl,
        challenge: challengeFor(state.wave),
      };
    },
  };
  return { driver: driver as unknown as ReplDriverBackend, hookCalls, clicked, state };
}

function transportFor(
  broker: OperatorBroker,
  principal: { clientId: string; agentId: string },
  sessionId: string,
  observation: Record<string, unknown> = { driver: "squirewright" },
): OperatorRpcTransport {
  return {
    capabilities: async () => BROKER_CAPABILITIES,
    assertRpcV1: async () => undefined,
    openReplSession: async () => ({ sessionId, observation }),
    rpc: async (req, reqId) =>
      await broker.rpc(principal, { rpcVersion: 1, ...req }, reqId ?? "req"),
    abortRpc: async () => undefined,
    createRpcClient: async () => ({ call: async () => ({}), abort: async () => undefined }),
    closeReplSession: async () => ({}),
    hasSession: () => true,
    defaultSessionId: () => sessionId,
  };
}

describe("vision CAPTCHA broker + SDK wiring", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
  });

  it("returns a scrubbed challenge on page.click, passes lastClick, and blocks screenshots under preRevealFence", async () => {
    const broker = new OperatorBroker({ registryBaseUrl: "https://registry.trustysquire.test" });
    cleanups.push(() => broker.shutdown());
    const mock = makeCaptchaMockDriver();
    const principal = { clientId: "client_captcha", agentId: "agent" };
    const sessionId = await broker.openReplSession(principal, { driver: mock.driver });

    const target = { kind: "selector", selector: "#continue" };
    const reply = await broker.rpc(
      principal,
      { rpcVersion: 1, sessionId, method: "page.click", params: { target } },
      "req_click_1",
    );
    expect(reply.ok).toBe(true);
    const result = reply.result as {
      clicked?: boolean;
      captchaVisionChallenge?: CaptchaVisionChallenge;
    };
    expect(result.clicked).toBe(true);
    expect(result.captchaVisionChallenge?.attempt).toBe(1);
    // Site keys / session tokens in frame URLs never reach the planner.
    expect(result.captchaVisionChallenge?.frameUrl).toBe(
      "https://www.google.com/recaptcha/api2/bframe",
    );
    const tileTarget = result.captchaVisionChallenge?.tiles[0]?.target as {
      frame?: { frameUrl: string };
    };
    expect(tileTarget.frame?.frameUrl).not.toContain("SITEKEY");
    expect(mock.hookCalls.at(-1)).toEqual({ screenshotsBlocked: false, lastClick: target });

    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const fenced = await broker.rpc(
        principal,
        { rpcVersion: 1, sessionId, method: "page.click", params: { target, preRevealFence: true } },
        "req_click_fenced",
      );
      expect(mock.hookCalls.at(-1)?.screenshotsBlocked).toBe(true);
      expect(fenced.result).toMatchObject({
        status: "needs_owner_action",
        reason: "captcha_challenge_wall",
        kind: "image_grid",
        detail: "restricted_mode_active",
        frameHost: "www.google.com",
      });
      expect(
        (fenced.result as { captchaVisionChallenge?: unknown }).captchaVisionChallenge,
      ).toBeUndefined();
      expect(fenced.receipt).toMatchObject({
        status: "needs_owner_action",
        reason: "captcha_challenge_wall",
        kind: "image_grid",
        detail: "restricted_mode_active",
        frameHost: "www.google.com",
      });
      const logged = stderrSpy.mock.calls.map(([chunk]) => String(chunk)).join("");
      expect(logged).toContain("captcha escalate");
      expect(logged).toContain("kind=image_grid");
      expect(logged).toContain("reason=captcha_challenge_wall");
      expect(logged).toContain("detail=restricted_mode_active");
      expect(logged).toContain("frameHost=www.google.com");
      expect(logged).not.toContain("SITEKEY");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("page.observe retries a Turnstile checkbox that rendered after landing", async () => {
    const broker = new OperatorBroker({ registryBaseUrl: "https://registry.trustysquire.test" });
    cleanups.push(() => broker.shutdown());
    const mock = makeCaptchaMockDriver();
    mock.state.active = false;
    const frames: unknown[] = [];
    const driver = mock.driver as unknown as Record<string, unknown>;
    driver.listFrames = async () => frames;
    driver.observe = async () => ({ elements: [] });
    const principal = { clientId: "client_observe_captcha", agentId: "agent" };
    const sessionId = await broker.openReplSession(principal, { driver: mock.driver });
    const observe = async (id: string) =>
      await broker.rpc(
        principal,
        { rpcVersion: 1, sessionId, method: "page.observe", params: {} },
        id,
      );

    expect((await observe("req_observe_plain")).ok).toBe(true);
    expect(mock.hookCalls).toHaveLength(0);

    frames.push({
      frameId: "frame_ts",
      framePath: "0",
      frameOrigin: "https://challenges.cloudflare.com",
      frameUrl:
        "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/x/0x4AAA/auto/fbE/new/normal",
      frameDocGen: asDocumentGeneration(1),
      isMainFrame: false,
    });
    expect((await observe("req_observe_turnstile")).ok).toBe(true);
    expect(mock.hookCalls).toEqual([{ screenshotsBlocked: false }]);
  });

  it("page.observe hands a late Turnstile checkbox that never passes to the owner once per document", async () => {
    const mock = makeCaptchaMockDriver();
    const driver = mock.driver as unknown as Record<string, unknown>;
    driver.listFrames = async () => [
      {
        frameId: "frame_ts",
        framePath: "0",
        frameOrigin: "https://challenges.cloudflare.com",
        frameUrl:
          "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/x/0x4AAA/auto/fbE/new/normal",
        frameDocGen: asDocumentGeneration(1),
        isMainFrame: false,
      },
    ];
    driver.observe = async () => ({ elements: [] });
    driver.attemptLocalCaptcha = async (_page: unknown, options?: LocalCaptchaHookOptions) => {
      mock.hookCalls.push({ ...options });
      return {
        status: "needs_owner_action" as const,
        kind: "turnstile",
        reason: "captcha_unsolved" as const,
        attempts: 2,
        frameUrl: "https://challenges.cloudflare.com/turnstile",
      };
    };
    const authority = new BrokerAuthority();
    const principal = { clientId: "c_observe_handoff", agentId: "a1" };
    const sessionId = await authority.open(principal, async () => ({
      targetId: "t1",
      invoke: async () => ({ ok: true }),
      close: async () => true,
      orphan: async () => undefined,
    }));
    const shareUrl = "https://share.test/s/observe-captcha/";
    const startShare = vi.fn(async () => ({
      url: shareUrl,
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      control: "human" as const,
    }));
    const notified: HeightenedAuthNotificationInput[] = [];
    const bridge = new ReplBrokerBridge({
      authority,
      sessionId,
      principal,
      driver: mock.driver,
      vault: {
        list: async () => [],
        cards: async () => [],
        resolveLoginSecret: async () => null,
        resolveOtpSecret: async () => ({ status: "unavailable" as const }),
        resolveCardSecret: async () => null,
      },
      liveShare: { startShare, stopShare: async () => ({ stopped: true }) },
      notifyHeightenedAuth: async (payload) => {
        notified.push(payload);
        return { sent: true };
      },
    });
    cleanups.push(async () => {
      bridge.close();
    });

    const first = await bridge.dispatch("obs-1", "page.observe", {});
    expect(first.ok).toBe(true);
    expect((first.result as { captchaOwnerAction?: unknown }).captchaOwnerAction).toMatchObject({
      status: "needs_owner_action",
      reason: "captcha_unsolved",
      kind: "turnstile",
      frameHost: "challenges.cloudflare.com",
      shareUrl,
    });
    expect(first.receipt).toMatchObject({
      status: "needs_owner_action",
      code: "needs_owner_action",
      reason: "captcha_unsolved",
      kind: "turnstile",
      frameHost: "challenges.cloudflare.com",
      shareUrl,
    });
    await vi.waitFor(() => expect(notified).toHaveLength(1));
    expect(notified[0]).toMatchObject({ prompt_kind: "captcha", share_url: shareUrl });

    const second = await bridge.dispatch("obs-2", "page.observe", {});
    expect(second.ok).toBe(true);
    expect((second.result as { captchaOwnerAction?: unknown }).captchaOwnerAction).toBeUndefined();
    expect(mock.hookCalls).toHaveLength(2);
    expect(startShare).toHaveBeenCalledTimes(1);
    expect(notified).toHaveLength(1);
  });

  it("mcp-captcha-vision-drift: repl surfaces a challenge the snippet dropped and attaches it as an image", async () => {
    const broker = new OperatorBroker({ registryBaseUrl: "https://registry.trustysquire.test" });
    cleanups.push(() => broker.shutdown());
    const mock = makeCaptchaMockDriver();
    const principal = { clientId: "client_repl_captcha", agentId: "agent" };
    const sessionId = await broker.openReplSession(principal, { driver: mock.driver });
    const transport: OperatorRpcTransport = {
      ...transportFor(broker, principal, sessionId),
      createRpcClient: async () => ({
        call: async (_method: string, params: Record<string, unknown>, id?: string) =>
          await broker.rpc(principal, params as never, id ?? "repl-call"),
        abort: async (id: string) => {
          broker.abort(principal, id);
        },
      }),
    };
    const runtime = new ReplToolRuntime(transport);
    cleanups.push(() => runtime.closeAll());

    // The snippet navigates but returns something else; the challenge still surfaces.
    const first = await runtime.execute({
      url: "https://shop.example/checkout",
      code: 'await page.navigate("https://shop.example/checkout"); return 1;',
    });
    expect(first.value).toBe(1);
    const challenge = first.captchaVisionChallenge as {
      prompt?: string;
      image?: { base64?: string };
    };
    expect(challenge?.prompt).toBe("Select all images with buses (wave 1)");

    const mcp = toolResultContent(first);
    const image = mcp.content.find((c) => c.type === "image") as { data: string; mimeType: string };
    expect(image).toEqual({ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" });
    expect(mcp.content.filter((c) => c.type === "image")).toHaveLength(1);
    expect(JSON.stringify(mcp.structuredContent)).not.toContain("iVBORw0KGgo=");
    const text = mcp.content.find((c) => c.type === "text") as { text: string };
    expect(text.text).not.toContain("iVBORw0KGgo=");
    expect(text.text).toContain("Select all images with buses");

    // A later navigate that settles without a challenge clears it.
    mock.state.active = false;
    const second = await runtime.execute({
      sessionId: first.sessionId!,
      code: 'await page.navigate("https://shop.example/checkout"); return 2;',
    });
    expect(second.captchaVisionChallenge).toBeUndefined();
    expect(toolResultContent(second).content.some((c) => c.type === "image")).toBe(false);
  });

  it("drops a duplicate challenge image the snippet returned and never invents one without base64", () => {
    const challenge = {
      prompt: "p",
      image: { mimeType: "image/png", base64: "QUJD", width: 1, height: 1 },
    };
    const out = toolResultContent({
      ok: true,
      captchaVisionChallenge: challenge,
      value: { captchaVisionChallenge: challenge },
    });
    expect(out.content.filter((c) => c.type === "image")).toHaveLength(1);
    expect(JSON.stringify(out.structuredContent)).not.toContain("QUJD");
    const none = toolResultContent({
      ok: true,
      captchaVisionChallenge: {
        prompt: "p",
        image: { mimeType: "image/png", width: 1, height: 1 },
      },
    });
    expect(none.content.some((c) => c.type === "image")).toBe(false);
  });

  it("SDK captchaVisionSolver answers through page.click and stops after 2 waves", async () => {
    const broker = new OperatorBroker({ registryBaseUrl: "https://registry.trustysquire.test" });
    cleanups.push(() => broker.shutdown());
    const principal = { clientId: "client_sdk_captcha", agentId: "grunt-sdk" };

    // Solved on wave 2.
    const solvedMock = makeCaptchaMockDriver();
    const solvedSession = await broker.openReplSession(principal, { driver: solvedMock.driver });
    const prompts: string[] = [];
    const sdk = await openSession({
      url: "https://shop.example/checkout",
      transport: transportFor(broker, principal, solvedSession),
      captchaVisionSolver: async (c) => {
        prompts.push(c.prompt);
        return { tiles: [0, 4], points: [{ x: 250, y: 260 }] };
      },
    });
    const res = await sdk.click({ kind: "selector", selector: "#continue" });
    expect(res.ok).toBe(true);
    expect((res.result as { captchaVision?: unknown }).captchaVision).toEqual({
      status: "solved",
      waves: 2,
    });
    expect(prompts).toEqual([
      "Select all images with buses (wave 1)",
      "Select all images with buses (wave 2)",
    ]);
    const selectors = solvedMock.clicked.map((t) => (t.kind === "ref" ? "ref" : t.selector));
    // Point (250,260) maps to tile 8 (x 200-296, y 250-346).
    expect(selectors).toEqual([
      "#continue",
      "td >> nth=0",
      "td >> nth=4",
      "td >> nth=8",
      "#recaptcha-verify-button >> nth=0",
      "td >> nth=0",
      "td >> nth=4",
      "td >> nth=8",
      "#recaptcha-verify-button >> nth=0",
    ]);

    // Never solved: the client stops after 2 waves even if the broker keeps surfacing.
    const stuckMock = makeCaptchaMockDriver();
    stuckMock.state.solveAfterWave = 99;
    const stuckSession = await broker.openReplSession(principal, { driver: stuckMock.driver });
    let calls = 0;
    const sdk2 = await openSession({
      url: "https://shop.example/checkout",
      transport: transportFor(broker, principal, stuckSession),
      captchaVisionSolver: async () => {
        calls += 1;
        return { tiles: [1] };
      },
    });
    const stuck = await sdk2.click({ kind: "selector", selector: "#continue" });
    expect(
      (stuck.result as { captchaVision?: { status: string; waves: number } }).captchaVision,
    ).toEqual({
      status: "needs_owner_action",
      waves: 2,
    });
    expect(calls).toBe(2);

    // Declined answers leave the challenge to the owner without clicking.
    const declinedMock = makeCaptchaMockDriver();
    const declinedSession = await broker.openReplSession(principal, {
      driver: declinedMock.driver,
    });
    const sdk3 = await openSession({
      url: "https://shop.example/checkout",
      transport: transportFor(broker, principal, declinedSession, {
        driver: "squirewright",
        status: "captcha_vision_challenge",
        captchaVisionChallenge: challengeFor(1),
      }),
      captchaVisionSolver: async () => ({ giveUp: true }),
    });
    expect(sdk3.initialObservation.captchaVision).toEqual({ status: "declined", waves: 1 });
    expect(declinedMock.clicked).toHaveLength(0);
  });
});
