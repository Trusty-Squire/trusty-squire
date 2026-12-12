import { createHash, webcrypto } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ApiClient, type HeightenedAuthNotificationInput } from "../api-client.js";
import { BrokerAuthority } from "../bot/broker/authority.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  type PageHandle,
  type ReplDriverBackend,
} from "../bot/driver/types.js";
import { ReplBrokerBridge } from "../bot/repl/broker-bridge.js";
import {
  generateHandoffSecret,
  generateVncPassword,
  handoffArtifactName,
  sealCeremonyHandoff,
} from "../bot/remote-login-display.js";

describe("live Google challenge detection -> notifyHeightenedAuth + sealed noVNC handoff", () => {
  it("dispatches both number-match and tap-to-confirm prompts from live page.observe and dedupes repeats", async () => {
    const sentPayloads: HeightenedAuthNotificationInput[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as HeightenedAuthNotificationInput;
      sentPayloads.push(payload);
      return new Response(
        JSON.stringify({
          sent: true,
          deduped: false,
          attempt_id: payload.attempt_id,
          challenge_revision: payload.challenge_revision,
          delivery: { channel: "email", status: "sent" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const apiClient = new ApiClient({
      apiBaseUrl: "https://api.test",
      registryBaseUrl: "https://registry.test",
      agentSessionToken: "mcp_session_test_tok",
    });
    try {

    const contextId = asOpaqueContextId("ctx_1");
    const pageId = asOpaquePageId("page_1");
    let docGen = asDocumentGeneration(1);
    let currentUrl =
      "https://accounts.google.com/v3/signin/challenge/dp?continue=https%3A%2F%2Fvercel.com%2Flogin";
    let currentText = "Google wants to make sure it's you. Tap 42 on your phone to continue.";

    const makeHandle = (): PageHandle & { readonly docGen: ReturnType<typeof asDocumentGeneration> } => ({
      contextId,
      pageId,
      docGen,
    });

    const driver: ReplDriverBackend = {
      listPages: async () => [{ handle: makeHandle(), url: currentUrl, origin: "https://accounts.google.com", title: "Sign in" }],
      currentPage: async () => ({ handle: makeHandle(), url: currentUrl, origin: "https://accounts.google.com", title: "Sign in" }),
      refreshPageInfo: async () => ({ handle: makeHandle(), url: currentUrl, origin: "https://accounts.google.com", title: "Sign in" }),
      newPage: async () => ({ handle: makeHandle(), url: currentUrl, origin: "https://accounts.google.com", title: "Sign in" }),
      closePage: async () => undefined,
      navigate: async () => undefined,
      click: async () => undefined,
      type: async () => undefined,
      select: async () => "",
      press: async () => undefined,
      scroll: async () => undefined,
      screenshot: async () => "",
      observe: async () =>
        ({
          root: {
            id: "1",
            nodeType: 1,
            nodeName: "BODY",
            value: currentText,
            attributes: {},
            visible: true,
            snapshot: true,
            bounds: null,
            cursor: null,
            scrollable: false,
            showScroll: false,
            scrollText: "",
            clickListener: false,
            children: [],
          },
          elements: [],
          nodeElements: new Map(),
          moreAbove: false,
          moreBelow: false,
          dynamics: "d1",
          omissions: [],
        }) as never,
      listFrames: async () => [],
      resolveFrameInfo: async () => null,
      evaluate: async () => undefined,
      evaluateInFrame: async () => undefined,
    };

    const authority = new BrokerAuthority();
    const principal = { clientId: "c1", agentId: "a1" };
    const sessionId = await authority.open(principal, async () => ({
      targetId: "t1",
      invoke: async () => ({ ok: true }),
      close: async () => true,
      orphan: async () => undefined,
    }));

    const bridge = new ReplBrokerBridge({
      authority,
      sessionId,
      principal,
      driver,
      vault: {
        list: async () => [],
        cards: async () => [],
        resolveLoginSecret: async () => null,
        resolveOtpSecret: async () => ({ status: "unavailable" as const }),
        resolveCardSecret: async () => null,
      },
      notifyHeightenedAuth: (payload, signal) => apiClient.notifyHeightenedAuth(payload, signal),
    });

    // 1. Observe number-match challenge twice -> notified once (deduped).
    const obs1 = await bridge.dispatch("req-1", "page.observe", { mode: "ax" });
    expect(obs1.ok).toBe(true);
    const obs2 = await bridge.dispatch("req-2", "page.observe", { mode: "ax" });
    expect(obs2.ok).toBe(true);
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(1));
    expect(sentPayloads[0]).toMatchObject({
      service: "vercel.com",
      digit: "42",
      prompt_kind: "number_match",
    });

    // 2. Navigate to a tap-to-confirm challenge ("Verify it's you") -> notified once.
    docGen = asDocumentGeneration(2);
    currentUrl =
      "https://accounts.google.com/v3/signin/challenge/az?continue=https%3A%2F%2Fvercel.com%2Flogin";
    currentText = "Verify it's you. Check your phone and tap Yes on your phone to confirm.";

    const obs3 = await bridge.dispatch("req-3", "page.observe", { mode: "ax" });
    expect(obs3.ok).toBe(true);
    const obs4 = await bridge.dispatch("req-4", "page.observe", { mode: "ax" });
    expect(obs4.ok).toBe(true);
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(2));
    expect(sentPayloads[1]).toMatchObject({
      service: "vercel.com",
      digit: null,
      prompt_kind: "tap_confirm",
    });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("follows a linkless captcha alert once with the alert carrying the share link, then dedupes repeats", async () => {
    const authority = new BrokerAuthority();
    const principal = { clientId: "c1", agentId: "a1" };
    const sessionId = await authority.open(principal, async () => ({
      targetId: "t1",
      invoke: async () => ({ ok: true }),
      close: async () => true,
      orphan: async () => undefined,
    }));
    let shareUp = false;
    const sent: HeightenedAuthNotificationInput[] = [];
    const bridge = new ReplBrokerBridge({
      authority,
      sessionId,
      principal,
      driver: {} as ReplDriverBackend,
      vault: {
        list: async () => [],
        cards: async () => [],
        resolveLoginSecret: async () => null,
        resolveOtpSecret: async () => ({ status: "unavailable" as const }),
        resolveCardSecret: async () => null,
      },
      liveShare: {
        startShare: async () => {
          if (!shareUp) throw new Error("tunnel_unavailable");
          return {
            url: "https://share.test/s/late/",
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            control: "human" as const,
          };
        },
        stopShare: async () => ({ stopped: true }),
      },
      notifyHeightenedAuth: async (payload) => {
        sent.push(payload);
        return { sent: true };
      },
    });
    const handle = {
      contextId: asOpaqueContextId("ctx_1"),
      pageId: asOpaquePageId("page_1"),
      docGen: asDocumentGeneration(1),
    };
    const captcha = { kind: "turnstile", reason: "captcha_unsolved", pageUrl: "https://beatapi.io/sign-in" };
    const signal = new AbortController().signal;

    // Share startup fails: the owner still gets an alert, without a link.
    expect(await bridge.escalateCaptchaOwnerAction(handle, captcha, signal)).toEqual({});
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ service: "beatapi.io", prompt_kind: "captcha" });
    expect(sent[0]!.share_url).toBeUndefined();
    // A repeat without a link is deduped.
    await bridge.escalateCaptchaOwnerAction(handle, captcha, signal);

    // Startup later succeeds on the same document: the link-bearing alert goes out once.
    shareUp = true;
    const linked = await bridge.escalateCaptchaOwnerAction(handle, captcha, signal);
    expect(linked.shareUrl).toBe("https://share.test/s/late/");
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ prompt_kind: "captcha", share_url: "https://share.test/s/late/" });
    await bridge.escalateCaptchaOwnerAction(handle, captcha, signal);
    shareUp = false;
    await bridge.escalateCaptchaOwnerAction(handle, captcha, signal);
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toHaveLength(2);
    bridge.close();
  });

  it("seals noVNC handoff with AES-256-GCM decryptable only with both viewer secret and VNC password", async () => {
    const vncPassword = generateVncPassword();
    const handoffSecret = generateHandoffSecret();
    const handoffUrl = "https://trustysquire.ai/install/channels?handoff=hf_secret_tok";

    const artifact = handoffArtifactName(handoffSecret, vncPassword);
    expect(artifact).toMatch(/^handoff-[a-f0-9]{64}\.json$/);
    expect(artifact).not.toBe("ceremony-handoff.json");

    const sealed = sealCeremonyHandoff(handoffUrl, handoffSecret, vncPassword);
    expect(JSON.stringify(sealed)).not.toContain("hf_secret_tok");

    // Decrypt using the exact WebCrypto algorithm used in vnc.html.
    const keyBytes = createHash("sha256")
      .update(`ts-handoff-key-v1:${handoffSecret}:${vncPassword}`, "utf8")
      .digest();
    const key = await webcrypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, [
      "decrypt",
    ]);
    const decrypted = await webcrypto.subtle.decrypt(
      { name: "AES-GCM", iv: Buffer.from(sealed.iv, "base64") },
      key,
      Buffer.from(sealed.ct, "base64"),
    );
    expect(JSON.parse(Buffer.from(decrypted).toString("utf8"))).toEqual({
      finished: true,
      handoff_url: handoffUrl,
    });

    // Wrong VNC password fails AEAD authentication.
    const wrongKeyBytes = createHash("sha256")
      .update(`ts-handoff-key-v1:${handoffSecret}:wrongpw1`, "utf8")
      .digest();
    const wrongKey = await webcrypto.subtle.importKey(
      "raw",
      wrongKeyBytes,
      { name: "AES-GCM" },
      false,
      ["decrypt"],
    );
    await expect(
      webcrypto.subtle.decrypt(
        { name: "AES-GCM", iv: Buffer.from(sealed.iv, "base64") },
        wrongKey,
        Buffer.from(sealed.ct, "base64"),
      ),
    ).rejects.toThrow();
  });
});
